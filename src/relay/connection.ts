import type { Connection } from "../db/repo";
import type { TgBusinessConnection, TgChatMemberUpdate } from "../telegram/schema";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";

export const REPLIES_OFF_ALERT = "⚠️ Business connection changed — replies are off.";

/**
 * Returns the connection only if it belongs to the configured owner.
 * Anyone can connect a public bot to their own account, so this check matters.
 */
export async function resolveConnection(id: string, deps: Deps): Promise<Connection | null> {
  const { config, repo, tg, now } = deps;
  let connection = await repo.getConnection(id);
  if (!connection) {
    // We can miss the `business_connection` update if the bot was connected before the webhook existed.
    const info = await tg.getBusinessConnection(id);
    if (info.ownerUserId !== config.ownerUserId) return null;
    connection = {
      id,
      owner_user_id: info.ownerUserId,
      owner_chat_id: info.ownerChatId,
      can_reply: info.canReply,
      is_enabled: info.isEnabled,
    };
    await repo.upsertConnection(connection, now());
  }
  return connection.owner_user_id === config.ownerUserId ? connection : null;
}

export async function handleBusinessConnection(update: TgBusinessConnection, deps: Deps): Promise<void> {
  const { config, repo, now, log } = deps;
  if (update.user.id !== config.ownerUserId) {
    log("warn", "foreign_business_connection_ignored", { user_id: update.user.id });
    return;
  }
  const canReply = update.rights?.can_reply === true;
  await repo.upsertConnection(
    { id: update.id, owner_user_id: update.user.id, owner_chat_id: update.user_chat_id, can_reply: canReply, is_enabled: update.is_enabled },
    now(),
  );
  if (!update.is_enabled || !canReply) await alertInternal(REPLIES_OFF_ALERT, deps);
}

export async function handleMyChatMember(update: TgChatMemberUpdate, deps: Deps): Promise<void> {
  const { config, tg } = deps;
  // In test mode the bot is also a member of the real group. It must not walk out of it.
  if (config.allowedCustomerIds !== "*") return;
  if (update.chat.type === "private" || update.chat.id === config.teamGroupId) return;
  if (!["member", "administrator"].includes(update.new_chat_member.status)) return;
  await tg.leaveChat(update.chat.id);
}
