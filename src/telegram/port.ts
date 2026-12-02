import type { Content } from "./content";

export interface SendOptions {
  businessConnectionId?: string;
  threadId?: number;
  replyTo?: number;
  silent?: boolean;
}

export interface ConnectionInfo {
  ownerUserId: number;
  ownerChatId: number;
  canReply: boolean;
  isEnabled: boolean;
}

export type Reaction = "👍" | "👎";

/** Everything the relay needs from Telegram. Tests use a fake; production uses grammY. */
export interface TelegramPort {
  send(chatId: number, content: Content, options?: SendOptions): Promise<number>;
  editText(chatId: number, messageId: number, text: string, businessConnectionId?: string): Promise<void>;
  editCaption(chatId: number, messageId: number, caption: string, businessConnectionId?: string): Promise<void>;
  editMedia(chatId: number, messageId: number, content: Content, caption: string): Promise<void>;
  react(chatId: number, messageId: number, emoji: Reaction): Promise<void>;
  createTopic(chatId: number, name: string): Promise<number>;
  closeTopic(chatId: number, threadId: number): Promise<void>;
  reopenTopic(chatId: number, threadId: number): Promise<void>;
  deleteTopic(chatId: number, threadId: number): Promise<void>;
  pin(chatId: number, messageId: number): Promise<void>;
  getBusinessConnection(id: string): Promise<ConnectionInfo>;
  leaveChat(chatId: number): Promise<void>;
}

/** Telegram answered with an error. Any other thrown error means the outcome is unknown. */
export class TelegramError extends Error {
  constructor(
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`tg:${code} ${description}`);
    this.name = "TelegramError";
  }
}

export const isRateLimit = (e: unknown): e is TelegramError => e instanceof TelegramError && e.code === 429;
/** Telegram definitely did not perform the call. */
export const isRefusal = (e: unknown): e is TelegramError => e instanceof TelegramError && e.code < 500;
export const isThreadMissing = (e: unknown): boolean =>
  e instanceof TelegramError && /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(e.description);
export const isNotModified = (e: unknown): boolean =>
  e instanceof TelegramError && /not modified|TOPIC_NOT_MODIFIED/i.test(e.description);

/** A log-safe description. Unknown errors are reduced to their class name. */
export function describeError(e: unknown): string {
  if (e instanceof TelegramError || (e instanceof Error && e.name === "DbError")) return e.message.slice(0, 200);
  return e instanceof Error ? e.name : "unknown";
}
