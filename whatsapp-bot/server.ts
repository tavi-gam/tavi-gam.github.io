// Tavi Gam — WhatsApp Web relay.
// Runs on your computer, linked to YOUR WhatsApp number as a "linked device" (QR).
// Every incoming message is forwarded to the Supabase `whatsapp` edge function (the menu bot);
// its text replies are sent back. All menu logic, dedup, linking and CRM live in the edge function.
import 'dotenv/config';
import { startWhatsApp } from './waConnector.js';

const SB_URL = process.env.SB_URL || 'https://iqspnyespxskqrznpvcz.supabase.co';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
if (!ADMIN_PASS) { console.error('missing ADMIN_PASS in .env'); process.exit(1); }
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
process.on('uncaughtException', (e) => console.error('uncaughtException', e));
const SORRY = 'מצטערים, יש תקלה זמנית 🙏 נסו שוב בעוד כמה דקות.';

const HDR = { 'Content-Type': 'application/json', 'x-relay-key': ADMIN_PASS };
async function post(body: unknown, ms: number) {
  return fetch(`${SB_URL}/functions/v1/whatsapp`, { method: 'POST', signal: AbortSignal.timeout(ms), headers: HDR, body: JSON.stringify(body) });
}
type Send = { to: string; text: string };
const asSends = (j: any): Send[] => (Array.isArray(j?.sends) ? j.sends.filter((s: any) => s && s.to && typeof s.text === 'string') : []);

const wa = startWhatsApp({
  onAdminEnd: async (phone) => {
    try {
      const r = await post({ op: 'end', from: phone }, 20000);
      if (!r.ok) { console.error('end error', r.status); return []; }
      return asSends(await r.json());
    } catch (e) { console.error('end failed', (e as Error)?.message); return []; }
  },
  onMessage: async ({ eventId, phone, name, text }) => {
    let r: Response;
    try { r = await fetch(`${SB_URL}/functions/v1/whatsapp`, {
      method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { 'Content-Type': 'application/json', 'x-relay-key': ADMIN_PASS },
      body: JSON.stringify({ id: eventId, from: phone, name, text }),
    }); } catch (e) { console.error('bot unreachable', (e as Error)?.message); return [SORRY]; }
    if (r.status === 403) { console.error('ADMIN_PASS שגוי ב-.env'); return []; }
    if (!r.ok) { console.error('bot error', r.status); return [SORRY]; }
    const j = await r.json();
    return Array.isArray(j.replies) ? j.replies : [];
  },
});

// Outbox: messages written from the admin page, delivered every 8s while the bot runs.
let polling = false;
setInterval(async () => {
  if (polling) return;
  polling = true;
  try {
    const r = await post({ op: 'outbox' }, 20000);
    if (!r.ok) { console.error('outbox error', r.status); return; }
    for (const s of asSends(await r.json())) {
      await wa.sendTo(s.to, s.text).catch((e) => console.error('outbox send', (e as Error)?.message));
    }
  } catch (e) { console.error('outbox poll', (e as Error)?.message); }
  finally { polling = false; }
}, 8000);
