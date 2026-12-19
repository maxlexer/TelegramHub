import { CrmError } from "../crm";
import type { Customer } from "../db/repo";
import { extractContent, withLabel, type Content } from "../telegram/content";
import type { TgMessage } from "../telegram/schema";
import { resolveConnection } from "./connection";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";
import { mirrorOrDrop, sendToTopic, topicLink, topicName } from "./topics";

export const FLOOD_LIMIT = 30;
export const OWNER_PHONE_LABEL = "📱 Sent from owner's phone";
export const AUTO_REPLY_LABEL = "🤖 Automatic reply from the owner account";

export async function handleBusinessMessage(msg: TgMessage, deps: Deps): Promise<void> {
  const { config } = deps;
  if (!msg.business_connection_id || msg.chat.type !== "private" || !msg.from) return;
  // Our own sends come back to us.
  if (msg.sender_business_bot?.id === config.botId || msg.from.id === config.botId) return;
  const content = extractContent(msg);
  if (!content) return;
  if (!(await resolveConnection(msg.business_connection_id, deps))) return;

  if (msg.from.id === config.ownerUserId) {
    if (msg.chat.id !== config.ownerUserId) await mirrorOwnerMessage(msg, content, deps);
    return;
  }
  // Only the person on the other side of the chat counts as a customer, and bots never do.
  if (msg.from.id === msg.chat.id && !msg.from.is_bot) await relayCustomerMessage(msg, content, deps);
}

async function relayCustomerMessage(msg: TgMessage, content: Content, deps: Deps): Promise<void> {
  const { config, repo, now } = deps;
  const from = msg.from!;
  const context = await repo.inboundContext({
    groupId: config.teamGroupId,
    connectionId: msg.business_connection_id!,
    chatId: msg.chat.id,
    user: { id: from.id, first_name: from.first_name, last_name: from.last_name, username: from.username, language_code: from.language_code },
    messageTs: msg.date,
    customerMsgId: msg.message_id,
    replyTo: msg.reply_to_message?.message_id ?? null,
    floodLimit: FLOOD_LIMIT,
    now: now(),
  });
  if (context.duplicate) return;
  if (context.flood) {
    if (context.flood_alert) {
      await alertInternal(
        `⚠️ ${topicName(context.customer)} sent more than ${FLOOD_LIMIT} messages in a minute. ` +
          "Some are not being relayed; they are still in the owner's Telegram.",
        deps,
      );
    }
    return;
  }

  const groupMsgId = await sendToTopic(context.customer, content, context.reply_group_msg_id, deps);
  await repo.recordMessage(
    {
      customer_id: context.customer.id, direction: "in", customer_msg_id: msg.message_id, group_msg_id: groupMsgId,
      sender_telegram_id: from.id, kind: content.kind, text: content.text, file_id: content.fileId,
    },
    now(),
  );
  await sendToCrm(context.customer, msg, content, deps);
}

/**
 * Puts the customer on the website's CRM board. Never fails the relay: a missed
 * send is caught up by the customer's next message.
 */
async function sendToCrm(customer: Customer, msg: TgMessage, content: Content, deps: Deps): Promise<void> {
  const { config, crm, log } = deps;
  if (!crm) return;
  const from = msg.from!;
  try {
    await crm({
      telegramUserId: from.id,
      firstName: from.first_name,
      lastName: from.last_name ?? null,
      username: from.username ?? null,
      message: content.text,
      messageAt: msg.date,
      topicUrl: customer.thread_id === null ? null : topicLink(config.teamGroupId, customer.thread_id),
    });
  } catch (e) {
    const error = e instanceof CrmError ? e.message : e instanceof Error ? e.name : "unknown";
    log("warn", "crm_failed", { customer_id: customer.id, error });
  }
}

/** The owner typing on their phone. Does not touch the 24 h window. */
async function mirrorOwnerMessage(msg: TgMessage, content: Content, deps: Deps): Promise<void> {
  const { config, repo, tg, now } = deps;
  const customer = await repo.findCustomerByChat(config.teamGroupId, msg.chat.id);
  // People the owner writes to first get a topic once they answer.
  if (!customer || customer.thread_id === null) return;
  if (await repo.findByCustomerMsg(customer.id, msg.message_id)) return;

  const reply = msg.reply_to_message
    ? await repo.findByCustomerMsg(customer.id, msg.reply_to_message.message_id)
    : null;
  const parts = withLabel(content, msg.is_from_offline ? AUTO_REPLY_LABEL : OWNER_PHONE_LABEL);
  const threadId = customer.thread_id;
  let groupMsgId = 0;
  const mirrored = await mirrorOrDrop(customer, deps, async () => {
    for (const part of parts) {
      // A closed topic still accepts the bot, which is an admin, so it stays closed.
      groupMsgId = await tg.send(config.teamGroupId, part, { threadId, replyTo: reply?.group_msg_id ?? undefined });
    }
  });
  if (!mirrored) return;
  await repo.recordMessage(
    {
      customer_id: customer.id, direction: "owner_phone", customer_msg_id: msg.message_id, group_msg_id: groupMsgId,
      sender_telegram_id: msg.from!.id, kind: content.kind, text: content.text, file_id: content.fileId,
    },
    now(),
  );
}
