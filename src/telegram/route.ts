import type { Config } from "../config";
import { extractContent } from "./content";
import type { TgUpdate } from "./schema";

/** Telegram's own service chat. It carries login codes and must never reach a group. */
export const TELEGRAM_SERVICE_CHAT = 777000;

/**
 * Decides whether an update matters and which queue it belongs to.
 * Updates sharing a key are processed one at a time, in order.
 * null = ignore, and do not even store it.
 */
export function routeUpdate(update: TgUpdate, config: Config): string | null {
  const business = update.business_message ?? update.edited_business_message ?? update.deleted_business_messages;
  if (business) {
    const chatId = business.chat.id;
    if (chatId === TELEGRAM_SERVICE_CHAT) return null;
    if (config.allowedCustomerIds !== "*" && !config.allowedCustomerIds.includes(chatId)) return null;
    return `c:${chatId}`;
  }

  const group = update.message ?? update.edited_message;
  if (group) {
    if (group.chat.id !== config.teamGroupId || !group.is_topic_message || !group.message_thread_id) return null;
    // Other bots are ignored, except anonymous admins, who get told why nothing was sent.
    if (group.from?.is_bot && group.sender_chat?.id !== group.chat.id) return null;
    // Service messages (topic closed, message pinned, ...) carry nothing to relay.
    if (!extractContent(group)) return null;
    return `t:${group.message_thread_id}`;
  }

  return update.business_connection || update.my_chat_member ? "sys" : null;
}
