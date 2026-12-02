/**
 * Verifies Telegram, Supabase and Cloudflare are wired up.
 * `npm run check -- --init` also creates the Internal topic and posts a hello there.
 */
import { Api } from "grammy";
import { buildDeps } from "../src/index";
import { alertInternal, internalKey } from "../src/relay/internal";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { describeError } from "../src/telegram/port";

const deps = buildDeps(process.env);
const { config, repo } = deps;
const api = new Api(config.botToken);
let failures = 0;

async function check(label: string, run: () => Promise<string>) {
  try {
    console.log(`✅ ${label}: ${await run()}`);
  } catch (e) {
    failures++;
    console.log(`❌ ${label}: ${e instanceof Error && e.name === "Error" ? e.message : describeError(e)}`);
  }
}
function ensure(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

console.log(config.allowedCustomerIds === "*" ? "Mode: LIVE" : `Mode: TEST (${config.allowedCustomerIds.length} customer id(s))`);

await check("Bot", async () => {
  const me = await api.getMe();
  ensure(me.can_connect_to_business, "Business Mode is off. BotFather > /mybots > Bot Settings > Business Mode");
  return `@${me.username}`;
});
await check("Group", async () => {
  const chat = await api.getChat(config.teamGroupId);
  ensure(chat.type === "supergroup" && chat.is_forum, "not a supergroup with Topics turned on");
  return `"${chat.title}"`;
});
await check("Bot rights", async () => {
  const member = await api.getChatMember(config.teamGroupId, config.botId);
  ensure(member.status === "administrator", "the bot is not an administrator");
  ensure(member.can_manage_topics, "missing right: Manage Topics");
  ensure(member.can_pin_messages, "missing right: Pin Messages");
  return "manage topics, pin messages";
});
await check("Database", async () => {
  const internal = await repo.configGet(internalKey(config.teamGroupId));
  return internal ? `reachable, Internal topic ${internal}` : "reachable, Internal topic not created yet";
});
await check("Worker", async () => {
  const base = process.env.WORKER_URL?.replace(/\/$/, "");
  ensure(base, "WORKER_URL is empty in .env");
  ensure((await fetch(`${base}/health`)).ok, "/health does not answer");
  return base;
});
await check("Webhook", async () => {
  const info = await api.getWebhookInfo();
  const expected = `${process.env.WORKER_URL?.replace(/\/$/, "")}/webhook/${config.webhookPathToken}`;
  ensure(info.url === expected, "not set to this Worker. Run npm run webhook:set");
  const missing = ALLOWED_UPDATES.filter((u) => !info.allowed_updates?.includes(u));
  ensure(missing.length === 0, `missing update types: ${missing.join(", ")}`);
  const recent = info.last_error_date && Date.now() / 1000 - info.last_error_date < 3600;
  ensure(!recent, `Telegram reported an error in the last hour: ${info.last_error_message}`);
  return `ok, ${info.pending_update_count} pending`;
});

if (process.argv.includes("--init") && failures === 0) {
  await alertInternal("✅ TelegramHub is connected.", deps);
  console.log("Sent a hello to the Internal topic.");
}
process.exit(failures ? 1 : 0);
