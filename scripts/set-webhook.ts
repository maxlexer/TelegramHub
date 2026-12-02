/**
 * npm run webhook:set                     register the webhook
 * npm run webhook:set -- --drop-pending   ...and discard updates Telegram has queued
 * npm run webhook:set -- --delete         remove the webhook
 */
import { Api } from "grammy";
import { parseConfig } from "../src/config";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { describeScriptError, required } from "./env";

async function main() {
  const api = new Api(required("BOT_TOKEN"));

  if (process.argv.includes("--delete")) {
    await api.deleteWebhook();
    console.log("Webhook removed.");
    return;
  }

  const config = parseConfig(process.env);
  const base = required("WORKER_URL").replace(/\/$/, "");
  if (!base.startsWith("https://")) throw new Error("WORKER_URL must start with https://");
  const health = await fetch(`${base}/health`);
  if (!health.ok) throw new Error(`${base}/health answered ${health.status}. Deploy first.`);

  await api.setWebhook(`${base}/webhook/${config.webhookPathToken}`, {
    secret_token: config.webhookSecret,
    allowed_updates: ALLOWED_UPDATES,
    drop_pending_updates: process.argv.includes("--drop-pending"),
    max_connections: 10,
  });
  const info = await api.getWebhookInfo();
  console.log(`Webhook set on ${base}/webhook/<hidden> · pending: ${info.pending_update_count}`);
}

try {
  await main();
} catch (e) {
  console.error(`Webhook step failed: ${describeScriptError(e)}`);
  process.exit(1);
}
