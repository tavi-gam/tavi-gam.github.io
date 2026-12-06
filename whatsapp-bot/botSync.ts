// ============================================================================
// Agent 3 — App & Control Sync  (idempotent; maps bot events → תביא גם CRM)
// Side effects go through the injected `Store` so this stays testable.
// ============================================================================
import { WhatsAppBotEvent } from "./botEvents";
import { RouteResult } from "./botRouting";

export interface Store {
  seenEventIds: Set<string>;                           // dedup (persist in DB in prod)
  addTask(t: { title: string; family?: string; priority: "low"|"normal"|"high"; status: "open" }): Promise<void>;
  openTicket(t: { family?: string; kind: "bug"|"idea"; message: string; urgency: "low"|"normal"|"high"; status: "new" }): Promise<string>;
  recordManualProduct(p: { family?: string; name: string }): Promise<void>;
  setConversationMode(chatId: string, mode: "WAITING_FOR_HUMAN"): Promise<void>;
  notifyAdmin(kind: "human_requested"|"new_ticket"|"bot_unanswered", detail: Record<string, unknown>): Promise<void>;
  logAudit(action: string, detail: Record<string, unknown>): Promise<void>;
  bumpMetric(name: "messages"|"tickets"|"handoffs"|"manual_products"): Promise<void>;
}

export interface SyncOutcome { skipped: boolean; ticketId?: string; }

/** Persist the effects of one routed event. Idempotent on event.eventId. */
export async function syncBotEventToApp(
  event: WhatsAppBotEvent,
  route: RouteResult,
  store: Store
): Promise<SyncOutcome> {
  if (store.seenEventIds.has(event.eventId)) return { skipped: true }; // already handled
  store.seenEventIds.add(event.eventId);
  await store.bumpMetric("messages");

  // Human takeover request
  if (route.escalate || event.action === "human_agent") {
    await store.setConversationMode(event.chatId, "WAITING_FOR_HUMAN");
    await store.notifyAdmin("human_requested", { chatId: event.chatId, family: event.familyId });
    await store.logAudit("wa_handoff", { chatId: event.chatId, family: event.familyId });
    await store.bumpMetric("handoffs");
    return { skipped: false };
  }

  if (!route.needsSync) return { skipped: false };

  // Manual product (not in catalog) → feed the existing auto-approve threshold flow
  if (event.action === "manual_product") {
    const name = event.payload?.productName || event.text || "";
    if (name) {
      await store.recordManualProduct({ family: event.familyId, name });
      await store.bumpMetric("manual_products");
      await store.logAudit("wa_manual_product", { family: event.familyId, name });
    }
    return { skipped: false };
  }

  // Support request → open a ticket (shopping.reports) + a follow-up task
  if (event.action === "support_ticket" || event.payload?.ticketKind || route.nextMenu === "root") {
    const message = (event.text || "").trim();
    if (message) {
      const ticketId = await store.openTicket({
        family: event.familyId,
        kind: event.payload?.ticketKind || "bug",
        message,
        urgency: event.payload?.urgency || "normal",
        status: "new",
      });
      await store.addTask({ title: `מעקב פנייה מוואטסאפ: ${message.slice(0, 40)}`, family: event.familyId, priority: "normal", status: "open" });
      await store.notifyAdmin("new_ticket", { ticketId, chatId: event.chatId });
      await store.logAudit("wa_ticket_open", { ticketId, family: event.familyId });
      await store.bumpMetric("tickets");
      return { skipped: false, ticketId };
    }
  }

  return { skipped: false };
}
