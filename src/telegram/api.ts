import { Api, GrammyError } from "grammy";
import type { Content } from "./content";
import { TelegramError, type SendOptions, type TelegramPort } from "./port";

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GrammyError) throw new TelegramError(e.error_code, e.description, e.parameters.retry_after);
    throw e;
  }
}

function sendOne(api: Api, chatId: number, content: Content, o: SendOptions) {
  const common = {
    business_connection_id: o.businessConnectionId,
    message_thread_id: o.threadId,
    disable_notification: o.silent,
    reply_parameters: o.replyTo ? { message_id: o.replyTo, allow_sending_without_reply: true } : undefined,
  };
  // No parse_mode anywhere: user text must never be read as markup.
  const withCaption = { ...common, caption: content.text ?? undefined };
  const file = content.fileId ?? "";
  switch (content.kind) {
    case "photo": return api.sendPhoto(chatId, file, withCaption);
    case "document": return api.sendDocument(chatId, file, withCaption);
    case "voice": return api.sendVoice(chatId, file, withCaption);
    case "audio": return api.sendAudio(chatId, file, withCaption);
    case "video": return api.sendVideo(chatId, file, withCaption);
    case "animation": return api.sendAnimation(chatId, file, withCaption);
    case "video_note": return api.sendVideoNote(chatId, file, common);
    case "sticker": return api.sendSticker(chatId, file, common);
    default: {
      const m = content.mention;
      // Entities, not parse_mode: the name is user text and must not be read as markup.
      // Telegram reads only `user.id`; the other User fields are required by the type.
      const entities = m
        ? [{ type: "text_mention" as const, offset: m.offset, length: m.length, user: { id: m.userId, is_bot: false, first_name: "" } }]
        : undefined;
      return api.sendMessage(chatId, content.text ?? "", { ...common, entities, link_preview_options: { is_disabled: true } });
    }
  }
}

export function createTelegram(token: string): TelegramPort {
  const api = new Api(token);
  return {
    send: (chatId, content, options = {}) => call(async () => (await sendOne(api, chatId, content, options)).message_id),
    editText: (chatId, messageId, text, businessConnectionId) =>
      call(async () => {
        await api.editMessageText(chatId, messageId, text, {
          business_connection_id: businessConnectionId,
          link_preview_options: { is_disabled: true },
        });
      }),
    editCaption: (chatId, messageId, caption, businessConnectionId) =>
      call(async () => {
        await api.editMessageCaption(chatId, messageId, { caption, business_connection_id: businessConnectionId });
      }),
    editMedia: (chatId, messageId, content, caption) =>
      call(async () => {
        const type = content.kind as "photo" | "document" | "audio" | "video" | "animation";
        await api.editMessageMedia(chatId, messageId, { type, media: content.fileId ?? "", caption });
      }),
    createTopic: (chatId, name) => call(async () => (await api.createForumTopic(chatId, name)).message_thread_id),
    closeTopic: (chatId, threadId) => call(async () => { await api.closeForumTopic(chatId, threadId); }),
    reopenTopic: (chatId, threadId) => call(async () => { await api.reopenForumTopic(chatId, threadId); }),
    deleteTopic: (chatId, threadId) => call(async () => { await api.deleteForumTopic(chatId, threadId); }),
    pin: (chatId, messageId) => call(async () => { await api.pinChatMessage(chatId, messageId, { disable_notification: true }); }),
    getBusinessConnection: (id) =>
      call(async () => {
        const c = await api.getBusinessConnection(id);
        return {
          ownerUserId: c.user.id,
          ownerChatId: c.user_chat_id,
          canReply: c.rights?.can_reply === true,
          isEnabled: c.is_enabled,
        };
      }),
    leaveChat: (chatId) => call(async () => { await api.leaveChat(chatId); }),
  };
}
