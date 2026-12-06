// ============================================================================
// Agent 1 — Domain & Event Schema  ("תביא גם" WhatsApp bot)
// Transport-agnostic. No whatsapp-web.js / Cloud API specifics here.
// ============================================================================

/** Every discrete user action in the WhatsApp flow. */
export type BotAction =
  | "start"              // opening greeting (היי / שלום / בוקר טוב …)
  | "main_menu"          // show the main menu
  | "select_category"    // chose a catalog category
  | "select_product"     // chose a product within a category
  | "manual_product"     // typed a product not in the catalog
  | "price_lookup"       // asked the price of a product
  | "subscription_info"  // asked about their subscription/trial
  | "faq"                // opened FAQ / knowledge base
  | "support_ticket"     // opened a support request / reported a problem
  | "human_agent"        // asked for a human (→ WAITING_FOR_HUMAN)
  | "back"               // 🔙 previous menu
  | "home"               // 🏠 main menu
  | "free_text";         // natural-language message → AI intent detection

/** A single inbound user interaction (button tap OR text). eventId = dedup key. */
export interface WhatsAppBotEvent {
  eventId: string;                    // provider message id — idempotency key
  chatId: string;                     // WhatsApp chat id (phone/jid)
  familyId?: string;                  // resolved תביא גם family code/fid, if linked
  action: BotAction;
  payload?: {
    category?: string;                // e.g. "חלב וביצים"
    productName?: string;             // catalog or manual product
    ticketKind?: "bug" | "idea";
    urgency?: "low" | "normal" | "high";
    menuId?: string;                  // dynamic menu node id
    optionId?: string;                // chosen option id
  };
  text?: string;                      // raw text (free_text / manual_product / message body)
  timestamp: number;                  // ms epoch
}

// --- Conversation control state (human takeover) --------------------------
export type ConversationMode = "AUTO" | "MANUAL" | "PAUSED";

export interface ConversationState {
  chatId: string;
  conversationId: string;
  familyId?: string;
  mode: ConversationMode;             // AUTO=bot, MANUAL=admin, PAUSED=bot off
  currentMenu: string;                // current bot_flow node id ("root" = main)
  previousMenu: string | null;
  collected: Record<string, unknown>; // data gathered from the user this session
  updatedAt: number;
}

// ============================================================================
// Mapping: each action → the real "תביא גם" entity it reads/writes.
// These names match the live Supabase schema / admin RPCs.
// ============================================================================
export type TaviEntity =
  | "family_or_customer"        // shopping.families (+ members, presence, state)
  | "catalog_or_manual_product" // global_catalog + per-family manual items
  | "price_entry"               // prices.json chains (real price per network/branch)
  | "subscription_record"       // family.state: paid / trial / expired (+ dates)
  | "support_ticket"            // shopping.reports (kind, status, urgency, ticket_no)
  | "task_item"                 // shopping.tasks (open / overdue / done)
  | "bot_flow_node"             // dynamic menus + metrics (new: bot tables)
  | "audit_log";                // shopping.admin_audit

export const ACTION_ENTITY_MAP: Record<BotAction, TaviEntity[]> = {
  start:             ["family_or_customer"],
  main_menu:         ["bot_flow_node"],
  select_category:   ["catalog_or_manual_product", "price_entry"],
  select_product:    ["catalog_or_manual_product", "price_entry"],
  manual_product:    ["catalog_or_manual_product"], // checked vs auto-approve threshold
  price_lookup:      ["price_entry", "catalog_or_manual_product"],
  subscription_info: ["subscription_record"],
  faq:               ["bot_flow_node"],
  support_ticket:    ["support_ticket", "task_item"],
  human_agent:       ["family_or_customer", "audit_log"],
  back:              ["bot_flow_node"],
  home:              ["bot_flow_node"],
  free_text:         ["catalog_or_manual_product", "price_entry", "support_ticket"], // AI resolves
};
