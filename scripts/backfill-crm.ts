/**
 * One-time import: sends the customers the bot already knows to the CRM board.
 * Safe to run again: the board never duplicates a person or overwrites what the team set.
 * Prints counts and statuses only, never names.
 */
import { createClient } from "@supabase/supabase-js";
import { parseConfig } from "../src/config";
import { createCrm } from "../src/crm";
import { topicLink } from "../src/relay/topics";
import { describeScriptError } from "./env";

const config = parseConfig(process.env);
if (!config.crm) {
  console.error("Missing CRM_INGEST_URL and CRM_INGEST_SECRET in .env");
  process.exit(1);
}
const send = createCrm(config.crm.url, config.crm.secret);
const db = createClient(config.supabaseUrl, config.supabaseKey, { auth: { persistSession: false } });

const PAGE = 500;
let sent = 0;
let failed = 0;
for (let from = 0; ; from += PAGE) {
  const { data, error } = await db
    .from("th_customers")
    .select("telegram_user_id, first_name, last_name, username, thread_id, last_inbound_at")
    .eq("group_id", config.teamGroupId)
    .order("created_at")
    .range(from, from + PAGE - 1);
  if (error) {
    console.error(`Could not read customers: ${error.code || "request-failed"}`);
    process.exit(1);
  }
  for (const c of data) {
    try {
      await send({
        telegramUserId: c.telegram_user_id,
        firstName: c.first_name,
        lastName: c.last_name,
        username: c.username,
        message: null,
        messageAt: Math.floor(Date.parse(c.last_inbound_at) / 1000),
        topicUrl: c.thread_id === null ? null : topicLink(config.teamGroupId, c.thread_id),
      });
      sent++;
    } catch (e) {
      failed++;
      console.error(`Failed: ${describeScriptError(e)}`);
    }
  }
  if (data.length < PAGE) break;
}
console.log(`Sent ${sent} customer(s), ${failed} failed.`);
process.exit(failed ? 1 : 0);
