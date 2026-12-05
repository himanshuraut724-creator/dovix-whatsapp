import crypto from "node:crypto";
import { Elysia, t } from "elysia";
import { authenticate, clientRoutes } from "./clients";
import { config } from "./config";
import { migrate, sql, type MessageRow } from "./db";
import { ApiError } from "./errors";
import { startScheduler } from "./scheduler";
import {
  getSession,
  listSessions,
  normalizePhone,
  publicSession,
  qrImage,
  restoreSessions,
  sendText,
  startSession,
  unlinkSession,
} from "./sessions";

const MAX_TEXT = 4096;

const sessionParams = t.Object({ id: t.String({ maxLength: 64 }) });
const messageParams = t.Object({ msgId: t.String({ maxLength: 20, pattern: "^[0-9]+$" }) });

const api = new Elysia({ prefix: "/v1" })
  // Every session route knows who is calling. A client sees only its own sessions.
  .derive(async ({ request }) => ({ client: await authenticate(request) }))

  // ---- Scan / link -------------------------------------------------------

  /** Start linking a new phone. Then poll GET /v1/sessions/:id for the QR. */
  .post(
    "/sessions",
    async ({ client, body }) => {
      const s = await startSession(crypto.randomUUID(), client.id, body?.label ?? "");
      return publicSession(s);
    },
    { body: t.Optional(t.Object({ label: t.Optional(t.String({ maxLength: 100 })) })) },
  )

  .get("/sessions", ({ client }) => listSessions(client))

  /** Status plus the QR (text and PNG data URL) while waiting for a scan. */
  .get(
    "/sessions/:id",
    async ({ client, params }) => {
      const s = getSession(params.id, client);
      return { ...publicSession(s), qr_image: await qrImage(s) };
    },
    { params: sessionParams },
  )

  /** Try linking again after the QR expired (status "closed"). */
  .post(
    "/sessions/:id/relink",
    async ({ client, params }) => {
      getSession(params.id, client);
      return publicSession(await startSession(params.id, client.id));
    },
    { params: sessionParams },
  )

  /** Unlink the phone and delete its saved login. */
  .delete(
    "/sessions/:id",
    async ({ client, params }) => {
      await unlinkSession(params.id, client);
      return { ok: true };
    },
    { params: sessionParams },
  )

  // ---- Send now ----------------------------------------------------------

  .post(
    "/sessions/:id/messages",
    async ({ client, params, body }) => {
      const s = getSession(params.id, client);
      const phone = normalizePhone(body.to);
      const waId = await sendText(s, phone, body.text);
      const [row] = (await sql`
        INSERT INTO wa_messages (session_id, direction, phone, text, status, wa_message_id, created_at)
        VALUES (${s.id}, 'out', ${phone}, ${body.text}, 'sent', ${waId}, ${Date.now()}) RETURNING id`) as { id: number }[];
      return { id: row.id, status: "sent", phone, wa_message_id: waId };
    },
    {
      params: sessionParams,
      body: t.Object({
        to: t.String({ minLength: 8, maxLength: 30 }),
        text: t.String({ minLength: 1, maxLength: MAX_TEXT }),
      }),
    },
  )

  // ---- Schedule ----------------------------------------------------------

  .post(
    "/sessions/:id/scheduled-messages",
    async ({ client, params, body }) => {
      getSession(params.id, client);
      const phone = normalizePhone(body.to);
      const when = Date.parse(body.send_at);
      if (Number.isNaN(when)) throw new ApiError(400, "send_at must be an ISO date, e.g. 2026-12-10T10:30:00+05:30");
      if (when < Date.now() - 60_000) throw new ApiError(400, "send_at must be in the future");

      const [row] = (await sql`
        INSERT INTO wa_messages (session_id, direction, phone, text, status, scheduled_for, created_at)
        VALUES (${params.id}, 'out', ${phone}, ${body.text}, 'scheduled', ${when}, ${Date.now()}) RETURNING id`) as { id: number }[];
      return { id: row.id, status: "scheduled", phone, send_at: new Date(when).toISOString() };
    },
    {
      params: sessionParams,
      body: t.Object({
        to: t.String({ minLength: 8, maxLength: 30 }),
        text: t.String({ minLength: 1, maxLength: MAX_TEXT }),
        send_at: t.String({ maxLength: 40 }),
      }),
    },
  )

  .get(
    "/sessions/:id/scheduled-messages",
    async ({ client, params }) => {
      getSession(params.id, client);
      return sql`SELECT * FROM wa_messages WHERE session_id = ${params.id} AND status = 'scheduled' ORDER BY scheduled_for`;
    },
    { params: sessionParams },
  )

  /** Cancel a scheduled message. Only works before it is sent, and only for the owning client. */
  .delete(
    "/scheduled-messages/:msgId",
    async ({ client, params }) => {
      const id = Number(params.msgId);
      const [message] = (await sql`SELECT session_id FROM wa_messages WHERE id = ${id}`) as { session_id: string }[];
      if (!message) throw new ApiError(409, "message is not scheduled (already sent, cancelled or not found)");
      getSession(message.session_id, client); // another client's message looks missing
      const cancelled = await sql`UPDATE wa_messages SET status = 'cancelled' WHERE id = ${id} AND status = 'scheduled' RETURNING id`;
      if (cancelled.length === 0) throw new ApiError(409, "message is not scheduled (already sent, cancelled or not found)");
      return { ok: true };
    },
    { params: messageParams },
  )

  // ---- Read messages -----------------------------------------------------

  /** Messages for a session, newest first. Filter by ?phone=, page with ?before=<id>. */
  .get(
    "/sessions/:id/messages",
    async ({ client, params, query }) => {
      getSession(params.id, client);
      const phone = query.phone ? normalizePhone(query.phone) : null;
      const before = query.before ? Number(query.before) : null;
      const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
      const rows = (await sql`
        SELECT * FROM wa_messages
        WHERE session_id = ${params.id} AND status NOT IN ('scheduled', 'cancelled')
          AND (${phone}::text IS NULL OR phone = ${phone})
          AND (${before}::integer IS NULL OR id < ${before})
        ORDER BY id DESC LIMIT ${limit}`) as MessageRow[];
      return rows;
    },
    {
      params: sessionParams,
      query: t.Object({
        phone: t.Optional(t.String({ maxLength: 30 })),
        before: t.Optional(t.String({ maxLength: 20 })),
        limit: t.Optional(t.String({ maxLength: 4 })),
      }),
    },
  );

/** The company key screen: open /admin in a browser and sign in with the admin token. */
const adminHtml = await Bun.file(new URL("./admin.html", import.meta.url)).text();

const app = new Elysia()
  .get("/health", () => ({ ok: true, sessions: listSessions().length }))
  .get("/admin", () => new Response(adminHtml, { headers: { "content-type": "text/html; charset=utf-8" } }))
  .onError(({ error, set }) => {
    if (error instanceof ApiError) {
      set.status = error.status;
      return { error: error.message };
    }
    if ((error as { code?: string }).code === "VALIDATION") {
      set.status = 422;
      return { error: "invalid request", details: (error as Error).message };
    }
    if ((error as { code?: string }).code === "NOT_FOUND") {
      set.status = 404;
      return { error: "not found" };
    }
    console.error(error);
    set.status = 500;
    return { error: "internal error" };
  })
  .use(clientRoutes)
  .use(api);

await migrate();
await restoreSessions();
startScheduler();

app.listen({ hostname: config.host, port: config.port });
console.log(`dovix-whatsapp listening on http://${config.host}:${config.port}`);
