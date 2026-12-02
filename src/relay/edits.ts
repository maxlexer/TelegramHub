import type { Customer, StoredMessage } from "../db/repo";
import { CAPTION_LIMIT, TEXT_LIMIT, clip, extractContent, isCaptionable, markEdited, textContent, type Content } from "../telegram/content";
import { isNotModified, isRateLimit, isRefusal } from "../telegram/port";
import type { TgDeletedMessages, TgMessage } from "../telegram/schema";
import { resolveConnection } from "./connection";
import type { Deps } from "./deps";
import { OWNER_PHONE_LABEL } from "./inbound";
import { react, reject, teamContext, windowClosed } from "./team";
import { mirrorOrDrop } from "./topics";

export const NOTE_EDIT_WINDOW = "Edit not applied — the 24 h window has closed.";
export const NOTE_EDIT_FAILED = "Edit not applied to the customer.";
export const NOTE_DELETED_BY_CUSTOMER = "🗑 Customer deleted this message";
export const NOTE_DELETED_IN_CHAT = "🗑 This message was deleted in the customer chat";
const MAX_DELETE_NOTES = 3;

const editable = (kind: string) => kind === "text" || isCaptionable(kind);

async function customerWithTopic(connectionId: string, chatId: number, deps: Deps): Promise<(Customer & { thread_id: number }) | null> {
  if (!(await resolveConnection(connectionId, deps))) return null;
  const customer = await deps.repo.findCustomerByChat(deps.config.teamGroupId, chatId);
  return customer && customer.thread_id !== null ? { ...customer, thread_id: customer.thread_id } : null;
}

/** Applies a customer-side (or owner-phone) edit to the mirrored copy in the topic. */
async function editMirror(record: StoredMessage, content: Content, deps: Deps): Promise<void> {
  const { config, tg } = deps;
  const messageId = record.group_msg_id!;
  const label = record.direction === "owner_phone" ? `${OWNER_PHONE_LABEL}\n` : "";
  const body = label + (content.text ?? "");
  if (content.kind === "text") return tg.editText(config.teamGroupId, messageId, markEdited(body, TEXT_LIMIT));
  const caption = markEdited(body, CAPTION_LIMIT);
  // A voice message cannot have its file swapped, only its caption.
  if (content.fileId !== record.file_id && content.kind !== "voice") {
    return tg.editMedia(config.teamGroupId, messageId, content, caption);
  }
  return tg.editCaption(config.teamGroupId, messageId, caption);
}

export async function handleBusinessEdit(msg: TgMessage, deps: Deps): Promise<void> {
  const { config, repo, tg } = deps;
  if (!msg.business_connection_id || msg.sender_business_bot?.id === config.botId) return;
  const customer = await customerWithTopic(msg.business_connection_id, msg.chat.id, deps);
  if (!customer) return;
  const record = await repo.findByCustomerMsg(customer.id, msg.message_id);
  if (!record?.group_msg_id) return;
  const content = extractContent(msg);
  // Live locations send a stream of edits; they and other non-editable kinds are ignored.
  if (!content || !editable(content.kind)) return;
  if (content.text === record.text && content.fileId === record.file_id) return;

  const mirrored = await mirrorOrDrop(customer, deps, async () => {
    if (record.direction === "out") {
      // The group message belongs to a teammate, so the bot cannot change it.
      await tg.send(config.teamGroupId, textContent(clip(`✏️ Edited on the owner's phone:\n${content.text ?? ""}`, TEXT_LIMIT)), {
        threadId: customer.thread_id,
        replyTo: record.group_msg_id!,
      });
      return;
    }
    await editMirror(record, content, deps).catch((e) => {
      if (!isNotModified(e)) throw e;
    });
  });
  if (!mirrored) return;
  await repo.updateMessage(record.id, content.text, content.fileId);
}

export async function handleBusinessDelete(deleted: TgDeletedMessages, deps: Deps): Promise<void> {
  const { config, repo, tg } = deps;
  const customer = await customerWithTopic(deleted.business_connection_id, deleted.chat.id, deps);
  if (!customer) return;
  const threadId = customer.thread_id;
  // False once the topic is gone or Telegram refused: the remaining notes are dropped too.
  const note = (text: string, replyTo?: number) =>
    mirrorOrDrop(customer, deps, () => tg.send(config.teamGroupId, textContent(text), { threadId, replyTo }));

  // Each note costs two subrequests, so a bulk delete gets one summary.
  if (deleted.message_ids.length > MAX_DELETE_NOTES) {
    await note(`🗑 ${deleted.message_ids.length} messages were deleted in the customer chat`);
    return;
  }
  for (const id of deleted.message_ids) {
    const record = await repo.findByCustomerMsg(customer.id, id);
    if (!record?.group_msg_id) continue;
    if (!(await note(record.direction === "in" ? NOTE_DELETED_BY_CUSTOMER : NOTE_DELETED_IN_CHAT, record.group_msg_id))) return;
  }
}

/** A teammate edited a message that was already delivered: change the customer's copy. */
export async function handleTeamEdit(msg: TgMessage, deps: Deps): Promise<void> {
  const { repo, tg, now } = deps;
  const customer = await teamContext(msg, deps);
  if (!customer) return;
  const record = await repo.findByGroupMsg(customer.id, msg.message_id);
  if (!record || record.direction !== "out" || record.status !== "sent" || !record.customer_msg_id) return;
  const content = extractContent(msg);
  // Only text and captions are mirrored; swapping the file is not.
  if (!content || !editable(content.kind) || content.text === record.text) return;
  if (windowClosed(customer, now())) return reject(msg, NOTE_EDIT_WINDOW, deps);
  const connection = await resolveConnection(customer.business_connection_id, deps);
  if (!connection?.is_enabled || !connection.can_reply) return reject(msg, NOTE_EDIT_FAILED, deps);

  try {
    if (content.kind === "text") {
      await tg.editText(customer.chat_id, record.customer_msg_id, content.text ?? "", connection.id);
    } else {
      await tg.editCaption(customer.chat_id, record.customer_msg_id, content.text ?? "", connection.id);
    }
  } catch (e) {
    // Edits are safe to repeat, so anything but a definite refusal is retried.
    if (!isNotModified(e)) {
      if (!isRefusal(e) || isRateLimit(e)) throw e;
      return reject(msg, NOTE_EDIT_FAILED, deps);
    }
  }
  await repo.updateMessage(record.id, content.text, content.fileId);
  await react(msg, "👍", deps);
}
