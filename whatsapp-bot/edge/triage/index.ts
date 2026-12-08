// Edge Function: AI triage for support tickets (תביא גם).
// Called from the control page by an authenticated admin (sends their `pass`).
// Holds only GEMINI_KEY as a server secret. Writes via super_ok-gated RPCs.
const SB_URL = Deno.env.get('SB_URL') ?? 'https://iqspnyespxskqrznpvcz.supabase.co';
const SB_KEY = Deno.env.get('SB_KEY') ?? 'sb_publishable_XZF0tC5GMduD2LHvZ70D5g_9eUZs9vi';
const GKEY   = Deno.env.get('GEMINI_KEY') ?? '';
const CATS = ['תקלת סנכרון','מחירים','התחברות/קוד משפחה','ממשק','הצעת שיפור','חיוב/מנוי','אחר'];
const SEV  = ['גבוהה','בינונית','נמוכה'];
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
    } else console.log('listmodels', r.status, (await r.text()).slice(0, 200));
  } catch (e) { console.log('listmodels err', String(e)); }
  const want = ['gemini-flash-lite-latest','gemini-flash-latest','gemini-3.5-flash-lite','gemini-3.5-flash','gemini-3.6-flash','gemini-3.7-flash'];
  const ok = (n: string) => names.length ? names.includes(n) : true;
  CANDS = want.filter(ok);
  for (const n of names) if (/flash/.test(n) && !bad.test(n) && !CANDS.includes(n)) CANDS.push(n);
  if (!CANDS.length) CANDS = ['gemini-flash-latest'];
  console.log('candidates', CANDS.join(','));
  return CANDS;
}

async function callGemini(model: string, prompt: string): Promise<Response> {
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GKEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 400, responseMimeType: 'application/json' } }) });
}

async function gemini(target: any, others: any[]) {
  const list = others.slice(0, 20).map(o => `#${o.ticket_no}: ${String(o.message || '').slice(0, 120)}`).join('\n') || '(אין)';
  const prompt = `את/ה ממיין/ת פניות תמיכה של אפליקציית "תביא גם" (רשימת קניות משפחתית + השוואת מחירים).
החזר/י JSON תקין בלבד, ללא טקסט נוסף, במבנה:
{"category": <אחת מ: ${CATS.join(' | ')}>, "severity": <${SEV.join(' | ')}>, "summary": "<תקציר משפט אחד>", "reply": "<טיוטת תשובה קצרה ואדיבה למשתמש בעברית>", "dup_no": <מספר הכרטיס הכפול מהרשימה אם זו כפילות ברורה, אחרת null>}

הפנייה הנוכחית (#${target.ticket_no}):
סוג: ${target.kind || ''} · קטגוריה שדווחה: ${target.category || ''}
טקסט: ${String(target.message || '').slice(0, 800)}

פניות פתוחות אחרות (לבדיקת כפילות):
${list}`;
  const cands = await candidates();
  let r: Response | null = null; let last = '';
  outer: for (const model of cands) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const resp = await callGemini(model, prompt);
      if (resp.ok) { r = resp; break outer; }
      const b = await resp.text(); last = `${resp.status} ${model}`; console.log('gemini fail', resp.status, model, b.slice(0, 200));
      if (resp.status === 503) { await new Promise(s => setTimeout(s, 700)); continue; } // transient: retry same model
      break; // 404/400: move to next model
    }
  }
  if (!r) throw new Error('gemini ' + last);
  const j = await r.json();
  let t = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim().replace(/^```json\s*|\s*```$/g, '');
  const o = JSON.parse(t);
  return {
    category: CATS.includes(o.category) ? o.category : 'אחר',
    severity: SEV.includes(o.severity) ? o.severity : 'בינונית',
    summary: String(o.summary || '').slice(0, 300),
    reply: String(o.reply || '').slice(0, 1200),
    dup_no: (typeof o.dup_no === 'number' && o.dup_no !== target.ticket_no) ? o.dup_no : null,
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });
  if (req.method !== 'POST') return J({ error: 'method' }, 405);
  if (!GKEY) return J({ error: 'missing GEMINI_KEY secret' }, 500);
  let body: any; try { body = await req.json(); } catch { return J({ error: 'bad json' }, 400); }
  const pass = String(body?.pass || ''); const id = String(body?.id || '');
  if (!pass || !id) return J({ error: 'pass+id required' }, 400);
  try {
    const rows = await rpc('shop_super_reports', { pass });        // super_ok-gated; wrong pass -> []/null
    const all = Array.isArray(rows) ? rows : [];
    if (!all.length) return J({ error: 'unauthorized or no reports' }, 403);
    const target = all.find((r: any) => String(r.id) === id);
    if (!target) return J({ error: 'ticket not found' }, 404);
    const others = all.filter((r: any) => String(r.id) !== id && r.status && !['done','closed'].includes(r.status));
    const ai = await gemini(target, others);
    await rpc('shop_super_report_ai_set', { pass, p_id: id, p_category: ai.category, p_severity: ai.severity, p_summary: ai.summary, p_reply: ai.reply, p_dup_no: ai.dup_no });
    return J({ ok: true, ...ai });
  } catch (e) { return J({ error: String(e) }, 500); }
});
