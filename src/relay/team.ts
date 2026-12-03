import type { Customer } from "../db/repo";
import { textContent } from "../telegram/content";
import { describeError } from "../telegram/port";
import type { TgMessage } from "../telegram/schema";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";

/** Replies stop this many seconds before Telegram's own 24 h limit. */
export const WINDOW_MARGIN = 120;

export const windowClosed = (customer: Customer, now: number) => now >= customer.window_expires_at - WINDOW_MARGIN;

/** The customer behind a team message, or null if the message is none of our business. */
export async function teamContext(msg: TgMessage, deps: Deps): Promise<Customer | null> {
  const { config, repo } = deps;
  if (msg.chat.id !== config.teamGroupId || !msg.is_topic_message || !msg.message_thread_id || !msg.from) return null;
  const anonymousAdmin = msg.from.is_bot && msg.sender_chat?.id === config.teamGroupId;
  if (msg.from.is_bot && !anonymousAdmin) return null;
  if (!anonymousAdmin && config.teamUserIds !== "*" && !config.teamUserIds.includes(msg.from.id)) return null;
  // The Internal topic has no customer, so it falls out here.
  const customer = await repo.findCustomerByThread(config.teamGroupId, msg.message_thread_id);
  if (customer && anonymousAdmin) {
    await notify(msg, "Not sent — turn off “Remain anonymous” in your admin rights to reply to customers.", deps);
    return null;
  }
  return customer;
}

export async function notify(msg: TgMessage, text: string, deps: Deps): Promise<void> {
  await deps.tg
    .send(msg.chat.id, textContent(text), { threadId: msg.message_thread_id, replyTo: msg.message_id })
    .catch((e) => deps.log("warn", "notice_failed", { message_id: msg.message_id, error: describeError(e) }));
}

/** A link that opens a group message inside its topic. Private supergroup ids are -100<id>. */
export function messageLink(msg: TgMessage): string {
  const chat = String(msg.chat.id).replace(/^-100/, "");
  return `https://t.me/c/${chat}/${msg.message_thread_id}/${msg.message_id}`;
}

/** A team message that did not reach the customer: reported in Internal, with a link to it. */
export async function reject(msg: TgMessage, text: string, deps: Deps): Promise<void> {
  await alertInternal(`${text}\n${messageLink(msg)}`, deps);
}
