import { eq } from "drizzle-orm";
import { igAccounts, welcomeBotConfigs, withTenant } from "@flowgram/db";
import type { TemplateButton } from "@flowgram/ig-client";
import type { DmWelcomeJob } from "@flowgram/shared";
import type { Ctx } from "../context.js";
import { getEntitlement, isProActive } from "../services/entitlement.js";
import { sendDm } from "../services/sender.js";

const FLOWGRAM_URL = (process.env.APP_ORIGIN ?? "https://flowgram-dgmy.onrender.com").replace(/\/$/, "");

export async function processWelcome(ctx: Ctx, d: DmWelcomeJob): Promise<"sent" | "skipped"> {
  const { cfg, igUserId } = await withTenant(ctx.db, d.workspaceId, async (tx) => ({
    cfg: (await tx.select().from(welcomeBotConfigs).where(eq(welcomeBotConfigs.igAccountId, d.igAccountId)).limit(1))[0],
    igUserId: (await tx.select({ id: igAccounts.igUserId }).from(igAccounts).where(eq(igAccounts.id, d.igAccountId)).limit(1))[0]?.id,
  }));
  if (!cfg?.isActive || !igUserId) return "skipped"; // turned off during the human-like delay

  const ent = await getEntitlement(ctx, d.workspaceId);
  const isPro = isProActive(ent);
  const quickReplies = cfg.icebreakers.map((i) => ({ title: i.title, payload: `IB:${i.id}` }));

  let text = cfg.messageTemplate;
  let buttons: TemplateButton[] | undefined;

  if (!isPro) {
    if (quickReplies.length === 0) {
      buttons = [{ type: "web_url", title: "Try FlowGram Free", url: FLOWGRAM_URL }];
    } else {
      text = `${text}\n\nPowered by FlowGram: ${FLOWGRAM_URL}`;
    }
  }

  const res = await sendDm(ctx, {
    workspaceId: d.workspaceId, igAccountId: d.igAccountId, igUserId, recipientId: d.senderId,
    text, quickReplies: quickReplies.length ? quickReplies : undefined, buttons,
    source: "welcome_bot", marker: `welcome:${d.igAccountId}:${d.senderId}`,
  });
  return res.sent ? "sent" : "skipped";
}
