import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
} from "@whiskeysockets/baileys";
import { sql } from "./db";

/**
 * WhatsApp login data (Baileys creds and keys) kept in Postgres, one row per item and session.
 * It uses the same JSON format as Baileys' own multi-file store, so nothing is written to disk.
 */
export async function loadAuthState(sessionId: string) {
  const rows = (await sql`SELECT key, value FROM wa_auth WHERE session_id = ${sessionId}`) as { key: string; value: string }[];
  const cache = new Map<string, unknown>();
  for (const row of rows) cache.set(row.key, JSON.parse(row.value, BufferJSON.reviver));

  const stored = cache.get("creds") as AuthenticationCreds | undefined;
  const creds = stored ?? initAuthCreds();

  const write = async (key: string, value: unknown) => {
    cache.set(key, value);
    await sql`
      INSERT INTO wa_auth (session_id, key, value) VALUES (${sessionId}, ${key}, ${JSON.stringify(value, BufferJSON.replacer)})
      ON CONFLICT (session_id, key) DO UPDATE SET value = EXCLUDED.value`;
  };

  const remove = async (key: string) => {
    cache.delete(key);
    await sql`DELETE FROM wa_auth WHERE session_id = ${sessionId} AND key = ${key}`;
  };

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async (type, ids) => {
        const out: Record<string, unknown> = {};
        for (const id of ids) {
          let value = cache.get(`${type}:${id}`) as unknown;
          if (type === "app-state-sync-key" && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
          }
          if (value !== undefined) out[id] = value;
        }
        return out as Awaited<ReturnType<AuthenticationState["keys"]["get"]>>;
      },
      set: async (data: SignalDataSet) => {
        const jobs: Promise<void>[] = [];
        for (const category of Object.keys(data)) {
          const items = data[category as keyof SignalDataSet] ?? {};
          for (const id of Object.keys(items)) {
            const value = (items as Record<string, unknown>)[id];
            const key = `${category}:${id}`;
            jobs.push(value ? write(key, value) : remove(key));
          }
        }
        await Promise.all(jobs);
      },
    },
  };

  return {
    state,
    /** True when this session already has a saved login (so it can reconnect without a new QR). */
    hasLogin: Boolean(stored?.registered),
    saveCreds: () => write("creds", creds),
    deleteAll: async () => {
      cache.clear();
      await sql`DELETE FROM wa_auth WHERE session_id = ${sessionId}`;
    },
  };
}
