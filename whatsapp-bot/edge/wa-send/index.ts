// Edge Function: admin sends a WhatsApp message from the CRM, and stores it.
// Called from the control page by an authenticated admin (sends their `pass`).
// Secrets: WHATSAPP_TOKEN, WHATSAPP_PHONE_ID (same as the whatsapp webhook).
const SB_URL = Deno.env.get('SB_URL') ?? 'https://iqspnyespxskqrznpvcz.supabase.co';
const SB_KEY = Deno.env.get('SB_KEY') ?? 'sb_publishable_XZF0tC5GMduD2LHvZ70D5g_9eUZs9vi';
const WA_TOKEN = Deno.env.get('WHATSAPP_TOKEN') ?? '';
const WA_PHONE = Deno.env.get('WHATSAPP_PHONE_ID') ?? '';
const GRAPH = 'https://graph.facebook.com/v21.0';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };

const rpc = async (fn: string, body: Record<string, unknown>) => {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: 'POST',
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn} ${r.status}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });
  if (req.method !== 'POST') return J({ error: 'method' }, 405);
  let body: any; try { body = await req.json(); } catch { return J({ error: 'bad json' }, 400); }
  const pass = String(body?.pass || '');
  const to = String(body?.to || '').replace(/\D/g, '');          // digits only
  const chat = String(body?.chat || to).replace(/@c\.us$/, '').replace(/\D/g, '');   // digits-only, matches webhook chat id
  const text = String(body?.body || '').slice(0, 4000);
  if (!pass || !to || !text) return J({ error: 'pass+to+body required' }, 400);
  try {
    const ok = await rpc('shop_super_ok', { pass });             // verify admin
    if (!ok) return J({ error: 'unauthorized' }, 403);
    if (!WA_TOKEN || !WA_PHONE) return J({ error: 'WhatsApp not configured (set WHATSAPP_TOKEN + WHATSAPP_PHONE_ID)' }, 500);
    const r = await fetch(`${GRAPH}/${WA_PHONE}/messages`, { method: 'POST',
      headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }) });
    if (!r.ok) { const b = await r.text(); return J({ error: 'whatsapp ' + r.status, detail: b.slice(0, 300) }, 502); }
    await rpc('shop_bot_msg_out', { pass, p_chat: chat, p_body: text }).catch(() => {});
    return J({ ok: true });
  } catch (e) { return J({ error: String(e) }, 500); }
});
