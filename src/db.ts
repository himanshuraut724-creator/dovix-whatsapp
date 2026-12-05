import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config";

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(path.join(config.dataDir, "app.db"));
db.run("PRAGMA journal_mode = WAL");

/**
 * API clients (companies). Each client gets its own key (only its hash is stored) and sees only
 * its own sessions. The env token WA_SERVICE_TOKEN is the admin: it sees everything.
 */
db.run(`
  CREATE TABLE IF NOT EXISTS clients (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    token_hash     TEXT NOT NULL UNIQUE,
    webhook_url    TEXT NOT NULL DEFAULT '',
    webhook_secret TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL
  )
`);

/** Keys are separate rows, so a client can have several over time (rotate) and each can be revoked. */
db.run(`
  CREATE TABLE IF NOT EXISTS client_keys (
    id           TEXT PRIMARY KEY,
    client_id    TEXT NOT NULL,
    prefix       TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    revoked_at   INTEGER,
    last_used_at INTEGER
  )
`);
const clientColumns = db.query("PRAGMA table_info(clients)").all() as { name: string }[];
if (!clientColumns.some((c) => c.name === "status")) {
  db.run("ALTER TABLE clients ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
}
if (!clientColumns.some((c) => c.name === "rate_limit")) {
  db.run("ALTER TABLE clients ADD COLUMN rate_limit INTEGER NOT NULL DEFAULT 60");
}
// Clients created before key history existed keep their key: copy it over once.
db.run(
  "INSERT INTO client_keys (id, client_id, prefix, token_hash, created_at) " +
    "SELECT 'legacy-' || id, id, 'legacy', token_hash, created_at FROM clients " +
    "WHERE NOT EXISTS (SELECT 1 FROM client_keys k WHERE k.client_id = clients.id)",
);

db.run(`
  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    client_id  TEXT NOT NULL DEFAULT 'admin',
    label      TEXT NOT NULL DEFAULT '',
    phone      TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`);
// Databases created before clients existed get the column added once.
const sessionColumns = db.query("PRAGMA table_info(sessions)").all() as { name: string }[];
if (!sessionColumns.some((c) => c.name === "client_id")) {
  db.run("ALTER TABLE sessions ADD COLUMN client_id TEXT NOT NULL DEFAULT 'admin'");
}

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
