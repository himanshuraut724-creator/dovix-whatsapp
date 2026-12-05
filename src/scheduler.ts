import pino from "pino";
import { config } from "./config";
import { sql } from "./db";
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
    const due = (await sql`
      SELECT id, session_id, phone, text FROM wa_messages
      WHERE status = 'scheduled' AND scheduled_for <= ${Date.now()} ORDER BY scheduled_for LIMIT 20`) as Due[];

    for (const m of due) {
      // Claim the row first, so a cancel that arrives now is refused and nothing is sent twice.
      const claimed = await sql`UPDATE wa_messages SET status = 'sending' WHERE id = ${m.id} AND status = 'scheduled' RETURNING id`;
      if (claimed.length === 0) continue;

      const base = { session_id: m.session_id, message_id: m.id, phone: m.phone, text: m.text };
      // The owning client gets the result, so look its id up first (the session may be gone).
      const clientId = getSessionMaybe(m.session_id)?.clientId ?? ADMIN_CLIENT_ID;
      try {
        const waId = await sendText(getSession(m.session_id), m.phone, m.text);
        await sql`UPDATE wa_messages SET status = 'sent', wa_message_id = ${waId}, error = NULL WHERE id = ${m.id}`;
        await notifyClient(clientId, "message.sent", { ...base, wa_message_id: waId });
      } catch (err) {
        const message = (err as Error).message;
        log.warn({ message: m.id, err: message }, "scheduled message failed");
        await sql`UPDATE wa_messages SET status = 'failed', error = ${message} WHERE id = ${m.id}`;
        await notifyClient(clientId, "message.failed", { ...base, error: message });
      }
    }
  } catch (err) {
    log.error({ err: (err as Error).message }, "scheduler tick failed");
  } finally {
    busy = false;
  }
}
