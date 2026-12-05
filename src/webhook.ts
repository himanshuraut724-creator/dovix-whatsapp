import pino from "pino";
import { config } from "./config";
import { sql } from "./db";

const log = pino({ level: process.env.LOG_LEVEL || "info" });

/** The admin (the CRM, which uses WA_SERVICE_TOKEN) gets its events at CRM_WEBHOOK_URL. */
export const ADMIN_CLIENT_ID = "admin";

/**
 * Sends an event to the webhook of the client that owns the session. Failures are logged, not
 * thrown, so WhatsApp work is never blocked by a webhook.
 */
export async function notifyClient(clientId: string, event: string, data: Record<string, unknown>) {
  const [row] = (await sql`SELECT webhook_url, webhook_secret FROM wa_clients WHERE id = ${clientId}`) as
    | { webhook_url: string; webhook_secret: string }[]
    | [];
  const isAdmin = clientId === ADMIN_CLIENT_ID;
  const url = row?.webhook_url || (isAdmin ? config.crmWebhookUrl : "");
  const secret = row?.webhook_secret || (isAdmin ? config.crmWebhookSecret : "");
  if (!url) return;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-secret": secret,
      },
      body: JSON.stringify({ event, data, sent_at: new Date().toISOString() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) log.warn({ event, client: clientId, status: res.status }, "webhook rejected event");
  } catch (err) {
    log.warn({ event, client: clientId, err: (err as Error).message }, "webhook failed");
  }
}
