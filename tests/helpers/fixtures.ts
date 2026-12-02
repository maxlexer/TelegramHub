import type { Config } from "../../src/config";
import type { TgMessage } from "../../src/telegram/schema";

export const GROUP = -1001234567890;
export const OWNER = 111;
export const BOT = 999;
export const CUSTOMER = 555;
export const TEAMMATE = 222;
export const CONN = "conn-1";
export const NOW = 1_800_000_000;

export const testConfig: Config = {
  botToken: `${BOT}:${"A".repeat(35)}`,
  botId: BOT,
  supabaseUrl: "https://example.supabase.co",
  supabaseKey: "sb_secret_test_key_0000000000",
  webhookSecret: "s".repeat(48),
  webhookPathToken: "p".repeat(48),
  teamGroupId: GROUP,
  ownerUserId: OWNER,
  teamUserIds: "*",
  allowedCustomerIds: "*",
};

const person = (id: number, first_name: string, extra: object = {}) => ({ id, is_bot: false, first_name, ...extra });
let nextMessageId = 1;

/** A message in the customer's chat with the owner. */
export function customerMessage(over: Partial<TgMessage> = {}): TgMessage {
  return {
    message_id: nextMessageId++,
    date: NOW,
    chat: { id: CUSTOMER, type: "private" },
    from: person(CUSTOMER, "Dara", { username: "dara", language_code: "km" }),
    business_connection_id: CONN,
    text: "hello",
    ...over,
  };
}

/** The owner typing on their own phone in that chat. */
export const ownerMessage = (over: Partial<TgMessage> = {}) =>
  customerMessage({ from: person(OWNER, "Owner"), text: "from my phone", ...over });

/** A teammate writing inside a customer topic. */
export function teamMessage(threadId: number, over: Partial<TgMessage> = {}): TgMessage {
  return {
    message_id: nextMessageId++,
    date: NOW,
    chat: { id: GROUP, type: "supergroup" },
    from: person(TEAMMATE, "Sokha"),
    is_topic_message: true,
    message_thread_id: threadId,
    // Telegram marks every topic message as replying to the topic's first message.
    reply_to_message: { message_id: threadId },
    text: "hi, how can we help?",
    ...over,
  };
}

/** A valid Worker environment, as Cloudflare would pass it. Fake values. */
export const testEnv = {
  BOT_TOKEN: `999:${"A".repeat(35)}`,
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_0000000000000000",
  WEBHOOK_SECRET: "s".repeat(48),
  WEBHOOK_PATH_TOKEN: "p".repeat(48),
  TEAM_GROUP_ID: "-1001234567890",
  OWNER_USER_ID: "111",
  TEAM_USER_IDS: "*",
  ALLOWED_CUSTOMER_IDS: "555, 556",
};
