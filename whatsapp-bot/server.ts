// Tavi Gam — WhatsApp Web relay.
// Runs on your computer, linked to YOUR WhatsApp number as a "linked device" (QR).
// Every incoming message is forwarded to the Supabase `whatsapp` edge function (the menu bot);
// its text replies are sent back. All menu logic, dedup, linking and CRM live in the edge function.
import 'dotenv/config';
import { startWhatsApp } from './waConnector.js';

const SB_URL = process.env.SB_URL || 'https://iqspnyespxskqrznpvcz.supabase.co';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
if (!ADMIN_PASS) { console.error('missing ADMIN_PASS in .env'); process.exit(1); }

startWhatsApp({
  onMessage: async ({ eventId, phone, name, text }) => {
    const r = await fetch(`${SB_URL}/functions/v1/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-relay-key': ADMIN_PASS },
      body: JSON.stringify({ id: eventId, from: phone, name, text }),
    });
    if (r.status === 403) { console.error('ADMIN_PASS שגוי ב-.env'); return []; }
    if (!r.ok) { console.error('bot error', r.status); return []; }
    const j = await r.json();
    return Array.isArray(j.replies) ? j.replies : [];
  },
});
