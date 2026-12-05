import crypto from "node:crypto";
import { Elysia, t } from "elysia";
import { config } from "./config";
import { db } from "./db";
import { ApiError } from "./errors";
import type { ClientScope } from "./sessions";
import { ADMIN_CLIENT_ID } from "./webhook";

/**
 * API clients (companies). Each client has one or more keys. A key is shown once and only its hash
 * is stored. Rotating makes a new key and revokes the old ones. Disabling stops every key of a client.
 * The admin (WA_SERVICE_TOKEN, used by the CRM) is not a client and is not rate limited.
 */

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const KEY_PREFIX = "dwa_";

function issueKey(clientId: string) {
  const token = KEY_PREFIX + crypto.randomBytes(24).toString("hex");
  const prefix = token.slice(0, 12);
  db.run("INSERT INTO client_keys (id, client_id, prefix, token_hash, created_at) VALUES (?, ?, ?, ?, ?)", [
    crypto.randomUUID(),
    clientId,
    prefix,
    sha256(token),
    Date.now(),
  ]);
  return { token, prefix };
}

/* ---------------- Rate limit: fixed one-minute window per key ---------------- */

const windows = new Map<string, { start: number; count: number }>();

export function enforceRateLimit(keyId: string, perMinute: number) {
  const now = Date.now();
  let w = windows.get(keyId);
  if (!w || now - w.start >= 60_000) {
    w = { start: now, count: 0 };
    windows.set(keyId, w);
  }
  w.count += 1;
  if (w.count > perMinute) {
    const retryIn = Math.ceil((w.start + 60_000 - now) / 1000);
    throw new ApiError(429, `rate limit reached: ${perMinute} requests per minute. Try again in ${retryIn}s.`);
  }
}

/* ---------------- Who is calling ---------------- */

/** The admin token or a client's active key. Anything else is refused. */
export function authenticate(request: Request): ClientScope {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  const given = bearer ?? request.headers.get("x-service-token") ?? "";
  if (!given) throw new ApiError(401, "unauthorized");
  if (safeEqual(given, config.token)) return { id: ADMIN_CLIENT_ID, admin: true };

  const row = db
    .query(
      "SELECT k.id AS key_id, c.id AS client_id, c.status AS status, c.rate_limit AS rate_limit " +
        "FROM client_keys k JOIN clients c ON c.id = k.client_id " +
        "WHERE k.token_hash = ? AND k.revoked_at IS NULL",
    )
    .get(sha256(given)) as { key_id: string; client_id: string; status: string; rate_limit: number } | null;
  if (!row) throw new ApiError(401, "unauthorized");
  if (row.status !== "active") throw new ApiError(403, "this API client is disabled");
  enforceRateLimit(row.key_id, row.rate_limit);
  db.run("UPDATE client_keys SET last_used_at = ? WHERE id = ?", [Date.now(), row.key_id]);
  return { id: row.client_id, admin: false };
}

function requireAdmin(client: ClientScope) {
  if (!client.admin) throw new ApiError(403, "only the admin can do this");
}

/* ---------------- Admin routes ---------------- */

type ClientRow = { id: string; name: string; status: string; webhook_url: string; rate_limit: number; created_at: number };

function clientView(row: ClientRow) {
  const keys = db
    .query("SELECT prefix, last_used_at FROM client_keys WHERE client_id = ? AND revoked_at IS NULL ORDER BY created_at DESC")
    .all(row.id) as { prefix: string; last_used_at: number | null }[];
  const lastUsed = keys.reduce<number | null>((latest, k) => (k.last_used_at && (!latest || k.last_used_at > latest) ? k.last_used_at : latest), null);
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    webhook_url: row.webhook_url,
    rate_limit_per_minute: row.rate_limit,
    created_at: new Date(row.created_at).toISOString(),
    active_keys: keys.length,
    key_prefix: keys[0]?.prefix ?? null,
    last_used_at: lastUsed ? new Date(lastUsed).toISOString() : null,
  };
}

function getClient(id: string): ClientRow {
  const row = db.query("SELECT * FROM clients WHERE id = ?").get(id) as ClientRow | null;
  if (!row) throw new ApiError(404, "client not found");
  return row;
}

const clientParams = t.Object({ id: t.String({ maxLength: 64 }) });

/** Mounted under /v1. Every route here is admin only: clients cannot manage clients. */
export const clientRoutes = new Elysia({ prefix: "/v1" })
  .derive(({ request }) => ({ client: authenticate(request) }))

  /** Creates a client and its first key. The key is returned once. */
  .post(
    "/clients",
    ({ client, body }) => {
      requireAdmin(client);
      const id = crypto.randomUUID();
      const name = body.name.trim();
      // The legacy token_hash column is unused now; keys live in client_keys.
      db.run(
        "INSERT INTO clients (id, name, token_hash, webhook_url, webhook_secret, status, rate_limit, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
        [id, name, crypto.randomUUID(), body.webhook_url ?? "", body.webhook_secret ?? "", body.rate_limit_per_minute ?? 60, Date.now()],
      );
      const key = issueKey(id);
      return { id, name, token: key.token, key_prefix: key.prefix, note: "Save this key now. It cannot be shown again." };
    },
    {
      body: t.Object({
        name: t.String({ minLength: 2, maxLength: 100 }),
        webhook_url: t.Optional(t.String({ maxLength: 300 })),
        webhook_secret: t.Optional(t.String({ maxLength: 200 })),
        rate_limit_per_minute: t.Optional(t.Number({ minimum: 1, maximum: 10000 })),
      }),
    },
  )

  .get("/clients", ({ client }) => {
    requireAdmin(client);
    const rows = db.query("SELECT * FROM clients ORDER BY created_at").all() as ClientRow[];
    return rows.map(clientView);
  })

  /** Change name, webhook, rate limit, or switch a client on or off with status. */
  .patch(
    "/clients/:id",
    ({ client, params, body }) => {
      requireAdmin(client);
      const current = getClient(params.id);
      const secret = (db.query("SELECT webhook_secret FROM clients WHERE id = ?").get(params.id) as { webhook_secret: string }).webhook_secret;
      db.run("UPDATE clients SET name = ?, webhook_url = ?, webhook_secret = ?, rate_limit = ?, status = ? WHERE id = ?", [
        body.name?.trim() || current.name,
        body.webhook_url ?? current.webhook_url,
        body.webhook_secret ?? secret,
        body.rate_limit_per_minute ?? current.rate_limit,
        body.status ?? current.status,
        params.id,
      ]);
      return clientView(getClient(params.id));
    },
    {
      params: clientParams,
      body: t.Object({
        name: t.Optional(t.String({ minLength: 2, maxLength: 100 })),
        webhook_url: t.Optional(t.String({ maxLength: 300 })),
        webhook_secret: t.Optional(t.String({ maxLength: 200 })),
        rate_limit_per_minute: t.Optional(t.Number({ minimum: 1, maximum: 10000 })),
        status: t.Optional(t.Union([t.Literal("active"), t.Literal("disabled")])),
      }),
    },
  )

  /** Makes a new key and revokes every older key of the client. Returns the new key once. */
  .post(
    "/clients/:id/rotate",
    ({ client, params }) => {
      requireAdmin(client);
      getClient(params.id);
      db.run("UPDATE client_keys SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL", [Date.now(), params.id]);
      const key = issueKey(params.id);
      return { token: key.token, key_prefix: key.prefix, note: "Save this key now. The old key no longer works." };
    },
    { params: clientParams },
  )

  /** Deletes the client and all its keys. Its sessions stay linked until the admin unlinks them. */
  .delete(
    "/clients/:id",
    ({ client, params }) => {
      requireAdmin(client);
      db.run("DELETE FROM client_keys WHERE client_id = ?", [params.id]);
      db.run("DELETE FROM clients WHERE id = ?", [params.id]);
      return { ok: true };
    },
    { params: clientParams },
  );
