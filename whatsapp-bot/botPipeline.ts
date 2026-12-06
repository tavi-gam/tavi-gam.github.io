// ============================================================================
// botPipeline — one entry point. Ties routing + sync + human-takeover suppression.
// ============================================================================
import { WhatsAppBotEvent, ConversationState } from "./botEvents";
import { routeBotEvent, BotReply, Lookups } from "./botRouting";
import { syncBotEventToApp, Store } from "./botSync";
import { ConvoStore } from "./controlStoreAdapter";

export interface PipelineDeps { store: Store; lookups: Lookups; convos: ConvoStore; }
export interface PipelineResult {
  reply: BotReply | null;              // null = bot sends nothing
  botSuppressedByHumanMode: boolean;   // true when a human owns the chat
  escalated: boolean;                  // this event handed the chat to a human
  nextMenu: string;
}

const fresh = (e: WhatsAppBotEvent): ConversationState => ({
  chatId: e.chatId, conversationId: e.chatId, familyId: e.familyId,
  mode: "AUTO", currentMenu: "root", previousMenu: null, collected: {}, updatedAt: Date.now(),
});

export async function processWhatsAppBotEvent(e: WhatsAppBotEvent, d: PipelineDeps): Promise<PipelineResult> {
  const state = (await d.convos.get(e.chatId)) || fresh(e);

  // Human takeover: when the admin owns the chat (MANUAL/PAUSED), the bot stays silent.
  if (state.mode !== "AUTO") {
    await d.store.bumpMetric("messages"); // still count inbound; no reply
    return { reply: null, botSuppressedByHumanMode: true, escalated: false, nextMenu: state.currentMenu };
  }

  const route = routeBotEvent(e, state, d.lookups);
  const outcome = await syncBotEventToApp(e, route, d.store);

  const next: ConversationState = {
    ...state, familyId: e.familyId ?? state.familyId,
    previousMenu: state.currentMenu, currentMenu: route.nextMenu,
    mode: route.escalate ? "PAUSED" : state.mode,   // escalate → bot off until admin acts
    updatedAt: Date.now(),
  };
  await d.convos.save(next);

  return {
    reply: outcome.skipped ? null : route.reply,     // dedup → no double reply
    botSuppressedByHumanMode: false,
    escalated: !!route.escalate,
    nextMenu: route.nextMenu,
  };
}

/** Render a BotReply into a single WhatsApp text (numbered options). */
export function formatReply(r: BotReply): string {
  if (!r.options?.length) return r.text;
  return r.text + "\n\n" + r.options.map((o, i) => `${i + 1}. ${o}`).join("\n");
}
