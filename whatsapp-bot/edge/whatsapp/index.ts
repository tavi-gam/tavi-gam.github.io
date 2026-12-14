import { AsyncLocalStorage } from 'node:async_hooks';
// Supabase Edge Function: WhatsApp Cloud API webhook for תביא גם.
// Serverless, free, no QR, no ban risk. Reuses the super_ok-gated RPCs already in the DB.
// Secrets (set in Supabase > Edge Functions > Secrets):
//   ADMIN_PASS, GEMINI_KEY, WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, WHATSAPP_VERIFY_TOKEN
// SB_URL / SB_KEY default to the known public values; override via env if needed.
const SB_URL = Deno.env.get('SB_URL') ?? 'https://iqspnyespxskqrznpvcz.supabase.co';
const SB_KEY = Deno.env.get('SB_KEY') ?? 'sb_publishable_XZF0tC5GMduD2LHvZ70D5g_9eUZs9vi';
const PASS   = Deno.env.get('ADMIN_PASS') ?? '';
const GKEY   = Deno.env.get('GEMINI_KEY') ?? '';
const WA_TOKEN = Deno.env.get('WHATSAPP_TOKEN') ?? '';
const WA_PHONE = Deno.env.get('WHATSAPP_PHONE_ID') ?? '';
const VERIFY   = Deno.env.get('WHATSAPP_VERIFY_TOKEN') ?? '';
const APP_SECRET = Deno.env.get('WA_APP_SECRET') ?? '';
if (!PASS) console.error('FATAL CONFIG: ADMIN_PASS is not set - shop_bot_msg_new will reject every call');
const GRAPH = 'https://graph.facebook.com/v21.0';
const BIZ = 'תביא גם: אפליקציית רשימת קניות משפחתית משותפת עם השוואת מחירים בין רשתות הסופר. חינמית, בדפדפן ובטלפון, ללא התקנה. כל המשפחה רואה ומעדכנת את אותה רשימה בזמן אמת.';

const rpc = async (fn: string, body: Record<string, unknown>) => {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: 'POST',
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pass: PASS, ...body }) });
  if (!r.ok) throw new Error(`${fn} ${r.status}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
};

// ---- compact Hebrew menu router --------------------------------------------

let PRICES: any = null, PRICES_AT = 0;
async function prices(): Promise<any> {
  if (PRICES && Date.now() - PRICES_AT < 10 * 60e3) return PRICES;
  try { PRICES = await fetch(`https://tavi-gam.github.io/prices.json?t=${Date.now()}`).then(r => r.json()); PRICES_AT = Date.now(); } catch {}
  return PRICES;
}
const norm = (x: string) => x.replace(/["'׳״`]/g, '').replace(/\s+/g, ' ').trim();
async function findProducts(q: string): Promise<string[]> {
  const ch = (await prices())?.chains || {}; const names = new Set<string>();
  for (const k of Object.keys(ch)) for (const n of Object.keys(ch[k]?.items || {})) names.add(n);
  const nq = norm(q); if (!nq) return [];
  const all = [...names];
  const exact = all.find(n => norm(n) === nq); if (exact) return [exact];
  const words = nq.split(' ');
  return all.filter(n => { const nn = norm(n); return nn.includes(nq) || words.every(w => nn.includes(w)); })
            .sort((a, b) => a.length - b.length).slice(0, 6);
}
async function priceCompare(name: string): Promise<string> {
  const ch = (await prices())?.chains || {}; const rows: { chain: string; p: number; n?: string }[] = [];
  for (const k of Object.keys(ch)) { const it = ch[k]?.items?.[name]; if (it && it.p > 0) rows.push({ chain: k, p: it.p, n: it.n }); }
  if (!rows.length) return `לא מצאתי כרגע מחיר ל"${name}".`;
  rows.sort((a, b) => a.p - b.p);
  const medal = ['🥇', '🥈', '🥉'];
  const top = rows.slice(0, 3).map((r, i) => `${medal[i]} ${r.chain} – ${r.p.toFixed(2)}₪`).join('\n');
  const save = rows.length > 1 ? `\n\n💡 חיסכון של ${(rows[rows.length - 1].p - rows[0].p).toFixed(2)}₪ לעומת היקר ביותר (${rows[rows.length - 1].chain}).` : '';
  return `🛒 *${name}*\n${top}${save}`;
}

async function aiAnswer(q: string, product: string | null, price: number | null): Promise<string | null> {
  if (!GKEY) return null;
  const facts = [BIZ, product ? `מוצר: ${product}${price != null ? ` — הכי זול ${price}₪` : ' — אין מחיר במאגר'}.` : ''].filter(Boolean).join('\n');
  const prompt = `את/ה עוזר/ת תמיכה של "תביא גם". ענה/י בעברית, קצר (עד 3 משפטים), חם ועובדתי.\nהשתמש/י אך ורק במידע הבא. אם אין תשובה בו — החזר/י בדיוק NO_ANSWER.\n---\n${facts}\n---\nשאלה: ${q}`;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GKEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, maxOutputTokens: 200 } }) });
    if (!r.ok) return null;
    const j = await r.json();
    const t = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    return (!t || /NO_ANSWER/.test(t)) ? null : t;
  } catch { return null; }
}

// ---- interactive menu tree ---------------------------------------------------
type Row = { id: string; title: string; description?: string };
type Out = { k: 't'; body: string } | { k: 'b'; body: string; buttons: Row[] }
         | { k: 'l'; header: string; body: string; button: string; rows: Row[] };
const T = (body: string): Out => ({ k: 't', body });
const B = (body: string, buttons: Row[]): Out => ({ k: 'b', body, buttons });
const ROOT_BTN = { id: 'root', title: 'תפריט ראשי' };
const ROOT_ROWS: Row[] = [
  { id: 'how', title: 'איך משתמשים באפליקציה' }, { id: 'sub', title: 'המנוי שלי' },
  { id: 'price', title: 'בדיקת מחיר מוצר' }, { id: 'bug', title: 'דיווח על תקלה' },
  { id: 'idea', title: 'הצעה לשיפור' }, { id: 'human', title: 'שיחה עם נציג' }];
const HOW_ROWS: Row[] = [
  { id: 'how_list', title: 'יצירת רשימה והוספה', description: 'יצירת רשימה והוספת מוצרים' },
  { id: 'how_family', title: 'צירוף בני משפחה' }, { id: 'how_shop', title: 'מצב קנייה בסופר' },
  { id: 'how_prices', title: 'השוואת מחירים בין רשתות' }, { id: 'back', title: 'חזרה לתפריט' }];
const HOW: Record<string, string> = {
  how_list: 'נכנסים ל-https://tavi-gam.github.io ומזינים שם וקוד משפחה.\nבלשונית הרשימה כותבים שם מוצר ולוחצים על הוספה.\nהרשימה נשמרת ומתעדכנת אוטומטית.',
  how_family: 'קוד המשפחה משותף לכל בני הבית: שולחים אותו לבני המשפחה והם מזינים אותו באתר.\nאפשר גם ללחוץ על הכפתור "📲 הזמנת בן משפחה" באפליקציה.\nכולם רואים את אותה רשימה בזמן אמת.',
  how_shop: 'במצב קנייה בסופר מסמנים מוצרים שכבר הכנסתם לעגלה.\nהמוצרים המסומנים נראים לכל המשפחה, כך שאף אחד לא קונה פעמיים.',
  how_prices: 'האפליקציה משווה את מחירי המוצרים ברשימה בין רשתות הסופר.\nהמחיר מוצג לכל רשת, ואפשר לראות איפה הקנייה זולה יותר.' };
const TOPIC_ROWS: Row[] = [
  { id: 't_sub', title: 'מנוי ותשלום' }, { id: 't_bug', title: 'תקלה באפליקציה' },
  { id: 't_q', title: 'שאלה על המוצר או מחירים' }, { id: 't_other', title: 'משהו אחר' }];
const topicList = (): Out => ({ k: 'l', header: 'שיחה עם נציג 👤', body: 'בשמחה! על מה תרצו לדבר?', button: 'בחירה', rows: TOPIC_ROWS });
const END_TEXT = 'השיחה עם הנציג הסתיימה 🙏 תודה שפניתם!';
const rootList = (name: string): Out => ({ k: 'l', header: 'תביא גם 🛒', body: `היי ${name ? name + ' ' : ''}👋 כיצד אוכל לעזור לך?`, button: 'בחירה', rows: ROOT_ROWS });
const howList = (): Out => ({ k: 'l', header: 'איך משתמשים באפליקציה', body: 'על מה תרצו לשמוע?', button: 'בחירה', rows: HOW_ROWS });

type Res = { out: Out[]; state: string; escalate?: boolean; collected?: Record<string, unknown> };

async function priceAnswer(q: string): Promise<Res> {
  const more = [{ id: 'price', title: 'מוצר נוסף' }, ROOT_BTN];
  const found = await findProducts(q);
  if (found.length === 1) return { out: [B(await priceCompare(found[0]), more)], state: 'root' };
  if (found.length > 1) return { out: [{ k: 'l', header: 'מצאתי כמה מוצרים 🔎', body: `לאיזה מהם התכוונתם ב"${q}"?`, button: 'בחירה',
    rows: found.map((n, i) => ({ id: `pp${i}`, title: n })) }], state: 'await_price_pick', collected: { opts: found } };
  const ai = await aiAnswer(q, q, null);
  return { out: [B(ai || `לא מצאתי את "${q}" במאגר המחירים 🤷 נסו שם קצר יותר, למשל "חלב" או "במבה".`, more)], state: 'await_price' };
}

async function addReport(kind: 'bug' | 'idea', text: string, family: string | null) {
  if (family) { try { await rpc('shop_report_add', { code: family, p_kind: kind, p_category: 'whatsapp', p_message: text, p_context: { source: 'whatsapp' }, p_email: null, p_urgency: 'normal', p_screenshot: null }); } catch {} }
  else { try { await rpc('shop_super_audit_add', { p_action: 'wa_report_nofamily', p_detail: { kind, message: text } }); } catch {} }
}

async function subStatus(family: string | null): Promise<string> {
  if (!family) return 'כדי לראות את מצב המנוי צריך לחבר את המספר למשפחה: באפליקציה לוחצים על "📲 חיבור לוואטסאפ של התמיכה" ושולחים לכאן את הקוד שמתקבל.';
  try { const f = await rpc('shop_super', {}); const rec = (f?.families || []).find((x: any) => x.code === family);
    if (rec) return `מצב המנוי: ${rec.state || 'לא ידוע'}${rec.paid_until ? ` · בתוקף עד ${rec.paid_until}` : rec.trial_until ? ` · ניסיון עד ${rec.trial_until}` : ''}.`;
  } catch {}
  return 'לא הצלחתי לאחזר את המנוי כרגע. נסו שוב מאוחר יותר.';
}

async function route(id: string | null, text: string, family: string | null, name: string, cur: string, col: Record<string, any> = {}): Promise<Res> {
  const t = (text || '').trim();
  if (cur === 'await_topic' && !(t === '0' || /^(תפריט)$/.test(t))) {
    let tid = id && TOPIC_ROWS.some(r => r.id === id) ? id : (/^[1-4]$/.test(t) ? TOPIC_ROWS[+t - 1].id : null);
    const topic = tid ? TOPIC_ROWS.find(r => r.id === tid)!.title : t.slice(0, 80);
    if (!topic) return { out: [topicList()], state: 'await_topic' };
    return { out: [T(`נושא: ${topic}\nתארו בקצרה במה מדובר, ונציג יחזור אליכם 🙂`)], state: 'await_desc', collected: { topic } };
  }
  if (cur === 'await_desc' && !id && t && t !== '0') {
    const c = { topic: col.topic || 'כללי', desc: t.slice(0, 500), at: new Date().toISOString() };
    return { out: [T('תודה! העברתי לנציג 👤 נחזור אליכם בהקדם.\n(אפשר להמשיך לכתוב כאן כל פרט נוסף)')], state: 'human', escalate: true, collected: c };
  }
  const root = (): Res => ({ out: [rootList(name)], state: 'root' });
  if (id && /^pp\d$/.test(id) && Array.isArray(col.opts) && col.opts[+id.slice(2)]) return { out: [B(await priceCompare(col.opts[+id.slice(2)]), [{ id: 'price', title: 'מוצר נוסף' }, ROOT_BTN])], state: 'root' };
  if (!id) {
    if (t === '0' || /^(תפריט|היי|שלום|hi|hello)$/i.test(t)) id = 'root';
    else if (cur === 'await_price') return await priceAnswer(t);
    else if (cur === 'await_price_pick') {
      const opts: string[] = Array.isArray(col.opts) ? col.opts : [];
      const n = /^\d+$/.test(t) ? opts[+t - 1] : opts.find(o => o === t);
      if (n) return { out: [B(await priceCompare(n), [{ id: 'price', title: 'מוצר נוסף' }, ROOT_BTN])], state: 'root' };
      return await priceAnswer(t);
    }
    else if (cur === 'await_bug' || cur === 'await_idea') {
      await addReport(cur === 'await_bug' ? 'bug' : 'idea', t, family);
      return { out: [B('תודה! נקלט ✅', [ROOT_BTN])], state: 'root' };
    }
    else if (t === '9' || /נציג|אנושי|בן אדם/.test(t)) id = 'human';
    else if (cur === 'how' && /^[1-5]$/.test(t)) id = HOW_ROWS[+t - 1].id;
    else if (cur === 'how' && /^\d+$/.test(t)) return { out: [howList()], state: 'how' };
    else if (/^[1-6]$/.test(t)) id = ROOT_ROWS[+t - 1].id;
    else {
      const ai = await aiAnswer(t, null, null);
      return ai ? { out: [B(ai, [ROOT_BTN])], state: 'root' } : root();
    }
  }
  const more = [{ id: 'back_how', title: 'עוד שאלות' }, ROOT_BTN];
  if (HOW[id]) return { out: [B(HOW[id], more)], state: 'how' };
  switch (id) {
    case 'how': case 'back_how': return { out: [howList()], state: 'how' };
    case 'sub': return { out: [B(await subStatus(family), [{ id: 'human', title: 'נציג' }, ROOT_BTN])], state: 'root' };
    case 'price': return { out: [T('איזה מוצר לבדוק? 🔎 כתבו את שם המוצר (למשל: חלב, במבה, קוטג׳)\nאשווה לכם בין הרשתות ואגיד איפה הכי זול.')], state: 'await_price' };
    case 'bug': return { out: [T('תארו בקצרה את התקלה: מה ניסיתם לעשות ומה קרה?')], state: 'await_bug' };
    case 'idea': return { out: [T('תארו בקצרה את ההצעה לשיפור')], state: 'await_idea' };
    case 'human': return { out: [topicList()], state: 'await_topic' };
    default: return root();
  }
}

async function verifySig(raw: string, header: string | null): Promise<boolean> {
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const hex = header.slice(7).toLowerCase();
  if (hex.length !== mac.length * 2) return false;
  let bad = 0; for (let i = 0; i < mac.length; i++) { const b = parseInt(hex.slice(i * 2, i * 2 + 2), 16); bad |= Number.isNaN(b) ? 1 : (mac[i] ^ b); }
  return bad === 0;
}

async function graph(to: string, type: string, content: Record<string, unknown>) {
  const r = await fetch(`${GRAPH}/${WA_PHONE}/messages`, { method: 'POST',
    headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type, [type]: content }) });
  if (!r.ok) throw new Error(`sendWA ${r.status}: ${(await r.text()).slice(0, 300)}`);
}
const sendWA = (to: string, body: string) => ALS.getStore() ? (ALS.getStore()!.push(body), Promise.resolve()) : graph(to, 'text', { body });
const clip = (s: string, n: number) => [...s].slice(0, n).join('');

async function sendList(to: string, header: string, body: string, button: string, rows: Row[]) {
  await graph(to, 'interactive', { type: 'list', header: { type: 'text', text: clip(header, 60) }, body: { text: body }, action: { button: clip(button, 20),
    sections: [{ title: 'אפשרויות', rows: rows.map(r => ({ id: r.id, title: clip(r.title, 24), ...(r.description ? { description: clip(r.description, 72) } : {}) })) }] } });
}

async function sendButtons(to: string, body: string, buttons: Row[]) {
  await graph(to, 'interactive', { type: 'button', body: { text: body }, action: { buttons: buttons.slice(0, 3).map(b => ({ type: 'reply', reply: { id: b.id, title: clip(b.title, 20) } })) } });
}

const NUM: Record<string, string> = { root: '0', price: '3', human: '9', back_how: '1-4' };
function asText(o: Out): string {
  if (o.k === 't') return o.body;
  if (o.k === 'b') return o.body + '\n\n' + o.buttons.map(b => `${NUM[b.id] ?? '0'} – ${b.title}`).join('\n');
  return `*${o.header}*\n${o.body}\n\n` + o.rows.map((r, i) => `${i + 1}️⃣ ${r.title}`).join('\n') + '\n\n(שלחו את מספר האפשרות)';
}
const ALS = new AsyncLocalStorage<string[]>();   // relay mode: per-request reply sink
const sendOut = (to: string, o: Out) => ALS.getStore() ? (ALS.getStore()!.push(asText(o)), Promise.resolve()) : o.k === 't' ? sendWA(to, o.body) : o.k === 'b' ? sendButtons(to, o.body, o.buttons) : sendList(to, o.header, o.body, o.button, o.rows);

Deno.serve(async (req) => {
  const url = new URL(req.url);
  // 1) webhook verification (Meta GET)
  if (req.method === 'GET') {
    if (url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === VERIFY)
      return new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 });
    return new Response('forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('ok');
  const raw = await req.text();
  const relayKey = req.headers.get('x-relay-key');
  if (relayKey !== null) {
    // WhatsApp-Web relay (local whatsapp-web.js process): same brain, replies returned as text
    if (!PASS || relayKey !== PASS) return new Response('forbidden', { status: 403 });
    let b: any; try { b = JSON.parse(raw); } catch { return new Response('bad', { status: 400 }); }
    if (b.op === 'end' || b.op === 'outbox') {
      try {
        if (b.op === 'end') { const ch = String(b.from || '').replace(/\D/g, ''); if (ch) await rpc('shop_super_wa_end', { p_chat: ch }); }
        const rows = await rpc('shop_bot_outbox_take', {});
        const sends: { to: string; text: string }[] = [];
        for (const o of (Array.isArray(rows) ? rows : [])) {
          if (o.body === '__END__') { sends.push({ to: o.chat, text: END_TEXT }); sends.push({ to: o.chat, text: asText({ ...rootList(''), body: 'איך תרצו להמשיך?' } as Out) }); }
          else sends.push({ to: o.chat, text: o.body });
        }
        return Response.json({ sends });
      } catch (e) { console.error('relay op', e); return Response.json({ sends: [] }, { status: 500 }); }
    }
    const from = String(b.from || '').replace(/\D/g, '');
    if (!from || typeof b.text !== 'string') return new Response('bad', { status: 400 });
    const sink: string[] = [];
    const fake = { entry: [{ changes: [{ value: { contacts: [{ profile: { name: String(b.name || '') } }],
      messages: [{ id: String(b.id || ''), from, timestamp: String(Date.now()), type: 'text', text: { body: b.text } }] } }] }] };
    const res = await ALS.run(sink, () => handle(fake));
    return Response.json({ ok: res.status < 500, replies: sink }, { status: res.status < 500 ? 200 : 500 });
  }
  if (APP_SECRET) {
    if (!(await verifySig(raw, req.headers.get('x-hub-signature-256')))) return new Response('bad signature', { status: 401 });
  } else console.warn('WA_APP_SECRET not set: webhook signature NOT verified');
  let payload: any; try { payload = JSON.parse(raw); } catch { return new Response('bad', { status: 400 }); }
  return handle(payload);
});

async function handle(payload: any): Promise<Response> {
  let eventId = '';
  try {
    const msg = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg || (msg.type !== 'text' && msg.type !== 'interactive')) return new Response('ok');   // ignore other types/status
    const ir = msg.type === 'interactive' ? (msg.interactive?.list_reply ?? msg.interactive?.button_reply) : null;
    if (msg.type === 'interactive' && !ir) return new Response('ok');
    const from = String(msg.from); const chatId = from;
    const inId: string | null = ir ? String(ir.id) : null;
    const text: string = ir ? String(ir.title || ir.id) : (msg.text?.body || '');
    const name: string = String(payload?.entry?.[0]?.changes?.[0]?.value?.contacts?.[0]?.profile?.name || '').trim();
    eventId = String(msg.id || `${from}:${msg.timestamp}`);
    // dedup
    let isNew: boolean;
    try { isNew = await rpc('shop_bot_msg_new', { p_event_id: eventId, p_chat: chatId, p_dir: 'in', p_body: text }); }
    catch (e) { console.error('dedup failed', e); return new Response('dedup error', { status: 500 }); }  // Meta retries
    if (!isNew) return new Response('ok');
    // phone auto-link: "חיבור XXXXXXXX" / "LINK XXXXXXXX"
    const lm = text.trim().match(/^(?:חיבור|LINK)[\s:-]+(\S.{0,60})$/i);
    if (lm) {
      const code = lm[1].trim();
      let linked: string | null = null;
      try { linked = await rpc('shop_bot_link_by_code', { p_code: code, p_phone: from }); } catch (e) { console.error('link failed', e); }
      if (!linked && /^[A-Z0-9]{8}$/i.test(code)) {
        try { linked = await rpc('shop_bot_link_by_token', { p_token: code.toUpperCase(), p_phone: from }); } catch {}
      }
      try { await sendWA(from, linked ? 'החשבון חובר למשפחה ✅ מעכשיו אפשר לשאול על המנוי שלך.' : 'קוד המשפחה לא נמצא. בדקו את הקוד באפליקציה ונסו שוב.');
      if (linked) {
        let st: any = null; try { const rows = await rpc('shop_bot_convo_get', { p_chat: chatId }); st = Array.isArray(rows) ? rows[0] : rows; } catch {}
        await sendOut(from, rootList(name));
        await rpc('shop_bot_convo_save', { p_chat: chatId, p_family: typeof linked === 'string' ? linked : null, p_mode: st?.mode || 'AUTO',
          p_current: 'root', p_prev: st?.current_menu ?? null, p_collected: {} }).catch(() => {});
      }
      } catch (e) { console.error('link reply failed', e); }   // token already consumed: never retry
      return new Response('ok');
    }
    // resolve family + conversation state
    if (name) rpc('shop_bot_contact_name', { p_phone: from, p_name: name }).catch(() => {});
    let family: string | null = null; try { family = await rpc('shop_bot_contact_resolve', { p_phone: from }); } catch {}
    let state: any = null; try { const rows = await rpc('shop_bot_convo_get', { p_chat: chatId }); state = Array.isArray(rows) ? rows[0] : rows; } catch {}
    const mode = state?.mode || 'AUTO';
    await rpc('shop_bot_metric', { p_name: 'messages' }).catch(() => {});
    if (mode !== 'AUTO') return new Response('ok');                        // human owns the chat → bot silent
    const r = await route(inId, text, family, name, String(state?.current_menu || 'root'), (state?.collected && typeof state.collected === 'object') ? state.collected : {});
    // re-check mode: an admin may have taken over while we were computing the reply
    try { const rows = await rpc('shop_bot_convo_get', { p_chat: chatId }); const st = Array.isArray(rows) ? rows[0] : rows;
      if (st?.mode && st.mode !== 'AUTO') return new Response('ok'); } catch {}
    await rpc('shop_bot_convo_save', { p_chat: chatId, p_family: family, p_mode: r.escalate ? 'PAUSED' : 'AUTO',
      p_current: r.state, p_prev: state?.current_menu ?? null, p_collected: r.collected ?? {} }).catch(() => {});
    if (r.escalate) await rpc('shop_super_audit_add', { p_action: 'wa_escalate', p_detail: { chat: chatId, ...(r.collected || {}) } }).catch(() => {});
    for (const o of r.out) await sendOut(from, o);
    if (GKEY) await rpc('shop_bot_metric', { p_name: 'replies' }).catch(() => {});
    return new Response('ok');
  } catch (e) {
    console.error(e);
    // un-mark so Meta's retry is processed instead of dropped as a duplicate
    if (eventId) await rpc('shop_bot_msg_unmark', { p_event_id: eventId }).catch((e2) => console.error('unmark failed', e2));
    return new Response('error', { status: 500 });                         // Meta retries
  }
}
