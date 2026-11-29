"use server";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { aiKnowledgeChunks, aiPersonaConfigs, commentRules, igAccounts, welcomeBotConfigs, workspaces } from "@flowgram/db";
import { createEmbedderFromEnv, toPgVector } from "@flowgram/ai-engine";
import { invalidateRules } from "@flowgram/queue";
import { decryptSecret } from "@flowgram/security";
import { MAX_RULES_PER_BATCH, commentRuleBatchSchema, commentRuleInputSchema, personaConfigInputSchema, welcomeConfigInputSchema } from "@flowgram/shared";
import { z } from "zod";
import { services } from "@/lib/server";
import { applyRuleBatch } from "@/lib/rules";
import { mutate } from "@/lib/tenant";

export type ActionResult<T = undefined> = { ok: true; data?: T } | { ok: false; error: string };
const fail = (e: unknown): { ok: false; error: string } => ({ ok: false, error: e instanceof z.ZodError ? (e.issues[0]?.message ?? "Invalid input") : e instanceof Error ? e.message : "Something went wrong" });

/** Verifies the account belongs to the session's workspace. RLS would hide it anyway; this gives a clean error. */
async function ownAccount(tx: Parameters<Parameters<typeof mutate>[0]>[0], igAccountId: string): Promise<void> {
  const [a] = await tx.select({ id: igAccounts.id }).from(igAccounts).where(eq(igAccounts.id, igAccountId)).limit(1);
  if (!a) throw new Error("Instagram account not found");
}

function extractShortcode(input: string): string | null {
  const m = input.trim().match(/instagram\.com\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
  return m?.[1] ?? null;
}

function cleanTargetInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  if (obj.mediaScope === "specific" && typeof obj.targetMediaId === "string") {
    const t = obj.targetMediaId.trim();
    const code = extractShortcode(t);
    if (code) return { ...obj, targetMediaId: `https://instagram.com/p/${code}` };
  }
  return raw;
}

async function resolveTargetMediaId(
  tx: Parameters<Parameters<typeof mutate>[0]>[0],
  igAccountId: string,
  target: string | null,
): Promise<string | null> {
  if (!target) return null;
  const trimmed = target.trim();
  if (/^\d{6,30}$/.test(trimmed)) return trimmed;

  const shortcode = extractShortcode(trimmed);
  if (!shortcode) throw new Error("Paste a valid Instagram Post or Reel link (instagram.com/reel/... or /p/...).");

  const [acct] = await tx
    .select({
      id: igAccounts.id,
      igUserId: igAccounts.igUserId,
      encryptedAccessToken: igAccounts.encryptedAccessToken,
      encryptedDek: igAccounts.encryptedDek,
    })
    .from(igAccounts)
    .where(eq(igAccounts.id, igAccountId))
    .limit(1);
  if (!acct) throw new Error("Instagram account not found");

  const token = await decryptSecret(
    services().keys,
    { ciphertext: acct.encryptedAccessToken, encryptedDek: acct.encryptedDek },
    acct.id,
  );

  const endpoints = [
    `https://graph.facebook.com/v27.0/${encodeURIComponent(acct.igUserId)}/media?fields=id,permalink&limit=50&access_token=${encodeURIComponent(token)}`,
    `https://graph.instagram.com/v26.0/me/media?fields=id,permalink&limit=50&access_token=${encodeURIComponent(token)}`,
  ];

  for (const url of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const json = (await res.json()) as { data?: Array<{ id?: string; permalink?: string }> };
      const match = json.data?.find((m) => m.id && m.permalink?.includes(`/${shortcode}`));
      if (match?.id) return match.id;
    } catch {
      // try next endpoint
    }
  }

  throw new Error("Could not find that Post or Reel on your connected Instagram account. Make sure it belongs to your connected account.");
}

export async function saveRule(raw: unknown, ruleId?: string): Promise<ActionResult<{ id: string }>> {
  try {
    const rule = commentRuleInputSchema.parse(cleanTargetInput(raw));
    const out = await mutate(async (tx, s) => {
      const targetMediaId = rule.mediaScope === "specific"
        ? await resolveTargetMediaId(tx, rule.igAccountId, rule.targetMediaId ?? null)
        : null;
      return applyRuleBatch(tx, s.workspaceId, [{ id: ruleId, rule: { ...rule, targetMediaId } }]);
    }, { action: ruleId ? "rule.updated" : "rule.created", metadata: { ruleId } });
    await invalidateRules(services().redis, rule.igAccountId); // workers see the edit immediately, not after 60s
    revalidatePath("/app/rules");
    return { ok: true, data: { id: out.ids[0]! } };
  } catch (e) { return fail(e); }
}

/** Saves several new and edited rules in one transaction (all or nothing). */
export async function saveRulesBatch(raw: unknown): Promise<ActionResult<{ ids: string[] }>> {
  try {
    const cleaned = Array.isArray(raw)
      ? raw.map((item) => (item && typeof item === "object" && "rule" in item ? { ...item, rule: cleanTargetInput((item as { rule: unknown }).rule) } : item))
      : raw;
    const items = commentRuleBatchSchema.parse(cleaned);
    const out = await mutate(async (tx, s) => {
      const resolved = await Promise.all(
        items.map(async (item) => ({
          ...item,
          rule: {
            ...item.rule,
            targetMediaId: item.rule.mediaScope === "specific"
              ? await resolveTargetMediaId(tx, item.rule.igAccountId, item.rule.targetMediaId ?? null)
              : null,
          },
        })),
      );
      return applyRuleBatch(tx, s.workspaceId, resolved);
    }, { action: "rule.batch_saved", metadata: { created: items.filter((i) => !i.id).length, updated: items.filter((i) => i.id).length } });
    await Promise.all(out.igAccountIds.map((a) => invalidateRules(services().redis, a)));
    revalidatePath("/app/rules");
    return { ok: true, data: { ids: out.ids } };
  } catch (e) { return fail(e); }
}
