// ============================================================================
// waConnector — whatsapp-web.js transport. SERVER-SIDE only.
// (Unofficial WhatsApp Web — ToS/ban risk acknowledged by the owner.)
// All DB wiring (dedup, family resolve, convo state) lives in server.ts via onMessage.
// ============================================================================
import wweb from "whatsapp-web.js";
const { Client, LocalAuth } = wweb;
import qrcode from "qrcode-terminal";
import { existsSync } from "node:fs";

// Use the Chrome already installed on this computer (or CHROME_PATH from .env).
function findChrome(): string | undefined {
  const c = [process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome"];
  return c.find(p => !!p && existsSync(p));
}

export interface InboundMessage {
  eventId: string;   // dedup key
  chatId: string;    // msg.from
  phone: string;     // digits only, for phone→family link
  name: string;      // WhatsApp profile name
  text: string;
  timestamp: number;
}
// onMessage returns the replies to send (empty = stay silent).
// onAdminEnd: the admin typed #סיום / #end in a customer chat on the phone; returns texts to send as {to, text}.
export interface OutSend { to: string; text: string; }
export interface WaDeps {
  onMessage: (m: InboundMessage) => Promise<string[]>;
  onAdminEnd?: (phone: string) => Promise<OutSend[]>;
}

export function startWhatsApp(deps: WaDeps) {
  const client = new Client({ authStrategy: new LocalAuth(), puppeteer: { executablePath: findChrome(), args: ["--no-sandbox"] } });
  const startedAt = Math.floor(Date.now() / 1000);
  const chatIds = new Map<string, string>();                       // phone digits -> real chat id (@c.us / @lid)
  const queues = new Map<string, Promise<void>>();                 // one message at a time per chat
  let retry = 0;
  const init = () => client.initialize().then(() => { retry = 0; }).catch((e) => {
    console.error("WhatsApp init failed", e?.message || e);
    retry++; setTimeout(init, Math.min(60000, 5000 * retry));
  });
  client.on("qr", (qr) => qrcode.generate(qr, { small: true }));   // scan from YOUR phone
  client.on("ready", () => console.log("WhatsApp ready"));
  client.on("disconnected", async (r) => {                          // auto-reconnect
    console.warn("disconnected:", r);
    await client.destroy().catch(() => {});
    setTimeout(init, 5000);
  });

  client.on("message", (msg) => {
    if (msg.fromMe || msg.isStatus) return;
    const from = msg.from || "";
    if (/@(g\.us|broadcast|newsletter)$/.test(from)) return;       // groups / status / channels
    if (msg.type !== "chat") return;                                // text only
    if ((msg.timestamp || 0) < startedAt - 120) return;             // skip old backlog after reconnect
    const prev = queues.get(from) || Promise.resolve();
    const job = prev.then(() => handle(msg)).catch(() => {});
    queues.set(from, job);
    job.then(() => { if (queues.get(from) === job) queues.delete(from); });
  });

  // Send to a phone (digits) or a full chat id. Uses the learned chat id, else <digits>@c.us.
  async function sendTo(phoneOrChatId: string, text: string) {
    const t = String(phoneOrChatId || "");
    const id = t.includes("@") ? t : (chatIds.get(t.replace(/\D/g, "")) || `${t.replace(/\D/g, "")}@c.us`);
    await client.sendMessage(id, text);
  }

  // Admin ends a handoff from the phone by writing #סיום / #end in the customer's chat.
  client.on("message_create", async (msg: any) => {
    try {
      if (!msg.fromMe || !deps.onAdminEnd) return;
      const body = String(msg.body || "").trim();
      if (body !== "#סיום" && body !== "#end") return;
      const to = String(msg.to || "");
      if (/@(g\.us|broadcast|newsletter)$/.test(to)) return;
      await msg.delete(true).catch(() => {});
      let phone = "";
      for (const [p, id] of chatIds) if (id === to) { phone = p; break; }
      if (!phone) {
        const chat = await msg.getChat().catch(() => null as any);
        const contact = chat ? await chat.getContact().catch(() => null as any) : null;
        phone = String(contact?.number || "").replace(/\D/g, "");
      }
      if (!phone) phone = to.replace(/@.*$/, "").replace(/\D/g, "");
      if (!phone) return;
      chatIds.set(phone, to);
      for (const s of await deps.onAdminEnd(phone)) await sendTo(s.to || phone, s.text).catch((e) => console.error("send", e?.message || e));
    } catch (e) { console.error("admin end", e); }
  });

  async function handle(msg: any) {
    try {
      const contact = await msg.getContact().catch(() => null as any);
      const phone = String(contact?.number || (msg.from || "").replace(/@.*$/, "")).replace(/\D/g, "");
      if (phone) chatIds.set(phone, msg.from);
      const replies = await deps.onMessage({
        eventId: msg.id?._serialized || `${msg.from}:${msg.timestamp}`,
        chatId: msg.from,
        phone,
        name: String(contact?.pushname || msg._data?.notifyName || ""),
        text: msg.body || "",
        timestamp: Date.now(),
      });
      for (const r of replies) await client.sendMessage(msg.from, r);
    } catch (e) { console.error("message handler", e); }
  }

  init();
  return { client, sendTo };
}
