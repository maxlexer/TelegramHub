/**
 * Finds the numeric ids that go into .env. Works only before a webhook is set.
 * Prints ids and names, never message text.
 */
import { Api } from "grammy";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { required } from "./env";

const LISTEN_MS = 3 * 60_000;
const api = new Api(required("BOT_TOKEN"));

if ((await api.getWebhookInfo()).url) {
  console.error("A webhook is already set. Remove it first: npm run webhook:set -- --delete");
  process.exit(1);
}
const me = await api.getMe();
console.log(`Bot @${me.username} (id ${me.id}) · Business Mode: ${me.can_connect_to_business ? "on" : "OFF"}`);
console.log(`Listening for ${LISTEN_MS / 60_000} minutes. Now:
  1. the owner sends any message inside a topic of the test group
  2. the owner re-saves the bot under Settings > Telegram Business > Chatbots
  3. the tester sends the owner a message
`);

const seen = new Set<string>();
const report = (line: string) => {
  if (!seen.has(line)) console.log(line);
  seen.add(line);
};

let offset = 0;
const end = Date.now() + LISTEN_MS;
while (Date.now() < end) {
  const updates = await api.getUpdates({ offset, timeout: 20, allowed_updates: ALLOWED_UPDATES });
  for (const u of updates) {
    offset = u.update_id + 1;
    const group = u.message;
    if (group && group.chat.type === "supergroup") {
      report(`GROUP  id ${group.chat.id}  "${group.chat.title}"  topics: ${group.chat.is_forum ? "on" : "OFF"}`);
      if (group.from) report(`MEMBER id ${group.from.id}  ${group.from.first_name}`);
    }
    if (u.business_connection) {
      const c = u.business_connection;
      report(`OWNER  id ${c.user.id}  ${c.user.first_name}  can reply: ${c.rights?.can_reply === true}  enabled: ${c.is_enabled}`);
    }
    const business = u.business_message;
    if (business?.from) report(`BUSINESS CHAT id ${business.chat.id}  sender ${business.from.id} ${business.from.first_name}`);
  }
}
console.log("Done. Put the ids into .env: OWNER_USER_ID, TEAM_GROUP_ID (test group), ALLOWED_CUSTOMER_IDS (tester).");
