import { z } from "zod";

const Id = z.number().int();
// Telegram counts characters; JS .length counts UTF-16 units, so allow double.
const text = (max: number) => z.string().max(max * 2);

const User = z.looseObject({
  id: Id,
  is_bot: z.boolean(),
  first_name: text(256),
  last_name: text(256).optional(),
  username: text(64).optional(),
  language_code: text(35).optional(),
});

const Chat = z.looseObject({ id: Id, type: z.string().max(32) });
const FileRef = z.looseObject({ file_id: z.string().min(1).max(512) });
const Point = z.looseObject({ latitude: z.number(), longitude: z.number() });

export const MessageSchema = z.looseObject({
  message_id: Id,
  date: Id,
  chat: Chat,
  from: User.optional(),
  sender_chat: Chat.optional(),
  business_connection_id: z.string().max(128).optional(),
  sender_business_bot: User.optional(),
  is_from_offline: z.boolean().optional(),
  message_thread_id: Id.optional(),
  is_topic_message: z.boolean().optional(),
  reply_to_message: z.looseObject({ message_id: Id }).optional(),
  text: text(4096).optional(),
  caption: text(1024).optional(),
  photo: z.array(FileRef).min(1).max(20).optional(),
  document: FileRef.optional(),
  voice: FileRef.optional(),
  audio: FileRef.optional(),
  video: FileRef.optional(),
  video_note: FileRef.optional(),
  animation: FileRef.optional(),
  sticker: FileRef.optional(),
  location: Point.optional(),
  venue: z.looseObject({ title: text(256), address: text(512), location: Point }).optional(),
  contact: z.looseObject({ phone_number: text(64), first_name: text(256), last_name: text(256).optional() }).optional(),
});

export const BusinessConnectionSchema = z.looseObject({
  id: z.string().max(128),
  user: User,
  user_chat_id: Id,
  is_enabled: z.boolean(),
  // Bot API 9.0 moved `can_reply` into `rights`.
  rights: z.looseObject({ can_reply: z.boolean().optional() }).optional(),
});

export const DeletedBusinessMessagesSchema = z.looseObject({
  business_connection_id: z.string().max(128),
  chat: Chat,
  message_ids: z.array(Id).max(1000),
});

export const ChatMemberUpdateSchema = z.looseObject({
  chat: Chat,
  new_chat_member: z.looseObject({ status: z.string().max(32) }),
});

export const UpdateSchema = z.looseObject({
  update_id: Id,
  message: MessageSchema.optional(),
  edited_message: MessageSchema.optional(),
  business_message: MessageSchema.optional(),
  edited_business_message: MessageSchema.optional(),
  business_connection: BusinessConnectionSchema.optional(),
  deleted_business_messages: DeletedBusinessMessagesSchema.optional(),
  my_chat_member: ChatMemberUpdateSchema.optional(),
});

export type TgUpdate = z.infer<typeof UpdateSchema>;
export type TgMessage = z.infer<typeof MessageSchema>;
export type TgBusinessConnection = z.infer<typeof BusinessConnectionSchema>;
export type TgDeletedMessages = z.infer<typeof DeletedBusinessMessagesSchema>;
export type TgChatMemberUpdate = z.infer<typeof ChatMemberUpdateSchema>;
