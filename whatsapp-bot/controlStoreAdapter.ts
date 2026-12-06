// ============================================================================
// controlStoreAdapter — binds Store + Lookups to the REAL "תביא גם" backend.
// Runs SERVER-SIDE only (holds ADMIN_PASS). Never ship this to the browser.
// ============================================================================
import { Store } from "./botSync";
import { Lookups } from "./botRouting";
import { ConversationState } from "./botEvents";

export interface TaviConfig {
  SB_URL: string;          // https://iqspnyespxskqrznpvcz.supabase.co
  SB_KEY: string;          // publishable key (ok on server)
  ADMIN_PASS: string;      // super_ok password — SERVER SECRET
  siteBase: string;        // https://tavi-gam.github.io  (for prices.json)
}

const rpc = (c: TaviConfig, name: string, body: Record<string, unknown>) =>
  fetch(`${c.SB_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: c.SB_KEY, Authorization: "Bearer " + c.SB_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ pass: c.ADMIN_PASS, ...body }),
  }).then(r => (r.ok ? r.json() : Promise.reject(new Error(name + " " + r.status))));

// ---- Lookups (reads: catalog, prices.json, families) ----------------------
export function makeTaviLookups(c: TaviConfig): Lookups {
  let prices: any = null, catalog: any[] = [], fams: any = null;
  const load = async () => {
    if (!prices) prices = await fetch(`${c.siteBase}/prices.json?t=${Date.now()}`).then(r => r.json()).catch(() => ({ chains: {} }));
    if (!catalog.length) catalog = await rpc(c, "shop_global_cat", {}).catch(() => []) || [];
    if (!fams) fams = await rpc(c, "shop_super", {}).catch(() => ({ families: [], price: "" }));
  };
  const cheapest = (name: string) => {
    const ch = prices?.chains || {}; let best: number | null = null;
    for (const k of Object.keys(ch)) { const it = ch[k]?.items?.[name]; if (it && it.p > 0) best = best == null ? it.p : Math.min(best, it.p); }
    return best;
  };
  return {
    // category labels aren't stored as text in the catalog (numeric index) →
    // expose distinct categories only if the catalog carries a label; else [].
    categories: () => Array.from(new Set(catalog.map(x => x.cat_label).filter(Boolean))),
    products: (cat) => catalog.filter(x => x.cat_label === cat).map(x => x.n),
    product: (name) => { const inCat = catalog.some(x => x.n === name); const p = cheapest(name);
      return (inCat || p != null) ? { name, price: p, inStock: p != null } : null; },
    isInCatalog: (name) => catalog.some(x => x.n === name),
    subscription: (familyId) => { const f = (fams?.families || []).find((x: any) => x.code === familyId || x.fid === familyId || x.id === familyId);
      if (!f) return { state: "unknown" }; return { state: f.state, until: f.paid_until || f.trial_until, price: fams?.price }; },
    faqs: () => [], // TODO: knowledge-base table (PART 10) — empty until added, never invented
    // prime caches once before first use:  await (lookups as any)._load?.()
    _load: load,
  } as Lookups & { _load: () => Promise<void> };
}

// ---- Store (writes: tickets, tasks, audit, conversation mode) --------------
export function makeTaviStore(c: TaviConfig, convo: ConvoStore): Store {
  return {
    seenEventIds: new Set<string>(), // TODO prod: back by whatsapp_messages(event_id unique)
    async addTask(t) { await rpc(c, "shop_super_task_add", { p_title: t.title, p_description: null, p_due: null, p_priority: t.priority, p_family: t.family ?? null, p_report: null }).catch(() => {}); },
    async openTicket(t) {
      // family-scoped RPC: only when we resolved a real family (phone→family link).
      if (t.family) { const id = await rpc(c, "shop_report_add", { code: t.family, p_kind: t.kind, p_category: "whatsapp", p_message: t.message, p_context: { source: "whatsapp" }, p_email: null, p_urgency: t.urgency, p_screenshot: null }).catch(() => null); if (id) return String(id); }
      // no family → don't lose it: log + task (until whatsapp_contacts link exists)
      await this.logAudit("wa_ticket_nofamily", { message: t.message });
      await this.addTask({ title: "פנייה מוואטסאפ ללא משפחה: " + t.message.slice(0, 40), priority: t.urgency === "high" ? "high" : "normal", status: "open" });
      return "";
    },
    async recordManualProduct(p) { await this.logAudit("wa_manual_product", { family: p.family, name: p.name }); await this.addTask({ title: "מוצר מוואטסאפ לבדיקה לקטלוג: " + p.name, family: p.family, priority: "low", status: "open" }); },
    async setConversationMode(chatId, mode) { const s = (await convo.get(chatId)) || null; if (s) await convo.save({ ...s, mode: mode === "WAITING_FOR_HUMAN" ? "PAUSED" : s.mode, updatedAt: Date.now() }); },
    async notifyAdmin(kind, detail) { await this.logAudit("wa_notify_" + kind, detail); /* optional: also window.__push server-side */ },
    async logAudit(action, detail) { await rpc(c, "shop_super_audit_add", { p_action: action, p_detail: detail }).catch(() => {}); }, // TODO add RPC shop_super_audit_add
    async bumpMetric(name) { await rpc(c, "shop_bot_metric", { p_name: name }).catch(() => {}); }, // TODO add RPC + whatsapp counters
  };
}

// ---- Conversation state store (per chat) -----------------------------------
export interface ConvoStore { get(chatId: string): Promise<ConversationState | null>; save(s: ConversationState): Promise<void>; }
// TODO prod: implement over a `whatsapp_conversations` table. In-memory fallback:
export const memoryConvoStore = (): ConvoStore => { const m = new Map<string, ConversationState>();
  return { async get(id) { return m.get(id) || null; }, async save(s) { m.set(s.chatId, s); } }; };
