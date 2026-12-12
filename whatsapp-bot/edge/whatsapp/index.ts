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

async function verifySig(raw: string, header: string | null): Promise<boolean> {
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const hex = header.slice(7).toLowerCase();
  if (hex.length !== mac.length * 2) return false;
  let bad = 0; for (let i = 0; i < mac.length; i++) { const b = parseInt(hex.slice(i * 2, i * 2 + 2), 16); bad |= Number.isNaN(b) ? 1 : (mac[i] ^ b); }
  return bad === 0;
}

async function sendWA(to: string, body: string) {
  const r = await fetch(`${GRAPH}/${WA_PHONE}/messages`, { method: 'POST',
    headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }) });
  if (!r.ok) throw new Error(`sendWA ${r.status}: ${(await r.text()).slice(0, 300)}`);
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
  const raw = await req.text();
  if (APP_SECRET) {
    if (!(await verifySig(raw, req.headers.get('x-hub-signature-256')))) return new Response('bad signature', { status: 401 });
  } else console.warn('WA_APP_SECRET not set: webhook signature NOT verified');
  let payload: any; try { payload = JSON.parse(raw); } catch { return new Response('bad', { status: 400 }); }
  let eventId = '';
  try {
    const msg = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg || msg.type !== 'text') return new Response('ok');           // ignore non-text/status
    const from = String(msg.from); const chatId = from; const text = msg.text?.body || '';
    eventId = String(msg.id || `${from}:${msg.timestamp}`);
    // dedup
    let isNew: boolean;
    try { isNew = await rpc('shop_bot_msg_new', { p_event_id: eventId, p_chat: chatId, p_dir: 'in', p_body: text }); }
    catch (e) { console.error('dedup failed', e); return new Response('dedup error', { status: 500 }); }  // Meta retries
    if (!isNew) return new Response('ok');
    // phone auto-link: "חיבור XXXXXXXX" / "LINK XXXXXXXX"
    const lm = text.trim().match(/^(?:חיבור|LINK)[\s-]*([A-Z0-9]{8})$/i);
    if (lm) {
      let linked: string | null = null;
      try { linked = await rpc('shop_bot_link_by_token', { p_token: lm[1].toUpperCase(), p_phone: from }); } catch (e) { console.error('link failed', e); }
      await sendWA(from, linked ? 'החשבון חובר למשפחה ✅ מעכשיו אפשר לשאול על המנוי שלך.' : 'הקוד לא תקין או שפג תוקפו. אפשר ליצור קוד חדש באפליקציה.');
      return new Response('ok');
    }
    // resolve family + conversation state
    let family: string | null = null; try { family = await rpc('shop_bot_contact_resolve', { p_phone: from }); } catch {}
    let state: any = null; try { const rows = await rpc('shop_bot_convo_get', { p_chat: chatId }); state = Array.isArray(rows) ? rows[0] : rows; } catch {}
    const mode = state?.mode || 'AUTO';
    await rpc('shop_bot_metric', { p_name: 'messages' }).catch(() => {});
    if (mode !== 'AUTO') return new Response('ok');                        // human owns the chat → bot silent
    const r = await route(text, family);
    // re-check mode: an admin may have taken over while we were computing the reply
    try { const rows = await rpc('shop_bot_convo_get', { p_chat: chatId }); const st = Array.isArray(rows) ? rows[0] : rows;
      if (st?.mode && st.mode !== 'AUTO') return new Response('ok'); } catch {}
    await rpc('shop_bot_convo_save', { p_chat: chatId, p_family: family, p_mode: r.escalate ? 'PAUSED' : 'AUTO',
      p_current: 'root', p_prev: state?.current_menu ?? null, p_collected: {} }).catch(() => {});
    if (r.escalate) await rpc('shop_super_audit_add', { p_action: 'wa_escalate', p_detail: { chat: chatId } }).catch(() => {});
    await sendWA(from, r.reply);
    if (GKEY) await rpc('shop_bot_metric', { p_name: 'replies' }).catch(() => {});
    return new Response('ok');
  } catch (e) {
    console.error(e);
    // un-mark so Meta's retry is processed instead of dropped as a duplicate
    if (eventId) await rpc('shop_bot_msg_unmark', { p_event_id: eventId }).catch((e2) => console.error('unmark failed', e2));
    return new Response('error', { status: 500 });                         // Meta retries
  }
});
