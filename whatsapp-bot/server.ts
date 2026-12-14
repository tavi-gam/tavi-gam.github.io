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

startWhatsApp({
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
