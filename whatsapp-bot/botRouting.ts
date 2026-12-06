// ============================================================================
// Agent 2 — Bot Routing & Lookup  (pure functions, Hebrew RTL replies)
// No side effects: all data comes in via the injected `Lookups` object.
// ============================================================================
import { WhatsAppBotEvent, ConversationState } from "./botEvents";

export interface BotReply {
  text: string;                  // Hebrew message to send
  options?: string[];            // numbered menu options (1..n), if any
}
export interface RouteResult {
  reply: BotReply;
  nextMenu: string;              // next bot_flow node id
  needsSync: boolean;            // Agent 3 should persist something
  escalate?: boolean;            // → WAITING_FOR_HUMAN
}

// Data access the router needs — injected so the router stays pure/testable.
export interface Lookups {
  categories(): string[];                                   // from catalog
  products(category: string): string[];                     // from catalog
  product(name: string): { name: string; price: number | null; inStock: boolean } | null;
  isInCatalog(name: string): boolean;
  subscription(familyId?: string):
    { state: "paid" | "trial" | "expired" | "unknown"; until?: string; price?: string } ;
  faqs(): { q: string; a: string }[];
}

const money = (p: number | null) => (p == null ? "אין מחיר" : "₪" + p);
const MAIN_FOOTER = ["🔙 חזרה", "🏠 תפריט ראשי", "👤 נציג אנושי"];

const MAIN_MENU: BotReply = {
  text: "היי 👋 ברוך הבא לתביא גם!\nאיך אפשר לעזור לך היום?",
  options: [
    "🛒 צפייה במוצרים",
    "💰 בירור מחירים",
    "❓ שאלות נפוצות",
    "💬 שירות לקוחות / דיווח תקלה",
    "👤 מעבר לנציג אנושי",
  ],
};

const isGreeting = (t?: string) =>
  !!t && /^(היי|שלום|הי|בוקר טוב|ערב טוב|צהריים טובים|מה נשמע|אהלן)/.test(t.trim());

/** Pure router: given an event + current state, return the reply + next menu. */
export function routeBotEvent(
  event: WhatsAppBotEvent,
  state: ConversationState,
  look: Lookups
): RouteResult {
  // Opening greeting or explicit start → main menu
  if (event.action === "start" || event.action === "home" ||
      (event.action === "free_text" && isGreeting(event.text))) {
    return { reply: MAIN_MENU, nextMenu: "root", needsSync: false };
  }

  if (event.action === "human_agent") {
    return {
      reply: { text: "מעביר אותך לנציג אנושי 🙏 נחזור אליך כאן בהקדם." },
      nextMenu: state.currentMenu, needsSync: true, escalate: true,
    };
  }

  if (event.action === "back") {
    const to = state.previousMenu || "root";
    return { reply: to === "root" ? MAIN_MENU : { text: "חזרה ⤵️", options: MAIN_FOOTER }, nextMenu: to, needsSync: false };
  }

  if (event.action === "select_category") {
    const cat = event.payload?.category || "";
    const items = look.products(cat);
    if (!items.length)
      return { reply: { text: `לא נמצאו מוצרים בקטגוריה "${cat}".`, options: MAIN_FOOTER }, nextMenu: "root", needsSync: false };
    return { reply: { text: `מוצרים ב${cat}:`, options: [...items, ...MAIN_FOOTER] }, nextMenu: "category:" + cat, needsSync: false };
  }

  if (event.action === "select_product" || event.action === "price_lookup") {
    const name = event.payload?.productName || event.text || "";
    const p = look.product(name);
    if (!p)
      return {
        reply: { text: `לא מצאתי את "${name}" בקטלוג. רוצה לדווח עליו כמוצר חדש? כתוב/י "כן".`, options: MAIN_FOOTER },
        nextMenu: "manual:" + name, needsSync: false,
      };
    return {
      reply: { text: `${p.name}\nמחיר: ${money(p.price)}\n${p.inStock ? "✅ במלאי" : "⚠️ חסר במלאי"}`, options: MAIN_FOOTER },
      nextMenu: state.currentMenu, needsSync: false,
    };
  }

  if (event.action === "manual_product") {
    const name = event.payload?.productName || event.text || "";
    if (look.isInCatalog(name))
      return routeBotEvent({ ...event, action: "select_product" }, state, look);
    return {
      reply: { text: `תודה! רשמתי את "${name}" כבקשת מוצר. הוא ייבדק להוספה לקטלוג 🙌`, options: MAIN_FOOTER },
      nextMenu: "root", needsSync: true, // Agent 3 records the manual product
    };
  }

  if (event.action === "subscription_info") {
    const s = look.subscription(event.familyId);
    const txt = s.state === "paid" ? `המנוי שלך פעיל${s.until ? ` עד ${s.until}` : ""} ✅`
      : s.state === "trial" ? `אתה בתקופת ניסיון${s.until ? ` עד ${s.until}` : ""} ⏳`
      : s.state === "expired" ? `תקופת הניסיון הסתיימה. לחידוש: ${s.price || "פנה לשירות"}`
      : "לא זיהיתי את פרטי המנוי שלך. אפשר לעבור לנציג אנושי.";
    return { reply: { text: txt, options: MAIN_FOOTER }, nextMenu: "root", needsSync: false };
  }

  if (event.action === "support_ticket") {
    return {
      reply: { text: "ספר/י לי בקצרה מה הבעיה או ההצעה, ואפתח עבורך פנייה 📝", options: MAIN_FOOTER },
      nextMenu: "support:awaiting_detail", needsSync: false,
    };
  }

  if (event.action === "faq") {
    const list = look.faqs().slice(0, 8).map((f, i) => `${i + 1}. ${f.q}`);
    return { reply: { text: "שאלות נפוצות:", options: [...list, ...MAIN_FOOTER] }, nextMenu: "faq", needsSync: false };
  }

  // Default: unknown free text while inside a support flow → open a ticket
  if (state.currentMenu === "support:awaiting_detail" && event.text) {
    return {
      reply: { text: "קיבלתי, פתחתי פנייה וניצור קשר 🙏", options: MAIN_FOOTER },
      nextMenu: "root", needsSync: true, // Agent 3 opens the ticket
    };
  }

  // Fallback → main menu (never invent an answer)
  return { reply: { text: "לא בטוח שהבנתי 🙂 בחר/י מהתפריט:", ...MAIN_MENU }, nextMenu: "root", needsSync: false };
}
