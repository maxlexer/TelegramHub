/**
 * Spikes S1-S7: confirms what Telegram really does, on the disposable group,
 * before anything is deployed.
 *
 * Usage:
 *   npm run spike -- --group "<exact title of the test group>"
 *     Refuses (exit 1, no Telegram writes) unless --group is given and equals
 *     the group's real title. Needs the owner's Telegram actions to run.
 *   npm run spike -- --expired
 *     Run 24 h after the tester's last message. Sends only if at least 24 h
 *     have passed, and refuses unless the tester id matches the saved state.
 *
 * Prints no message text.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Api } from "grammy";
import { createTelegram } from "../src/telegram/api";
import { extractContent, textContent } from "../src/telegram/content";
import { TelegramError } from "../src/telegram/port";
import { UpdateSchema } from "../src/telegram/schema";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { required } from "./env";

const STATE = ".spike-state.json";
const LISTEN_MS = 10 * 60_000;

const token = required("BOT_TOKEN");
const botId = Number(token.split(":")[0]);
const group = Number(required("TEAM_GROUP_ID"));
const owner = Number(required("OWNER_USER_ID"));
const testers = required("ALLOWED_CUSTOMER_IDS");
if (!/^\d+$/.test(testers)) {
  console.error("Spikes need exactly one tester id in ALLOWED_CUSTOMER_IDS (never *).");
  process.exit(1);
}
const tester = Number(testers);
const api = new Api(token);
const tg = createTelegram(token);

async function attempt<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    const result = await run();
    console.log(`OK    ${label}`);
    return result;
  } catch (e) {
    console.log(`FAIL  ${label}  ${e instanceof TelegramError ? e.message : (e as Error).name}`);
    return undefined;
  }
}
const pause = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

if (process.argv.includes("--expired")) {
  const state = JSON.parse(readFileSync(STATE, "utf8")) as { connectionId: string; lastInboundAt: number; tester?: number };
  if (state.tester !== tester) {
    console.error("The saved state belongs to a different tester id than ALLOWED_CUSTOMER_IDS. Refusing to send.");
    process.exit(1);
  }
  const hours = (Date.now() / 1000 - state.lastInboundAt) / 3600;
  console.log(`Tester last wrote ${hours.toFixed(1)} h ago.`);
  if (hours < 24) {
    console.log("Not yet 24 h: nothing sent. Run again after 24 h to answer S3.");
    process.exit(0);
  }
  await attempt("S3 send after the window (a FAIL line here is the expected answer)", () =>
    tg.send(tester, textContent("24 h window test"), { businessConnectionId: state.connectionId }));
  process.exit(0);
}

const USAGE = 'Usage: npm run spike -- --group "<exact title of the test group>"   (or: npm run spike -- --expired)';
const groupFlag = process.argv.indexOf("--group");
const groupTitle = groupFlag === -1 ? undefined : process.argv[groupFlag + 1];
if (!groupTitle || groupTitle.startsWith("--")) {
  console.error(USAGE);
  console.error("Spikes refuse to run without --group, so a live group is never used by mistake.");
  process.exit(1);
}

if ((await api.getWebhookInfo()).url) {
  console.error("A webhook is set. Spikes run before the webhook: npm run webhook:set -- --delete");
  process.exit(1);
}
const chat = await api.getChat(group);
const actualTitle = "title" in chat ? chat.title : undefined;
if (actualTitle !== groupTitle) {
  console.error(`Refusing to run: TEAM_GROUP_ID is "${actualTitle ?? "(not a titled chat)"}", but --group is "${groupTitle}". Nothing was sent.`);
  process.exit(1);
}
console.log(`Test group "${actualTitle}" confirmed by title.`);

const topic = await attempt("S5 create topic", () => tg.createTopic(group, "spike"));
if (!topic) process.exit(1);
const first = await attempt("S5 post into topic", () => tg.send(group, textContent("spike topic"), { threadId: topic }));
if (first) {
  await attempt("S6 react 👍", () => tg.react(group, first, "👍"));
  await attempt("S6 react 👎", () => tg.react(group, first, "👎"));
  await attempt("S5 pin message", () => tg.pin(group, first));
}
await attempt("S5 close topic", () => tg.closeTopic(group, topic));
await attempt("S5 bot posts in closed topic", () => tg.send(group, textContent("bot in closed topic"), { threadId: topic }));
console.log("S5 closed for 45 s: try typing there as a regular member, then as an admin. Note what each can do.");
await pause(45);
await attempt("S5 reopen topic", () => tg.reopenTopic(group, topic));

const doomed = await attempt("S7 create a second topic", () => tg.createTopic(group, "spike-delete"));
if (doomed) {
  await attempt("S7 delete it (needs Delete Messages right)", () => tg.deleteTopic(group, doomed));
  await attempt("S7 send into the deleted topic (expect FAIL with 'message thread not found')", () =>
    tg.send(group, textContent("ghost"), { threadId: doomed }));
}

console.log(`
Listening for ${LISTEN_MS / 60_000} minutes:
  a) tester -> owner: text, photo, document, voice, video note, sticker
  b) owner's phone -> tester: one text
  c) in the "spike" topic: send text, photo, voice, sticker
`);

let offset = 0;
let connectionId = "";
let lastCustomerMessage: number | undefined;
const end = Date.now() + LISTEN_MS;
while (Date.now() < end) {
  const updates = await api.getUpdates({ offset, timeout: 20, allowed_updates: ALLOWED_UPDATES });
  for (const raw of updates) {
    offset = raw.update_id + 1;
    const parsed = UpdateSchema.safeParse(raw);
    if (!parsed.success) {
      console.log(`FAIL  schema rejected update ${raw.update_id}: ${parsed.error.issues[0]?.path.join(".")}`);
      continue;
    }
    const update = parsed.data;
    const business = update.business_message;
    if (business && business.chat.id === tester) {
      const content = extractContent(business);
      if (business.sender_business_bot) {
        console.log(`OK    S2 our own send echoed back, sender_business_bot is us: ${business.sender_business_bot.id === botId}`);
      } else if (business.from?.id === owner) {
        console.log("OK    S2 a message typed on the owner's phone arrived");
      } else if (content) {
        connectionId = business.business_connection_id!;
        lastCustomerMessage = business.message_id;
        writeFileSync(STATE, JSON.stringify({ connectionId, lastInboundAt: business.date, tester }));
        await attempt(`S1 customer ${content.kind} -> group topic by file_id`, () => tg.send(group, content, { threadId: topic }));
      }
    }
    const message = update.message;
    if (message?.chat.id === group && message.message_thread_id === topic && message.from && !message.from.is_bot) {
      const content = extractContent(message);
      if (!content) continue;
      if (!connectionId) {
        console.log("      have the tester write to the owner first");
        continue;
      }
      const sent = await attempt(`S1+S4 group ${content.kind} -> customer, as a reply`, () =>
        tg.send(tester, content, { businessConnectionId: connectionId, replyTo: lastCustomerMessage }));
      if (sent && content.kind === "text") {
        await attempt("S4 edit through the business connection", () =>
          tg.editText(tester, sent, `${content.text} (edited)`, connectionId));
      }
    }
  }
}
console.log("Done. Record every OK/FAIL in docs/spikes.md.");
