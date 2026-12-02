import { handleBusinessConnection, handleMyChatMember } from "../relay/connection";
import type { Deps } from "../relay/deps";
import { handleBusinessDelete, handleBusinessEdit, handleTeamEdit } from "../relay/edits";
import { handleBusinessMessage } from "../relay/inbound";
import { handleTeamMessage } from "../relay/outbound";
import type { TgUpdate } from "../telegram/schema";

export async function dispatch(update: TgUpdate, deps: Deps): Promise<void> {
  if (update.business_message) return handleBusinessMessage(update.business_message, deps);
  if (update.edited_business_message) return handleBusinessEdit(update.edited_business_message, deps);
  if (update.deleted_business_messages) return handleBusinessDelete(update.deleted_business_messages, deps);
  if (update.message) return handleTeamMessage(update.message, deps);
  if (update.edited_message) return handleTeamEdit(update.edited_message, deps);
  if (update.business_connection) return handleBusinessConnection(update.business_connection, deps);
  if (update.my_chat_member) return handleMyChatMember(update.my_chat_member, deps);
}
