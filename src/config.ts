import path from "node:path";

const token = process.env.WA_SERVICE_TOKEN || "";
if (!token) {
  throw new Error("WA_SERVICE_TOKEN is required");
}

const gapMin = Number(process.env.SEND_GAP_MIN_MS || 1500);
const gapMax = Number(process.env.SEND_GAP_MAX_MS || 3500);

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.WA_HOST || "0.0.0.0",
  token,
  dataDir: path.resolve(process.env.WA_DATA_DIR || "data"),
  crmWebhookUrl: process.env.CRM_WEBHOOK_URL || "",
  crmWebhookSecret: process.env.CRM_WEBHOOK_SECRET || "",
  /** Random pause range between two sends from the same phone. */
  sendGapMs: [gapMin, Math.max(gapMin, gapMax)] as const,
  schedulerTickMs: 5000,
};
