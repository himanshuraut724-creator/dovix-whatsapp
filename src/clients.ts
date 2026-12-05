import crypto from "node:crypto";
import { Elysia, t } from "elysia";
import { config } from "./config";
import { sql } from "./db";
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

async function issueKey(clientId: string) {
  const token = KEY_PREFIX + crypto.randomBytes(24).toString("hex");
  const prefix = token.slice(0, 12);
  await sql`
    INSERT INTO wa_client_keys (id, client_id, prefix, token_hash, created_at)
    VALUES (${crypto.randomUUID()}, ${clientId}, ${prefix}, ${sha256(token)}, ${Date.now()})`;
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
export async function authenticate(request: Request): Promise<ClientScope> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  const given = bearer ?? request.headers.get("x-service-token") ?? "";
  if (!given) throw new ApiError(401, "unauthorized");
  if (safeEqual(given, config.token)) return { id: ADMIN_CLIENT_ID, admin: true };

  const [row] = (await sql`
    SELECT k.id AS key_id, c.id AS client_id, c.status AS status, c.rate_limit AS rate_limit
    FROM wa_client_keys k JOIN wa_clients c ON c.id = k.client_id
    WHERE k.token_hash = ${sha256(given)} AND k.revoked_at IS NULL`) as
    { key_id: string; client_id: string; status: string; rate_limit: number }[];
  if (!row) throw new ApiError(401, "unauthorized");
  if (row.status !== "active") throw new ApiError(403, "this API client is disabled");
  enforceRateLimit(row.key_id, row.rate_limit);
  await sql`UPDATE wa_client_keys SET last_used_at = ${Date.now()} WHERE id = ${row.key_id}`;
  return { id: row.client_id, admin: false };
}

function requireAdmin(client: ClientScope) {
  if (!client.admin) throw new ApiError(403, "only the admin can do this");
}

/* ---------------- Admin routes ---------------- */

type ClientRow = {
  id: string;
  name: string;
  status: string;
  webhook_url: string;
  webhook_secret: string;
  rate_limit: number;
  created_at: number;
};

async function clientView(row: ClientRow) {
  const keys = (await sql`
    SELECT prefix, last_used_at FROM wa_client_keys
    WHERE client_id = ${row.id} AND revoked_at IS NULL ORDER BY created_at DESC`) as { prefix: string; last_used_at: number | null }[];
  const lastUsed = keys.reduce<number | null>((latest, k) => (k.last_used_at && (!latest || k.last_used_at > latest) ? k.last_used_at : latest), null);
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    webhook_url: row.webhook_url,
    webhook_secret_set: Boolean(row.webhook_secret),
    rate_limit_per_minute: row.rate_limit,
    created_at: new Date(row.created_at).toISOString(),
    active_keys: keys.length,
    key_prefix: keys[0]?.prefix ?? null,
    last_used_at: lastUsed ? new Date(lastUsed).toISOString() : null,
  };
}

async function getClient(id: string): Promise<ClientRow> {
  const [row] = (await sql`SELECT * FROM wa_clients WHERE id = ${id}`) as ClientRow[];
  if (!row) throw new ApiError(404, "client not found");
  return row;
}

const clientParams = t.Object({ id: t.String({ maxLength: 64 }) });

/** Mounted under /v1. Every route here is admin only: clients cannot manage clients. */
export const clientRoutes = new Elysia({ prefix: "/v1" })
  .derive(async ({ request }) => ({ client: await authenticate(request) }))

  /** Creates a client and its first key. The key is returned once. */
  .post(
    "/clients",
    async ({ client, body }) => {
      requireAdmin(client);
      const id = crypto.randomUUID();
      const name = body.name.trim();
      await sql`
        INSERT INTO wa_clients (id, name, webhook_url, webhook_secret, status, rate_limit, created_at)
        VALUES (${id}, ${name}, ${body.webhook_url ?? ""}, ${body.webhook_secret ?? ""}, 'active', ${body.rate_limit_per_minute ?? 60}, ${Date.now()})`;
      const key = await issueKey(id);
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

  .get("/clients", async ({ client }) => {
    requireAdmin(client);
    const rows = (await sql`SELECT * FROM wa_clients ORDER BY created_at`) as ClientRow[];
    return Promise.all(rows.map(clientView));
  })

  /** Change any field: name, webhook URL, webhook secret (omit to keep), rate limit, and status. */
  .patch(
    "/clients/:id",
    async ({ client, params, body }) => {
      requireAdmin(client);
      const current = await getClient(params.id);
      await sql`
        UPDATE wa_clients SET name = ${body.name?.trim() || current.name},
          webhook_url = ${body.webhook_url ?? current.webhook_url},
          webhook_secret = ${body.webhook_secret ?? current.webhook_secret},
          rate_limit = ${body.rate_limit_per_minute ?? current.rate_limit},
          status = ${body.status ?? current.status}
        WHERE id = ${params.id}`;
      return clientView(await getClient(params.id));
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
    async ({ client, params }) => {
      requireAdmin(client);
      await getClient(params.id);
      await sql`UPDATE wa_client_keys SET revoked_at = ${Date.now()} WHERE client_id = ${params.id} AND revoked_at IS NULL`;
      const key = await issueKey(params.id);
      return { token: key.token, key_prefix: key.prefix, note: "Save this key now. The old key no longer works." };
    },
    { params: clientParams },
  )

  /** Deletes the client and all its keys. Its sessions stay linked until the admin unlinks them. */
  .delete(
    "/clients/:id",
    async ({ client, params }) => {
      requireAdmin(client);
      await sql`DELETE FROM wa_client_keys WHERE client_id = ${params.id}`;
      await sql`DELETE FROM wa_clients WHERE id = ${params.id}`;
      return { ok: true };
    },
    { params: clientParams },
  );
