import type { Content } from "../../src/telegram/content";
import type { ConnectionInfo, SendOptions, TelegramPort } from "../../src/telegram/port";

export interface Call {
  op: keyof TelegramPort;
  args: unknown[];
}

export interface Sent {
  chatId: number;
  content: Content;
  options: SendOptions;
  id: number;
}

/** Records every call. Queue an error with failNext() to simulate Telegram. */
export class FakeTelegram implements TelegramPort {
  calls: Call[] = [];
  sent: Sent[] = [];
  connection: ConnectionInfo = { ownerUserId: 111, ownerChatId: 111, canReply: true, isEnabled: true };
  private nextId = 1000;
  private failures = new Map<keyof TelegramPort, unknown[]>();

  failNext(op: keyof TelegramPort, error: unknown) {
    const queue = this.failures.get(op) ?? [];
    queue.push(error);
    this.failures.set(op, queue);
  }

  ops(op: keyof TelegramPort) {
    return this.calls.filter((c) => c.op === op).map((c) => c.args);
  }

  texts(chatId: number) {
    return this.sent.filter((s) => s.chatId === chatId).map((s) => s.content.text);
  }

  private async record(op: keyof TelegramPort, ...args: unknown[]) {
    this.calls.push({ op, args });
    const error = this.failures.get(op)?.shift();
    if (error) throw error;
  }

  async send(chatId: number, content: Content, options: SendOptions = {}) {
    await this.record("send", chatId, content, options);
    const id = ++this.nextId;
    this.sent.push({ chatId, content, options, id });
    return id;
  }
  async editText(chatId: number, messageId: number, text: string, businessConnectionId?: string) {
    await this.record("editText", chatId, messageId, text, businessConnectionId);
  }
  async editCaption(chatId: number, messageId: number, caption: string, businessConnectionId?: string) {
    await this.record("editCaption", chatId, messageId, caption, businessConnectionId);
  }
  async editMedia(chatId: number, messageId: number, content: Content, caption: string) {
    await this.record("editMedia", chatId, messageId, content, caption);
  }
  async react(chatId: number, messageId: number, emoji: "👍" | "👎") {
    await this.record("react", chatId, messageId, emoji);
  }
  async createTopic(chatId: number, name: string) {
    await this.record("createTopic", chatId, name);
    return ++this.nextId;
  }
  async closeTopic(chatId: number, threadId: number) {
    await this.record("closeTopic", chatId, threadId);
  }
  async reopenTopic(chatId: number, threadId: number) {
    await this.record("reopenTopic", chatId, threadId);
  }
  async deleteTopic(chatId: number, threadId: number) {
    await this.record("deleteTopic", chatId, threadId);
  }
  async pin(chatId: number, messageId: number) {
    await this.record("pin", chatId, messageId);
  }
  async getBusinessConnection(id: string) {
    await this.record("getBusinessConnection", id);
    return this.connection;
  }
  async leaveChat(chatId: number) {
    await this.record("leaveChat", chatId);
  }
}
