// Tavi Gam — WhatsApp bot server entry.
// Wires: config(env) -> Lookups(real DB) -> ConvoStore(DB) -> Store(real RPCs) -> WhatsApp.
import 'dotenv/config';
import { makeTaviLookups, makeTaviStore, ConvoStore, TaviConfig } from './controlStoreAdapter.js';
import { processWhatsAppBotEvent, formatReply } from './botPipeline.js';
import { ConversationState, BotAction } from './botEvents.js';
import { startWhatsApp } from './waConnector.js';
import { aiAnswer } from './ai.js';

const GEMINI_KEY = process.env.GEMINI_KEY || '';   // server-side only; empty => menus only
const BIZ = 'תביא גם: אפליקציית רשימת קניות משפחתית משותפת עם השוואת מחירים בין רשתות הסופר. חינמית, עובדת בדפדפן ובטלפון, ללא התקנה. כל בני המשפחה רואים ומעדכנים את אותה רשימה בזמן אמת.';

const cfg: TaviConfig = {
  SB_URL:    req('SB_URL'),
  SB_KEY:    req('SB_KEY'),
  ADMIN_PASS:req('ADMIN_PASS'),      // SERVER SECRET — never shipped to browser
  siteBase:  process.env.SITE_BASE || 'https://tavi-gam.github.io',
};
function req(k: string){ const v = process.env[k]; if(!v){ console.error(`missing env ${k}`); process.exit(1);} return v!; }

async function rpc(fn: string, args: Record<string, unknown>){
  const r = await fetch(`${cfg.SB_URL}/rest/v1/rpc/${fn}`, {
    method:'POST',
    headers:{ apikey: cfg.SB_KEY, Authorization:`Bearer ${cfg.SB_KEY}`, 'Content-Type':'application/json' },
    body: JSON.stringify({ pass: cfg.ADMIN_PASS, ...args }),
  });
  if(!r.ok) throw new Error(`${fn} ${r.status} ${await r.text()}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}

// DB dedup: insert inbound msg; true only if new (idempotent per eventId)
async function isNew(eventId: string, chatId: string, body: string){
  try { return !!(await rpc('shop_bot_msg_new',{ p_event_id:eventId, p_chat:chatId, p_dir:'in', p_body:body })); }
  catch(e){ console.error('dedup', e); return true; }           // fail-open on infra error
}

// raw text / numbered choice -> BotAction (router resolves numbers against the live menu)
function toAction(text: string): { action: BotAction; payload?: any } {
  const t = (text || '').trim();
  if (/^[1-9]$/.test(t)) return { action: 'main_menu', payload: { optionId: t } };
  if (/נציג|אנושי|בן אדם|מישהו/.test(t)) return { action: 'human_agent' };
  if (/מחיר|כמה עולה/.test(t))           return { action: 'price_lookup', payload: { productName: t } };
  if (/תקלה|בעיה|לא עובד|דיווח/.test(t)) return { action: 'support_ticket', payload: { ticketKind: 'bug' } };
  if (/מנוי|ניסיון|תשלום/.test(t))        return { action: 'subscription_info' };
  return { action: 'free_text', payload: {} };
}

// ConvoStore backed by whatsapp_conversations (get/save full ConversationState)
const convos: ConvoStore = {
  async get(chatId){
    const rows = await rpc('shop_bot_convo_get',{ p_chat: chatId }).catch(()=>null);
    const row = Array.isArray(rows) ? rows[0] : rows;
    if(!row) return null;
    return { chatId, conversationId: chatId, familyId: row.family ?? undefined,
      mode: row.mode, currentMenu: row.current_menu ?? 'root', previousMenu: row.previous_menu ?? null,
      collected: row.collected ?? {}, updatedAt: Date.parse(row.updated_at) || Date.now() } as ConversationState;
  },
  async save(s){
    await rpc('shop_bot_convo_save',{ p_chat:s.chatId, p_family:s.familyId ?? null,
      p_mode:s.mode, p_current:s.currentMenu ?? 'root', p_prev:s.previousMenu ?? null,
      p_collected: s.collected ?? {} }).catch(e=>console.error('convo.save', e));
  },
};

async function main(){
  const lookups = makeTaviLookups(cfg);
  await (lookups as any)._load?.();            // prime catalog / prices.json / families
  const store = makeTaviStore(cfg, convos);
  const deps = { store, lookups, convos };

  await startWhatsApp({
    onMessage: async ({ eventId, chatId, text, phone, timestamp }) => {
      if(!(await isNew(eventId, chatId, text))) return null;      // already handled
      let family: string | undefined;
      try { family = (await rpc('shop_bot_contact_resolve',{ p_phone: phone })) || undefined; } catch {}
      const { action, payload } = toAction(text);
      const res = await processWhatsAppBotEvent(
        { eventId, chatId, familyId: family, action, payload, text, timestamp },
        deps
      );
      if (res.botSuppressedByHumanMode) return null;              // human owns the chat
      // free-text → try grounded Gemini first; else fall back to the menu reply
      if (action === 'free_text' && GEMINI_KEY) {
        let product = null; try { product = (lookups as any).product?.(text) ?? null; } catch {}
        const faqs = (() => { try { return (lookups as any).faqs?.() || []; } catch { return []; } })();
        const ai = await aiAnswer(GEMINI_KEY, text, { business: BIZ, faqs, product });
        if (ai) { store.bumpMetric('ai_answered').catch(()=>{}); return ai; }
      }
      return res.reply ? formatReply(res.reply) : null;
    },
  });
  console.log('Tavi WhatsApp bot running. Scan the QR above: WhatsApp > Linked devices.');
}
main().catch(e => { console.error(e); process.exit(1); });
