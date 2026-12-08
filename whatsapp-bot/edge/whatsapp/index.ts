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
const FOOT = '\n\nהקלד/י: 0 תפריט ראשי · 9 נציג אנושי';
const MAIN =
  'שלום! אני העוזר של *תביא גם* 🛒\nבמה אפשר לעזור?\n' +
  '1️⃣ איך האפליקציה עובדת\n2️⃣ בדיקת מחיר של מוצר\n3️⃣ מצב המנוי שלי\n4️⃣ דיווח תקלה / הצעה\n9️⃣ דיבור עם נציג אנושי';

async function cheapest(name: string): Promise<number | null> {
  try { const p = await fetch(`https://tavi-gam.github.io/prices.json?t=${Date.now()}`).then(r => r.json());
    const ch = p?.chains || {}; let best: number | null = null;
    for (const k of Object.keys(ch)) { const it = ch[k]?.items?.[name]; if (it && it.p > 0) best = best == null ? it.p : Math.min(best, it.p); }
    return best; } catch { return null; }
}

// pick a currently-available Gemini model (names/availability change over time)
let CANDS: string[] = [];
async function candidates(): Promise<string[]> {
  if (CANDS.length) return CANDS;
  const bad = /preview|exp|image|tts|transcribe|computer|robotics|lyria|nano|gemma|antigravity|deep-research|omni|2\.5-flash$|1\.5|1\.0/;
  let names: string[] = [];
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${GKEY}&pageSize=200`);
    if (r.ok) { const j = await r.json();
      names = (j.models || []).filter((m: any) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m: any) => String(m.name || '').replace(/^models\//, ''));
    }
  } catch { /* ignore */ }
  const want = ['gemini-flash-lite-latest','gemini-flash-latest','gemini-3.5-flash-lite','gemini-3.5-flash','gemini-3.6-flash'];
  const ok = (n: string) => names.length ? names.includes(n) : true;
  CANDS = want.filter(ok);
  for (const n of names) if (/flash/.test(n) && !bad.test(n) && !CANDS.includes(n)) CANDS.push(n);
  if (!CANDS.length) CANDS = ['gemini-flash-latest'];
  return CANDS;
}

async function aiAnswer(q: string, product: string | null, price: number | null): Promise<string | null> {
  if (!GKEY) return null;
  const facts = [BIZ, product ? `מוצר: ${product}${price != null ? ` — הכי זול ${price}₪` : ' — אין מחיר במאגר'}.` : ''].filter(Boolean).join('\n');
  const prompt = `את/ה עוזר/ת תמיכה של "תביא גם". ענה/י בעברית, קצר (עד 3 משפטים), חם ועובדתי.\nהשתמש/י אך ורק במידע הבא. אם אין תשובה בו — החזר/י בדיוק NO_ANSWER.\n---\n${facts}\n---\nשאלה: ${q}`;
  for (const model of await candidates()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GKEY}`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, maxOutputTokens: 200 } }) });
        if (r.ok) { const j = await r.json(); const t = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
          return (!t || /NO_ANSWER/.test(t)) ? null : t; }
        if (r.status === 503) { await new Promise(s => setTimeout(s, 600)); continue; } // transient
        break; // 404/other → next model
      } catch { break; }
    }
  }
  return null;
}

async function route(text: string, family: string | null): Promise<{ reply: string; escalate?: boolean }> {
  const t = (text || '').trim();
  if (t === '0' || /תפריט/.test(t)) return { reply: MAIN };
  if (t === '9' || /נציג|אנושי|בן אדם/.test(t)) return { reply: 'מעביר אותך לנציג אנושי 👤 — נחזור אליך בהקדם.' , escalate: true };
  if (t === '1') return { reply: BIZ + '\nפשוט נכנסים לאתר, מזינים שם וקוד משפחה — וכל המשפחה חולקת רשימה אחת.' + FOOT };
  if (t === '3') {
    if (!family) return { reply: 'כדי לבדוק מנוי צריך לקשר את המספר למשפחה. בינתיים אפשר לבדוק באפליקציה תחת הגדרות.' + FOOT };
    try { const f = await rpc('shop_super', {}); const rec = (f?.families || []).find((x: any) => x.code === family);
      if (rec) return { reply: `מצב המנוי: ${rec.state || 'לא ידוע'}${rec.paid_until ? ` · בתוקף עד ${rec.paid_until}` : rec.trial_until ? ` · ניסיון עד ${rec.trial_until}` : ''}.` + FOOT };
    } catch {}
    return { reply: 'לא הצלחתי לאחזר את המנוי כרגע. נסה/י שוב מאוחר יותר.' + FOOT };
  }
  if (t === '4' || /תקלה|בעיה|לא עובד|דיווח|הצעה/.test(t)) {
    if (family) { try { await rpc('shop_report_add', { code: family, p_kind: 'bug', p_category: 'whatsapp', p_message: text, p_context: { source: 'whatsapp' }, p_email: null, p_urgency: 'normal', p_screenshot: null }); } catch {} }
    else { try { await rpc('shop_super_audit_add', { p_action: 'wa_report_nofamily', p_detail: { message: text } }); } catch {} }
    return { reply: 'תודה! הדיווח נקלט ויטופל. 🙏' + FOOT };
  }
  if (/מחיר|כמה עולה/.test(t)) { const name = t.replace(/.*?(מחיר של|מחיר|כמה עולה)\s*/, '').trim() || t;
    const p = await cheapest(name);
    if (p != null) return { reply: `המחיר הזול ביותר שמצאתי ל"${name}": ${p}₪.` + FOOT };
    const ai = await aiAnswer(text, name, null); return { reply: (ai || `לא מצאתי מחיר ל"${name}" במאגר. אפשר להוסיף אותו ברשימה באפליקציה.`) + FOOT };
  }
  // free text -> Gemini grounded, else main menu
  const ai = await aiAnswer(text, null, null);
  return { reply: (ai || 'לא בטוח שהבנתי. הנה מה שאפשר:\n' + MAIN) + (ai ? FOOT : '') };
}

async function sendWA(to: string, body: string) {
  await fetch(`${GRAPH}/${WA_PHONE}/messages`, { method: 'POST',
    headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }) });
  // store the bot's outbound reply so the full conversation shows in the CRM
  try { await rpc('shop_bot_msg_out', { p_chat: to, p_body: body }); } catch { /* ignore */ }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  // 1) webhook verification (Meta GET)
  if (req.method === 'GET') {
    if (url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === VERIFY)
      return new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 });
    return new Response('forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('ok');
  let payload: any; try { payload = await req.json(); } catch { return new Response('bad', { status: 400 }); }
  try {
    const msg = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg || msg.type !== 'text') return new Response('ok');           // ignore non-text/status
    const from = String(msg.from); const chatId = from; const text = msg.text?.body || '';
    const eventId = String(msg.id || `${from}:${msg.timestamp}`);
    // dedup
    const isNew = await rpc('shop_bot_msg_new', { p_event_id: eventId, p_chat: chatId, p_dir: 'in', p_body: text }).catch(() => true);
    if (!isNew) return new Response('ok');
    // app handoff: "(קוד משפחה: XXXX)" links this phone to the family
    let family: string | null = null;
    const codeM = text.match(/קוד\s*משפחה:\s*([A-Za-z0-9\-]{2,40})/);
    if (codeM) { family = codeM[1]; try { await rpc('shop_bot_contact_link', { p_phone: from, p_family: family, p_name: null }); } catch {} }
    // resolve family from a previously linked phone
    if (!family) { try { family = await rpc('shop_bot_contact_resolve', { p_phone: from }); } catch {} }
    let state: any = null; try { const rows = await rpc('shop_bot_convo_get', { p_chat: chatId }); state = Array.isArray(rows) ? rows[0] : rows; } catch {}
    const mode = state?.mode || 'AUTO';
    await rpc('shop_bot_metric', { p_name: 'messages' }).catch(() => {});
    if (mode !== 'AUTO') return new Response('ok');                        // human owns the chat → bot silent
    const r = await route(text, family);
    await rpc('shop_bot_convo_save', { p_chat: chatId, p_family: family, p_mode: r.escalate ? 'PAUSED' : 'AUTO',
      p_current: 'root', p_prev: state?.current_menu ?? null, p_collected: {} }).catch(() => {});
    if (r.escalate) await rpc('shop_super_audit_add', { p_action: 'wa_escalate', p_detail: { chat: chatId } }).catch(() => {});
    await sendWA(from, r.reply);
    if (GKEY) await rpc('shop_bot_metric', { p_name: 'replies' }).catch(() => {});
    return new Response('ok');
  } catch (e) { console.error(e); return new Response('ok'); }            // always 200 so Meta doesn't retry-storm
});
