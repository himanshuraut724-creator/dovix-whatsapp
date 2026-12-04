import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config";

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(path.join(config.dataDir, "app.db"));
db.run("PRAGMA journal_mode = WAL");

db.run(`
  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    label      TEXT NOT NULL DEFAULT '',
    phone      TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`);

/**
 * direction: in | out
 * status:    received (incoming) | scheduled | sending | sent | failed | cancelled
 * phone:     the other party, digits only
 */
db.run(`
  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT NOT NULL,
    direction       TEXT NOT NULL,
    phone           TEXT NOT NULL,
    text            TEXT NOT NULL,
    status          TEXT NOT NULL,
    wa_message_id   TEXT,
    scheduled_for   INTEGER,
    error           TEXT,
    created_at      INTEGER NOT NULL,
    UNIQUE (session_id, wa_message_id)
  )
`);
db.run("CREATE INDEX IF NOT EXISTS idx_messages_due ON messages (status, scheduled_for)");
db.run("CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (session_id, phone, id)");

export type MessageRow = {
  id: number;
  session_id: string;
  direction: "in" | "out";
  phone: string;
  text: string;
  status: string;
  wa_message_id: string | null;
  scheduled_for: number | null;
  error: string | null;
  created_at: number;
};
