import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { auditLogs, igAccounts, withTenant } from "@flowgram/db";
import { IgClient, exchangeCodeForShortToken, exchangeForLongLived } from "@flowgram/ig-client";
import { encryptSecret } from "@flowgram/security";
import { env } from "@/lib/env";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const back = (q: string) => NextResponse.redirect(`${env.appOrigin}/app/settings?${q}`);

async function resolveUnifiedAccount(code: string): Promise<{ accessToken: string; expiresInSec: number; igUserId: string; username: string }> {
  const tokenUrl = new URL("https://graph.facebook.com/v27.0/oauth/access_token");
  tokenUrl.search = new URLSearchParams({
    client_id: env.metaAppId,
    client_secret: env.metaAppSecret,
    redirect_uri: env.metaRedirectUri,
    code,
  }).toString();

  const tokenRes = await fetch(tokenUrl, { signal: AbortSignal.timeout(8_000) });
  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenRes.ok || !tokenJson.access_token) throw new Error("Unified token exchange failed");
  const accessToken = tokenJson.access_token;
  const expiresInSec = tokenJson.expires_in ?? 31_536_000;

  // 1. Try assigned Instagram accounts (SUAT)
  const assignedRes = await fetch(
    `https://graph.facebook.com/v27.0/me/assigned_instagram_accounts?fields=id,username&access_token=${encodeURIComponent(accessToken)}`,
    { signal: AbortSignal.timeout(8_000) },
  );
  const assignedJson = (await assignedRes.json().catch(() => ({}))) as { data?: Array<{ id?: string; username?: string }> };
  const firstAssigned = assignedJson.data?.find((a) => a.id && a.username);
  if (firstAssigned?.id && firstAssigned.username) {
    return { accessToken, expiresInSec, igUserId: firstAssigned.id, username: firstAssigned.username };
  }

  // 2. Fall back to linked Facebook Pages with instagram_business_account
  const pagesRes = await fetch(
    `https://graph.facebook.com/v27.0/me/accounts?fields=id,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(accessToken)}`,
    { signal: AbortSignal.timeout(8_000) },
  );
  const pagesJson = (await pagesRes.json().catch(() => ({}))) as {
    data?: Array<{ access_token?: string; instagram_business_account?: { id?: string; username?: string } }>;
  };
  const pageWithIg = pagesJson.data?.find((p) => p.instagram_business_account?.id && p.instagram_business_account?.username);
  if (pageWithIg?.instagram_business_account?.id && pageWithIg.instagram_business_account?.username) {
    return {
      accessToken: pageWithIg.access_token ?? accessToken,
      expiresInSec,
      igUserId: pageWithIg.instagram_business_account.id,
      username: pageWithIg.instagram_business_account.username,
    };
  }

  throw new Error("No Instagram professional account returned by Unified Login");
}

export async function GET(req: NextRequest) {
  const s = await requireSession();
  const { redis, db, keys } = services();
  const p = req.nextUrl.searchParams;
  if (p.get("error")) return back("ig=denied");

  const state = p.get("state") ?? "";
  const raw = state ? await redis.getdel(`fg:oauth:${state}`) : null;
  const bound = raw ? (JSON.parse(raw) as { userId: string; workspaceId: string }) : null;
  if (!bound || bound.userId !== s.userId || bound.workspaceId !== s.workspaceId) return back("ig=invalid_state");
  const code = p.get("code");
  if (!code) return back("ig=missing_code");

  try {
    const cleanCode = code.replace(/#_$/, "");
    let accessToken: string;
    let expiresInSec: number;
    let igUserId: string;
    let username: string;

    if (process.env.META_CONFIG_ID) {
      ({ accessToken, expiresInSec, igUserId, username } = await resolveUnifiedAccount(cleanCode));
    } else {
      const short = await exchangeCodeForShortToken({ appId: env.metaAppId, appSecret: env.metaAppSecret, redirectUri: env.metaRedirectUri, code: cleanCode });
      const long = await exchangeForLongLived({ appSecret: env.metaAppSecret, shortToken: short.accessToken });
      const ig = new IgClient();
      const me = await ig.getMe(long.accessToken);
      accessToken = long.accessToken;
      expiresInSec = long.expiresInSec;
      igUserId = me.userId;
      username = me.username;
    }

    const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000);
    let id = "";
    await withTenant(db, s.workspaceId, async (tx) => {
      const [existing] = await tx.select({ id: igAccounts.id }).from(igAccounts).where(eq(igAccounts.igUserId, igUserId)).limit(1);
      id = existing?.id ?? crypto.randomUUID();
      const enc = await encryptSecret(keys, accessToken, id);
      if (existing) {
        await tx.update(igAccounts).set({
          username,
          encryptedAccessToken: enc.ciphertext,
          encryptedDek: enc.encryptedDek,
          tokenExpiresAt,
          status: "active",
        }).where(eq(igAccounts.id, id));
      } else {
        await tx.insert(igAccounts).values({
          id, workspaceId: s.workspaceId, igUserId, username,
          encryptedAccessToken: enc.ciphertext, encryptedDek: enc.encryptedDek,
          tokenExpiresAt, status: "active",
        });
      }
      await tx.insert(auditLogs).values({ workspaceId: s.workspaceId, actor: s.userId, action: "ig.connected", metadata: { username } });
    });

    try {
      const ig = new IgClient();
      await ig.subscribeWebhooks(accessToken, igUserId);
      await withTenant(db, s.workspaceId, async (tx) => {
        await tx.update(igAccounts).set({ webhookSubscribed: true }).where(eq(igAccounts.id, id));
      });
    } catch {
      // Account still connects cleanly even if webhook subscription requires App Review / Step 3 setup
    }

    return back("ig=connected");
  } catch (e) {
    const unique = e instanceof Error && /ig_accounts_ig_user_id_unique|duplicate key/.test(e.message + String((e as { cause?: unknown }).cause));
    return back(unique ? "ig=already_connected" : "ig=failed");
  }
}
