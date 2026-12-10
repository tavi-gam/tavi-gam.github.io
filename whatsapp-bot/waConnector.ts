// ============================================================================
// waConnector — whatsapp-web.js transport. SERVER-SIDE only.
// (Unofficial WhatsApp Web — ToS/ban risk acknowledged by the owner.)
// All DB wiring (dedup, family resolve, convo state) lives in server.ts via onMessage.
// ============================================================================
import { Client, LocalAuth } from "whatsapp-web.js";
import qrcode from "qrcode-terminal";

export interface InboundMessage {
  eventId: string;   // dedup key
  chatId: string;    // msg.from
  phone: string;     // digits only, for phone→family link
  text: string;
  timestamp: number;
}
// onMessage returns the reply text to send, or null to stay silent.
export interface WaDeps { onMessage: (m: InboundMessage) => Promise<string | null>; }

export function startWhatsApp(deps: WaDeps) {
  const client = new Client({ authStrategy: new LocalAuth(), puppeteer: { args: ["--no-sandbox"] } });
  client.on("qr", (qr) => qrcode.generate(qr, { small: true }));   // scan from YOUR phone
  client.on("ready", () => console.log("WhatsApp ready"));
  client.on("disconnected", () => client.initialize());            // auto-reconnect

  client.on("message", async (msg) => {
    if (msg.fromMe || msg.isStatus) return;
    if ((msg.from || "").endsWith("@g.us")) return;               // ignore group chats                        // ignore own/status
    const phone = (msg.from || "").replace(/@c\.us$/, "").replace(/\D/g, "");
    try {
      const reply = await deps.onMessage({
        eventId: msg.id?._serialized || `${msg.from}:${msg.timestamp}`,
        chatId: msg.from,
        phone,
        text: msg.body || "",
        timestamp: Date.now(),
      });
      if (reply) await client.sendMessage(msg.from, reply);        // send only if not suppressed
    } catch (e) { console.error("message handler", e); }
  });

  client.initialize();
  return client; // CRM "send as human": client.sendMessage(chatId, text)
}
