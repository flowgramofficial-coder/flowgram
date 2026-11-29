import { eq } from "drizzle-orm";
import { auditLogs, igAccounts, resolveExpiring, withTenant } from "@flowgram/db";
import { emitAlert } from "@flowgram/queue";
import { decryptSecret, encryptSecret } from "@flowgram/security";
import { IgApiError } from "@flowgram/ig-client";
import type { Ctx } from "../context.js";
import { flushCounters } from "../services/counters.js";
import { eventSeen, purgeOldEvents } from "../services/events.js";

type GraphMessage = {
  id?: string;
  from?: { id?: string; username?: string };
  to?: { data?: Array<{ id?: string }> };
  message?: string;
  created_time?: string;
};

type GraphConversationsResponse = {
  data?: Array<{
    messages?: { data?: GraphMessage[] };
  }>;
};

/** Automatic fallback when Meta drops live DM webhooks: polls recent conversations every 15s. */
export async function pollDms(ctx: Ctx): Promise<{ polled: number; enqueued: number }> {
  const active = await resolveExpiring(ctx.db, 36_500);
  let polled = 0;
  let enqueued = 0;

  for (const { igAccountId, workspaceId } of active) {
    try {
      const acct = await withTenant(ctx.db, workspaceId, async (tx) => {
        const [a] = await tx.select().from(igAccounts).where(eq(igAccounts.id, igAccountId)).limit(1);
        if (!a || a.status !== "active") return null;
        const token = await decryptSecret(ctx.keys, { ciphertext: a.encryptedAccessToken, encryptedDek: a.encryptedDek }, a.id);
        return { igUserId: a.igUserId, token };
      });
      if (!acct) continue;
      polled++;

      const wmKey = `fg:dmpoll:since:${igAccountId}`;
      const rawSince = await ctx.redis.get(wmKey);
      const now = ctx.now().getTime();
      const since = rawSince ? Number(rawSince) : now - 2 * 60_000;

      const url = new URL(`https://graph.facebook.com/v27.0/${encodeURIComponent(acct.igUserId)}/conversations`);
      url.searchParams.set("platform", "instagram");
      url.searchParams.set("limit", "10");
      url.searchParams.set("fields", "messages.limit(5){id,from,to,message,created_time}");

      const res = await fetch(url, {
        headers: { authorization: `Bearer ${acct.token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        ctx.log.warn({ igAccountId, status: res.status, err: errText.slice(0, 300) }, "dm poll http error");
        continue;
      }

      const body = (await res.json().catch(() => ({}))) as GraphConversationsResponse;
      const convs = body.data ?? [];
      for (const conv of convs) {
        const msgs = [...(conv.messages?.data ?? [])].reverse(); // oldest first
        for (const m of msgs) {
          if (!m.id || !m.from?.id || !m.created_time) continue;
          const ts = Date.parse(m.created_time);
          if (Number.isNaN(ts) || ts < since - 15_000) continue;
          if (await eventSeen(ctx, `dm:${m.id}`)) continue;

          const isEcho = m.from.id === acct.igUserId;
          const recipientId = m.to?.data?.[0]?.id ?? (isEcho ? "" : acct.igUserId);
          if (!recipientId) continue;

          await ctx.queues.dmInbound.add(
            "dm",
            {
              igUserId: acct.igUserId,
              senderId: m.from.id,
              recipientId,
              messageId: m.id,
              text: m.message?.slice(0, 4000) ?? null,
              isEcho,
              quickReplyPayload: null,
              timestamp: ts,
            },
            { jobId: `dm_${m.id}` },
          );
          enqueued++;
        }
      }

      ctx.log.info({ igAccountId, convs: convs.length, enqueued }, "dm poll ok");
      await ctx.redis.set(wmKey, String(now), "EX", 24 * 3600);
    } catch (err) {
      ctx.log.warn({ igAccountId, err: err instanceof Error ? err.message : String(err) }, "dm poll failed");
    }
  }

  return { polled, enqueued };
}

/** Daily: refresh every long-lived token expiring within 10 days. Failures flag the account for reconnect. */
export async function refreshTokens(ctx: Ctx): Promise<{ refreshed: number; failed: number }> {
  const due = await resolveExpiring(ctx.db, 10);
  let refreshed = 0, failed = 0;
  for (const { igAccountId, workspaceId } of due) {
    try {
      await withTenant(ctx.db, workspaceId, async (tx) => {
        const [a] = await tx.select().from(igAccounts).where(eq(igAccounts.id, igAccountId)).limit(1);
        if (!a) return;
        const token = await decryptSecret(ctx.keys, { ciphertext: a.encryptedAccessToken, encryptedDek: a.encryptedDek }, a.id);
        const next = await ctx.ig.refreshToken(token);
        const enc = await encryptSecret(ctx.keys, next.accessToken, a.id); // fresh DEK on every rotation
        await tx.update(igAccounts).set({
          encryptedAccessToken: enc.ciphertext, encryptedDek: enc.encryptedDek,
          tokenExpiresAt: new Date(ctx.now().getTime() + next.expiresInSec * 1000),
        }).where(eq(igAccounts.id, a.id));
        await tx.insert(auditLogs).values({ workspaceId, actor: "system", action: "ig.token_rotated", metadata: { igAccountId } });
      });
      refreshed++;
    } catch (err) {
      failed++;
      ctx.log.warn({ igAccountId, code: err instanceof IgApiError ? err.code : "other" }, "token refresh failed");
      await withTenant(ctx.db, workspaceId, async (tx) => {
        await tx.update(igAccounts).set({ status: "needs_reauth" }).where(eq(igAccounts.id, igAccountId));
        await tx.insert(auditLogs).values({ workspaceId, actor: "system", action: "ig.token_refresh_failed", metadata: { igAccountId } });
      }).catch(() => undefined);
      await emitAlert(ctx.redis, { type: "token_expiring", workspaceId, igAccountId, at: Date.now() });
    }
  }
  return { refreshed, failed };
}

export async function runMaintenance(ctx: Ctx, job: string): Promise<unknown> {
  switch (job) {
    case "flush-counters": return flushCounters(ctx);
    case "poll-dms": return pollDms(ctx);
    case "refresh-tokens": return refreshTokens(ctx);
    case "purge-dedup": return purgeOldEvents(ctx);
    default: throw new Error(`unknown maintenance job ${job}`);
  }
}
