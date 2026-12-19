/** Copies the Worker's settings from .env to Cloudflare. Values go over stdin, never argv. */
import { spawnSync } from "node:child_process";
import { parseConfig } from "../src/config";

const NAMES = [
  "BOT_TOKEN", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "WEBHOOK_SECRET", "WEBHOOK_PATH_TOKEN",
  "TEAM_GROUP_ID", "OWNER_USER_ID", "TEAM_USER_IDS", "ALLOWED_CUSTOMER_IDS",
] as const;
// Sent only when set.
const OPTIONAL = ["CRM_INGEST_URL", "CRM_INGEST_SECRET"] as const;

const config = parseConfig(process.env); // refuse to push anything the Worker would reject
const body = JSON.stringify(Object.fromEntries(
  [...NAMES, ...OPTIONAL.filter((name) => process.env[name]?.trim())].map((name) => [name, process.env[name]!.trim()]),
));

console.log(config.allowedCustomerIds === "*"
  ? "Mode: LIVE (every customer is relayed)"
  : `Mode: TEST (only ${config.allowedCustomerIds.length} customer id(s) are relayed)`);

const result = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "secret", "bulk"], {
  input: body,
  stdio: ["pipe", "inherit", "inherit"],
});
if (result.error) {
  console.error("Could not start wrangler (run from the repo root after npm install).");
  process.exit(1);
}
process.exit(result.status ?? 1);
