import pino from "pino";
import { config } from "./config";
import { db } from "./db";
import { getSession, getSessionMaybe, sendText } from "./sessions";
import { ADMIN_CLIENT_ID, notifyClient } from "./webhook";

const log = pino({ level: process.env.LOG_LEVEL || "info" });

type Due = { id: number; session_id: string; phone: string; text: string };

let busy = false;

/** Every few seconds, sends scheduled messages whose time has come. Saved in the database, so restarts don't lose them. */
export function startScheduler() {
  setInterval(() => void tick(), config.schedulerTickMs);
}

async function tick() {
  if (busy) return; // previous batch still sending
  busy = true;
  try {
    const due = db
      .query(
        "SELECT id, session_id, phone, text FROM messages " +
          "WHERE status = 'scheduled' AND scheduled_for <= ? ORDER BY scheduled_for LIMIT 20",
      )
      .all(Date.now()) as Due[];

    for (const m of due) {
      // Claim the row first, so a cancel that arrives now is refused and nothing is sent twice.
      const claimed = db.run("UPDATE messages SET status = 'sending' WHERE id = ? AND status = 'scheduled'", [m.id]);
      if (claimed.changes === 0) continue;

      const base = { session_id: m.session_id, message_id: m.id, phone: m.phone, text: m.text };
      // The owning client gets the result, so look its id up first (the session may be gone).
      const clientId = getSessionMaybe(m.session_id)?.clientId ?? ADMIN_CLIENT_ID;
      try {
        const waId = await sendText(getSession(m.session_id), m.phone, m.text);
        db.run("UPDATE messages SET status = 'sent', wa_message_id = ?, error = NULL WHERE id = ?", [waId, m.id]);
        await notifyClient(clientId, "message.sent", { ...base, wa_message_id: waId });
      } catch (err) {
        const message = (err as Error).message;
        log.warn({ message: m.id, err: message }, "scheduled message failed");
        db.run("UPDATE messages SET status = 'failed', error = ? WHERE id = ?", [message, m.id]);
        await notifyClient(clientId, "message.failed", { ...base, error: message });
      }
    }
  } finally {
    busy = false;
  }
}
