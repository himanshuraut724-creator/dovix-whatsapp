import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  type WAMessage,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { loadAuthState } from "./auth-store";
import { config } from "./config";
import { sql } from "./db";
import { ApiError } from "./errors";
import { notifyClient } from "./webhook";

const log = pino({ level: process.env.LOG_LEVEL || "info" });
const baileysLog = pino({ level: "silent" });

export type SessionStatus = "connecting" | "qr" | "connected" | "closed" | "logged_out";

/** Who is calling the API: a client (company) or the admin (sees every session). */
export type ClientScope = { id: string; admin: boolean };

export type Session = {
  id: string;
  /** The client that owns this session. Its events go to that client's webhook. */
  clientId: string;
  sock?: ReturnType<typeof makeWASocket>;
  status: SessionStatus;
  qr: string | null;
  phone: string;
  name: string;
  retries: number;
  stopped: boolean;
  lastSendAt: number;
  /** Sends from one phone run one after another, with a random gap. */
  queue: Promise<unknown>;
};

const sessions = new Map<string, Session>();
let waVersion: Awaited<ReturnType<typeof fetchLatestBaileysVersion>>["version"] | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Writes a session's status. Failures are logged, never thrown into the WhatsApp event loop. */
function setDbStatus(id: string, status: SessionStatus | "unlinked") {
  sql`UPDATE wa_sessions SET status = ${status} WHERE id = ${id}`.catch((err) =>
    log.error({ session: id, err: (err as Error).message }, "could not save session status"),
  );
}

function newSession(id: string, clientId: string): Session {
  return {
    id,
    clientId,
    status: "connecting",
    qr: null,
    phone: "",
    name: "",
    retries: 0,
    stopped: false,
    lastSendAt: 0,
    queue: Promise.resolve(),
  };
}

/** Accepts "+91 98765 43210", "91-9876543210", etc. and returns digits only. */
export function normalizePhone(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    throw new ApiError(400, "invalid phone number, include country code, e.g. 919876543210");
  }
  return digits;
}

export function publicSession(s: Session) {
  return {
    id: s.id,
    status: s.status,
    phone: s.phone,
    name: s.name,
    qr: s.status === "qr" ? s.qr : null,
  };
}

/** QR as a PNG data URL, ready for an <img src>. Null when there is no QR to scan. */
export async function qrImage(s: Session): Promise<string | null> {
  return s.status === "qr" && s.qr ? QRCode.toDataURL(s.qr) : null;
}

export function getSessionMaybe(id: string): Session | undefined {
  return sessions.get(id);
}

/** A session by id. A client only finds its own sessions: other ids look exactly like missing ones. */
export function getSession(id: string, client?: ClientScope): Session {
  const s = sessions.get(id);
  if (!s || (client && !client.admin && s.clientId !== client.id)) {
    throw new ApiError(404, "session not found: this phone is not linked to the WhatsApp service any more");
  }
  return s;
}

export function listSessions(client?: ClientScope) {
  return [...sessions.values()].filter((s) => !client || client.admin || s.clientId === client.id).map(publicSession);
}

/** Starts linking a new phone, or reconnects an existing session. Returns right away; poll for the QR/status. */
export async function startSession(id: string, clientId: string, label = ""): Promise<Session> {
  const existing = sessions.get(id);
  if (existing && (existing.status === "connecting" || existing.status === "qr" || existing.status === "connected")) {
    return existing;
  }
  const s = existing ?? newSession(id, clientId);
  s.stopped = false;
  s.retries = 0;
  s.status = "connecting";
  sessions.set(id, s);
  await sql`
    INSERT INTO wa_sessions (id, client_id, label, status, created_at) VALUES (${id}, ${clientId}, ${label}, 'connecting', ${Date.now()})
    ON CONFLICT (id) DO UPDATE SET status = 'connecting'`;
  await open(s);
  return s;
}

async function open(s: Session) {
  const auth = await loadAuthState(s.id);
  if (!waVersion) {
    try {
      waVersion = (await fetchLatestBaileysVersion()).version;
    } catch {
      // Offline or WhatsApp's version page is down: the library's bundled version is used instead.
    }
  }

  const sock = makeWASocket({
    ...(waVersion ? { version: waVersion } : {}),
    auth: auth.state,
    logger: baileysLog,
    browser: Browsers.appropriate("Dovix WA"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  s.sock = sock;

  sock.ev.on("creds.update", () => {
    void auth.saveCreds().catch((err) => log.error({ session: s.id, err: (err as Error).message }, "could not save login"));
  });

  sock.ev.on("connection.update", (update) => {
    if (s.sock !== sock || s.stopped) return; // a newer socket replaced this one
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      s.qr = qr;
      s.status = "qr";
    }

    if (connection === "open") {
      s.status = "connected";
      s.qr = null;
      s.retries = 0;
      const userId = sock.user?.id;
      s.phone = userId ? jidNormalizedUser(userId).split("@")[0] : "";
      s.name = sock.user?.name ?? "";
      sql`UPDATE wa_sessions SET status = 'connected', phone = ${s.phone} WHERE id = ${s.id}`.catch((err) =>
        log.error({ session: s.id, err: (err as Error).message }, "could not save connected phone"),
      );
      log.info({ session: s.id }, "WhatsApp session connected");
    }

    if (connection === "close") {
      const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      s.qr = null;

      if (code === DisconnectReason.loggedOut) {
        log.warn({ session: s.id }, "phone unlinked this device - credentials removed");
        s.status = "logged_out";
        setDbStatus(s.id, "logged_out");
        void auth.deleteAll();
        void notifyClient(s.clientId, "session.logged_out", { session_id: s.id });
        return;
      }

      if (!auth.state.creds.registered && code !== DisconnectReason.restartRequired) {
        // The QR was not scanned in time. Wait for the caller to ask again (POST /sessions/:id/relink).
        s.status = "closed";
        setDbStatus(s.id, "closed");
        log.info({ session: s.id, code }, "QR not scanned in time");
        return;
      }

      s.status = "connecting";
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30_000, 1000 * 2 ** s.retries++);
      log.info({ session: s.id, code, delay }, "connection closed - reconnecting");
      setTimeout(() => {
        if (s.stopped || s.sock !== sock) return;
        open(s).catch((err) => {
          log.error({ session: s.id, err: (err as Error).message }, "reconnect failed");
          s.status = "closed";
          setDbStatus(s.id, "closed");
        });
      }, delay);
    }
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return; // skip history sync
    for (const m of messages) {
      void onIncoming(s, m).catch((err) => log.error({ session: s.id, err: (err as Error).message }, "saving message failed"));
    }
  });
}

/** Saves a message a person sent to the linked phone and tells the CRM. */
async function onIncoming(s: Session, m: WAMessage) {
  const jid = m.key.remoteJid;
  if (!jid || m.key.fromMe) return; // our own sends are stored by the send route / scheduler
  if (jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) return; // groups & broadcasts not handled

  const text = m.message?.conversation || m.message?.extendedTextMessage?.text;
  if (!text) return; // media-only messages are not stored yet

  // Newer accounts can arrive as a @lid id (not the phone number); Baileys gives the real number in remoteJidAlt.
  const realJid = jid.endsWith("@lid") && m.key.remoteJidAlt ? m.key.remoteJidAlt : jid;
  const phone = realJid.split("@")[0];
  const waId = m.key.id ?? null;
  const [row] = (await sql`
    INSERT INTO wa_messages (session_id, direction, phone, text, status, wa_message_id, created_at)
    VALUES (${s.id}, 'in', ${phone}, ${text}, 'received', ${waId}, ${Date.now()})
    ON CONFLICT DO NOTHING RETURNING id`) as { id: number }[];
  if (!row) return; // duplicate of a message we already have

  await notifyClient(s.clientId, "message.received", {
    session_id: s.id,
    message_id: row.id,
    phone,
    name: m.pushName ?? "",
    text,
    wa_message_id: waId,
  });
}

/** Sends a text now. Waits its turn in the per-phone queue and keeps a random gap between sends. Returns the WhatsApp message id. */
export function sendText(s: Session, to: string, text: string): Promise<string | null> {
  const run = s.queue.then(async () => {
    if (s.status !== "connected" || !s.sock) {
      throw new ApiError(409, `session is ${s.status}, it must be connected to send`);
    }
    const digits = normalizePhone(to);
    const found = (await s.sock.onWhatsApp(digits))?.[0];
    if (!found?.exists) throw new ApiError(422, "this number is not on WhatsApp");

    const [min, max] = config.sendGapMs;
    const wanted = min + Math.random() * (max - min);
    const wait = wanted - (Date.now() - s.lastSendAt);
    if (wait > 0) await sleep(wait);

    const sent = await s.sock.sendMessage(found.jid, { text });
    s.lastSendAt = Date.now();
    return sent?.key.id ?? null;
  });
  s.queue = run.catch(() => undefined);
  return run;
}

/** Unlinks the phone from this service and deletes its saved login. */
export async function unlinkSession(id: string, client?: ClientScope) {
  const s = getSession(id, client);
  s.stopped = true;
  try {
    await s.sock?.logout();
  } catch (err) {
    log.warn({ session: id, err: (err as Error).message }, "logout failed - removing local data anyway");
  }
  s.sock?.end(undefined);
  sessions.delete(id);
  await (await loadAuthState(id)).deleteAll();
  await sql`UPDATE wa_sessions SET status = 'unlinked' WHERE id = ${id}`;
}

/** On startup, reconnect every session that was linked before the service restarted. */
export async function restoreSessions() {
  const rows = (await sql`
    SELECT id, client_id FROM wa_sessions WHERE status IN ('connected', 'connecting', 'qr')`) as { id: string; client_id: string }[];
  for (const { id, client_id } of rows) {
    if (!(await loadAuthState(id)).hasLogin) {
      setDbStatus(id, "closed");
      continue;
    }
    const s = newSession(id, client_id);
    sessions.set(id, s);
    try {
      await open(s);
      log.info({ session: id }, "restored session");
    } catch (err) {
      s.status = "closed";
      setDbStatus(id, "closed");
      log.error({ session: id, err: (err as Error).message }, "could not restore session");
    }
  }
}
