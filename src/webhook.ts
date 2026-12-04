import pino from "pino";
import { config } from "./config";

const log = pino({ level: process.env.LOG_LEVEL || "info" });

/** Sends an event to the CRM. Failures are logged, not thrown, so WhatsApp work is never blocked by the CRM. */
export async function notifyCrm(event: string, data: Record<string, unknown>) {
  if (!config.crmWebhookUrl) return;
  try {
    const res = await fetch(config.crmWebhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-secret": config.crmWebhookSecret,
      },
      body: JSON.stringify({ event, data, sent_at: new Date().toISOString() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) log.warn({ event, status: res.status }, "CRM webhook rejected event");
  } catch (err) {
    log.warn({ event, err: (err as Error).message }, "CRM webhook failed");
  }
}
