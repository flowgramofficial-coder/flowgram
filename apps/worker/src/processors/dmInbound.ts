import { and, eq, isNull, sql } from "drizzle-orm";
import { aiPersonaConfigs, commentRules, dmMessages, igAccounts, igContacts, resolveIgAccount, welcomeBotConfigs, withTenant } from "@flowgram/db";
import type { TemplateButton } from "@flowgram/ig-client";
import { emitAlert } from "@flowgram/queue";
import { decryptSecret } from "@flowgram/security";
import type { DmInboundJob } from "@flowgram/shared";
import { IG_CALL, type Ctx } from "../context.js";
import { bump } from "../services/counters.js";
import { getEntitlement, isProActive } from "../services/entitlement.js";
import { eventSeen, markEventSeen } from "../services/events.js";
import { isBotMessage, sendDm } from "../services/sender.js";

export type DmOutcome =
  | "unknown_account" | "duplicate" | "bot_echo" | "human_takeover" | "icebreaker" | "icebreaker_unknown"
  | "follow_gate_sent" | "follow_gate_prompt" | "follow_gate_missing"
  | "welcome_scheduled" | "ai_scheduled" | "stored_only";

export async function processDmInbound(ctx: Ctx, d: DmInboundJob): Promise<DmOutcome> {
  const acct = await resolveIgAccount(ctx.db, d.igUserId);
  if (!acct) return "unknown_account";
  const { workspaceId: ws, igAccountId } = acct;
  const eventKey = `dm:${d.messageId}`;
  if (await eventSeen(ctx, eventKey)) return "duplicate";

  // ---- Echo: a message sent FROM the creator's account. The follower is the recipient. ----
  if (d.isEcho) {
    if (await isBotMessage(ctx, d.messageId)) { await markEventSeen(ctx, eventKey); return "bot_echo"; }
    // Not ours, so a human typed it in the Instagram app: pause AI on this thread.
    const cfg = await withTenant(ctx.db, ws, async (tx) =>
      (await tx.select().from(aiPersonaConfigs).where(eq(aiPersonaConfigs.igAccountId, igAccountId)).limit(1))[0]);
    const hours = cfg?.humanTakeoverPauseHours ?? 24;
    await withTenant(ctx.db, ws, async (tx) => {
      await tx.insert(igContacts).values({
        workspaceId: ws, igAccountId, senderIgId: d.recipientId, welcomeSentAt: ctx.now(),
        aiPausedUntil: sql`now() + make_interval(hours => ${hours})`,
      }).onConflictDoUpdate({
        target: [igContacts.igAccountId, igContacts.senderIgId],
        set: { aiPausedUntil: sql`now() + make_interval(hours => ${hours})`, welcomeSentAt: sql`coalesce(${igContacts.welcomeSentAt}, now())` },
      });
      await tx.insert(dmMessages).values({
        workspaceId: ws, igAccountId, senderIgId: d.recipientId, direction: "outbound", source: "human_creator",
        metaMessageId: d.messageId, body: d.text ?? "",
      }).onConflictDoNothing();
    });
    await emitAlert(ctx.redis, { type: "human_takeover", workspaceId: ws, igAccountId, senderId: d.recipientId, at: Date.now() });
    await markEventSeen(ctx, eventKey);
    return "human_takeover";
  }

  // ---- Inbound from a follower ----
  const senderId = d.senderId;
  await withTenant(ctx.db, ws, (tx) => tx.insert(dmMessages).values({
    workspaceId: ws, igAccountId, senderIgId: senderId, direction: "inbound", source: "user",
    metaMessageId: d.messageId, body: d.text ?? "",
  }).onConflictDoNothing());

  // Pro Follow-to-Unlock postback tap ("Get your link" / "Done")
  if (d.quickReplyPayload?.startsWith("FG_LINK:")) {
    const ruleId = d.quickReplyPayload.slice("FG_LINK:".length);
    const { rule, igAcct } = await withTenant(ctx.db, ws, async (tx) => ({
      rule: (await tx.select().from(commentRules).where(eq(commentRules.id, ruleId)).limit(1))[0],
      igAcct: (await tx.select().from(igAccounts).where(eq(igAccounts.id, igAccountId)).limit(1))[0],
    }));
    if (!rule?.ctaUrl || !igAcct) {
      await markEventSeen(ctx, eventKey);
      return "follow_gate_missing";
    }

    const token = await decryptSecret(
      ctx.keys,
      { ciphertext: igAcct.encryptedAccessToken, encryptedDek: igAcct.encryptedDek },
      igAcct.id,
    );
    const follows = await IG_CALL(ctx, () => ctx.ig.checkIsFollower(token, senderId));

    if (follows === true) {
      const buttons: TemplateButton[] = [
        { type: "web_url", title: (rule.ctaLabel ?? "Open link").slice(0, 20), url: rule.ctaUrl },
      ];
      await sendDm(ctx, {
        workspaceId: ws, igAccountId, igUserId: d.igUserId, recipientId: senderId,
        text: "Thanks for following! Tap below to open your link:",
        buttons, source: "comment_rule", marker: `dm:${d.messageId}:fg_unlocked`, statRule: rule.id,
      });
      await markEventSeen(ctx, eventKey);
      return "follow_gate_sent";
    }

    const followTitle = `Follow @${igAcct.username}`.length <= 20 ? `Follow @${igAcct.username}` : "Follow Profile";
    const buttons: TemplateButton[] = [
      { type: "web_url", title: followTitle, url: `https://www.instagram.com/${igAcct.username}/` },
      { type: "postback", title: "Done", payload: `FG_LINK:${rule.id}` },
    ];
    await sendDm(ctx, {
      workspaceId: ws, igAccountId, igUserId: d.igUserId, recipientId: senderId,
      text: `Please follow @${igAcct.username} first to unlock your link, then tap Done below!`,
      buttons, source: "comment_rule", marker: `dm:${d.messageId}:fg_prompt`, statRule: rule.id,
    });
    await markEventSeen(ctx, eventKey);
    return "follow_gate_prompt";
  }

  // Pro rule: if AI Persona is ON, AI Persona handles DMs exclusively (skip Welcome Message).
  const ent = await getEntitlement(ctx, ws);
  const persona = isProActive(ent)
    ? await withTenant(ctx.db, ws, async (tx) =>
        (await tx.select({ on: aiPersonaConfigs.isActive }).from(aiPersonaConfigs).where(eq(aiPersonaConfigs.igAccountId, igAccountId)).limit(1))[0])
    : undefined;

  if (isProActive(ent) && persona?.on) {
    await withTenant(ctx.db, ws, (tx) => tx.insert(igContacts).values({
      workspaceId: ws, igAccountId, senderIgId: senderId, welcomeSentAt: ctx.now(),
    }).onConflictDoNothing());
    if (d.text) {
      await ctx.queues.aiPersona.add("reply", { workspaceId: ws, igAccountId, senderId, messageId: d.messageId, text: d.text },
        { jobId: `ai_${d.messageId}` });
      await markEventSeen(ctx, eventKey);
      return "ai_scheduled";
    }
    await markEventSeen(ctx, eventKey);
    return "stored_only";
  }

  // Welcome Bot quick-reply tap (works via webhook payload OR fallback poller title text)
  const welcomeCfg = await withTenant(ctx.db, ws, async (tx) =>
    (await tx.select().from(welcomeBotConfigs).where(eq(welcomeBotConfigs.igAccountId, igAccountId)).limit(1))[0]);

  if (welcomeCfg?.isActive && welcomeCfg.icebreakers.length > 0) {
    const payloadId = d.quickReplyPayload?.startsWith("IB:") ? d.quickReplyPayload.slice(3) : null;
    const normalizedText = d.text?.trim().toLowerCase() ?? "";
    const ib = payloadId
      ? welcomeCfg.icebreakers.find((i) => i.id === payloadId)
      : (normalizedText ? welcomeCfg.icebreakers.find((i) => i.title.trim().toLowerCase() === normalizedText) : undefined);

    if (ib) {
      const usedKey = `fg:ib:used:${igAccountId}:${senderId}`;
      await ctx.redis.sadd(usedKey, ib.id);
      await ctx.redis.expire(usedKey, 30 * 24 * 3600);
      const usedSet = new Set(await ctx.redis.smembers(usedKey));
      const remaining = welcomeCfg.icebreakers
        .filter((i) => !usedSet.has(i.id))
        .map((i) => ({ title: i.title, payload: `IB:${i.id}` }));

      await sendDm(ctx, {
        workspaceId: ws, igAccountId, igUserId: d.igUserId, recipientId: senderId,
        text: ib.reply,
        quickReplies: remaining.length ? remaining : undefined,
        source: "welcome_bot", marker: `dm:${d.messageId}:icebreaker`,
      });
      await bump(ctx, { workspaceId: ws, igAccountId, scope: "account", scopeId: igAccountId, metric: "icebreaker_taps" });
      await markEventSeen(ctx, eventKey);
      return "icebreaker";
    }
    if (payloadId) {
      await markEventSeen(ctx, eventKey);
      return "icebreaker_unknown";
    }
  }

  // Atomic first-contact detection: only the first DM triggers the Welcome Message.
  const welcome = await withTenant(ctx.db, ws, async (tx) => {
    const inserted = await tx.insert(igContacts).values({ workspaceId: ws, igAccountId, senderIgId: senderId })
      .onConflictDoNothing().returning({ id: igContacts.id });
    if (inserted.length > 0) {
      const claimed = await tx.update(igContacts).set({ welcomeSentAt: ctx.now() })
        .where(and(eq(igContacts.id, inserted[0]!.id), isNull(igContacts.welcomeSentAt))).returning({ id: igContacts.id });
      return claimed.length > 0;
    }
    const claimed = await tx.update(igContacts).set({ welcomeSentAt: ctx.now() })
      .where(and(eq(igContacts.igAccountId, igAccountId), eq(igContacts.senderIgId, senderId), isNull(igContacts.welcomeSentAt)))
      .returning({ id: igContacts.id });
    return claimed.length > 0;
  });

  if (welcome && welcomeCfg?.isActive) {
    await ctx.redis.del(`fg:ib:used:${igAccountId}:${senderId}`);
    await ctx.queues.dmWelcome.add("welcome", { workspaceId: ws, igAccountId, senderId },
      { jobId: `welcome_${igAccountId}_${senderId}`, delay: welcomeCfg.delaySeconds * 1000 });
    await markEventSeen(ctx, eventKey);
    return "welcome_scheduled";
  }

  await markEventSeen(ctx, eventKey);
  return "stored_only";
}
