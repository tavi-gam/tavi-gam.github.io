// Edge Function: one-line Hebrew summary of a WhatsApp chat for the CRM, stored on the conversation.
// POST {pass, chat} -> {ok, summary}. Secret: GEMINI_KEY. Phone numbers are never sent to Gemini.
const SB_URL = Deno.env.get('SB_URL') ?? 'https://iqspnyespxskqrznpvcz.supabase.co';
const SB_KEY = Deno.env.get('SB_KEY') ?? 'sb_publishable_XZF0tC5GMduD2LHvZ70D5g_9eUZs9vi';
const GKEY = Deno.env.get('GEMINI_KEY') ?? '';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };

const rpc = async (fn: string, body: Record<string, unknown>) => {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: 'POST',
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn} ${r.status}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
};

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
  } catch (e) { console.log('listmodels err', String(e)); }
  const want = ['gemini-flash-lite-latest','gemini-flash-latest','gemini-3.5-flash-lite','gemini-3.5-flash','gemini-3.6-flash','gemini-3.7-flash'];
  CANDS = want.filter((n) => names.length ? names.includes(n) : true);
  for (const n of names) if (/flash/.test(n) && !bad.test(n) && !CANDS.includes(n)) CANDS.push(n);
  if (!CANDS.length) CANDS = ['gemini-flash-latest'];
  return CANDS;
}

const callGemini = (model: string, prompt: string) =>
  fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GKEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 200 } }) });

async function summarize(prompt: string): Promise<string> {
  let last = '';
  for (const model of await candidates()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const resp = await callGemini(model, prompt);
      if (resp.ok) {
        const j = await resp.json();
        return String(j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim().replace(/\s*\n+\s*/g, ' ').slice(0, 160);
      }
      const b = await resp.text(); last = `${resp.status} ${model}`; console.log('gemini fail', resp.status, model, b.slice(0, 200));
      if (resp.status === 503) { await new Promise((s) => setTimeout(s, 700)); continue; }
      break;
    }
  }
  throw new Error('gemini ' + last);
}

// strip anything that looks like a phone number before it reaches the model
const scrub = (s: string) => s.replace(/\+?\d[\d\s().-]{6,}\d/g, '[מספר]').slice(0, 500);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });
  if (req.method !== 'POST') return J({ error: 'method' }, 405);
  let body: any; try { body = await req.json(); } catch { return J({ error: 'bad json' }, 400); }
  const pass = String(body?.pass || '');
  const chat = String(body?.chat || '').replace(/@c\.us$/, '');
  if (!pass || !chat) return J({ error: 'pass+chat required' }, 400);
  if (!GKEY) return J({ error: 'GEMINI_KEY not set' }, 500);
  try {
    const ok = await rpc('shop_super_ok', { pass });
    if (!ok) return J({ error: 'unauthorized' }, 403);
    const rows = await rpc('shop_super_wa_messages', { pass, p_chat: chat, p_limit: 30 });
    if (!Array.isArray(rows) || !rows.length) return J({ error: 'no messages' }, 404);
    const convo = rows.map((m: any) => `${m.direction === 'in' ? 'לקוח' : 'תמיכה'}: ${scrub(String(m.body || ''))}`).join('\n');
    const prompt = `להלן שיחת ווטסאפ בין לקוח לתמיכה של אפליקציית "תביא גם" (רשימת קניות משפחתית).
כתוב/י שורה אחת בעברית, עד 120 תווים, שכוללת: נושא השיחה + מצב נוכחי + הצעד הבא. בלי מספרי טלפון, בלי מירכאות, בלי הקדמה. החזר/י את השורה בלבד.

${convo}`;
    const summary = await summarize(prompt);
    if (!summary) return J({ error: 'empty summary' }, 502);
    await rpc('shop_super_wa_summary_set', { pass, p_chat: chat, p_summary: summary });
    return J({ ok: true, summary });
  } catch (e) { return J({ error: String(e) }, 500); }
});
