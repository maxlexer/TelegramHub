/** The only update types Telegram is asked to deliver. */
export const ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
  "my_chat_member",
] as const;
