export type RpcClient = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

export interface Customer {
  id: string;
  business_connection_id: string;
  chat_id: number;
  first_name: string;
  last_name: string | null;
  username: string | null;
  language_code: string | null;
  thread_id: number | null;
  topic_state: "creating" | "open" | "closed";
  window_expires_at: number;
  created_at: number;
}

export interface Connection {
  id: string;
  owner_user_id: number;
  owner_chat_id: number;
  can_reply: boolean;
  is_enabled: boolean;
}

export type Direction = "in" | "out" | "owner_phone";
export type MessageStatus = "sending" | "sent" | "failed" | "dropped";

export interface StoredMessage {
  id: number;
  direction: Direction;
  customer_msg_id: number | null;
  group_msg_id: number | null;
  kind: string;
  text: string | null;
  file_id: string | null;
  status: MessageStatus;
}

export interface NewMessage {
  customer_id: string;
  direction: Direction;
  customer_msg_id: number;
  group_msg_id: number;
  sender_telegram_id: number;
  kind: string;
  text: string | null;
  file_id: string | null;
}

export interface UserProfile {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface InboundContext {
  customer: Customer;
  duplicate: boolean;
  reply_group_msg_id: number | null;
  flood: boolean;
  flood_alert: boolean;
}

export interface Job {
  update_id: number;
  payload: unknown;
  attempts: number;
}

/** {busy: true} = another invocation holds this chat right now. */
export type Claim = Job | { busy: true };

/** The only place that knows the database. Every method is one SQL function call. */
export class Repo {
  constructor(private readonly rpc: RpcClient) {}

  private async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return (await this.rpc(fn, args)) as T;
  }

  // Queue
  enqueueUpdate(updateId: number, chatKey: string, payload: object, now: number) {
    return this.call<boolean>("th_enqueue_update", { p_update_id: updateId, p_chat_key: chatKey, p_payload: payload, p_now: now });
  }
  claimNext(chatKey: string, now: number) {
    return this.call<Claim | null>("th_claim_next", { p_chat_key: chatKey, p_now: now });
  }
  /** attempts is the value the claim returned: a stale worker changes nothing. */
  async completeUpdate(updateId: number, attempts: number) {
    await this.call("th_complete_update", { p_update_id: updateId, p_attempts: attempts });
  }
  /** Returns {dead: false} and changes nothing when the claim is stale. */
  failUpdate(
    updateId: number, attempts: number, error: string, retryAt: number, countAttempt: boolean, maxAttempts: number,
  ) {
    return this.call<{ dead: boolean }>("th_fail_update", {
      p_update_id: updateId, p_attempts: attempts, p_error: error, p_retry_at: retryAt,
      p_count_attempt: countAttempt, p_max_attempts: maxAttempts,
    });
  }
  dueChatKeys(now: number, limit: number) {
    return this.call<string[]>("th_due_chat_keys", { p_now: now, p_limit: limit });
  }

  // Business connections
  getConnection(id: string) {
    return this.call<Connection | null>("th_get_connection", { p_id: id });
  }
  async upsertConnection(c: Connection, now: number) {
    await this.call("th_upsert_connection", {
      p_id: c.id, p_owner_user_id: c.owner_user_id, p_owner_chat_id: c.owner_chat_id,
      p_can_reply: c.can_reply, p_is_enabled: c.is_enabled, p_now: now,
    });
  }

  // Customers
  inboundContext(input: {
    groupId: number; connectionId: string; chatId: number; user: UserProfile; messageTs: number;
    customerMsgId: number; replyTo: number | null; floodLimit: number; now: number;
  }) {
    return this.call<InboundContext>("th_inbound_context", {
      p_group_id: input.groupId, p_connection_id: input.connectionId, p_chat_id: input.chatId,
      p_user: input.user, p_message_ts: input.messageTs, p_customer_msg_id: input.customerMsgId,
      p_reply_to: input.replyTo, p_flood_limit: input.floodLimit, p_now: input.now,
    });
  }
  findCustomerByChat(groupId: number, chatId: number) {
    return this.call<Customer | null>("th_find_customer_by_chat", { p_group_id: groupId, p_chat_id: chatId });
  }
  findCustomerByThread(groupId: number, threadId: number) {
    return this.call<Customer | null>("th_find_customer_by_thread", { p_group_id: groupId, p_thread_id: threadId });
  }
  async setTopic(customerId: string, threadId: number | null, state: Customer["topic_state"]) {
    await this.call("th_set_topic", { p_customer_id: customerId, p_thread_id: threadId, p_state: state });
  }
  async setInfoMessage(customerId: string, messageId: number) {
    await this.call("th_set_info_message", { p_customer_id: customerId, p_message_id: messageId });
  }
  expiredCustomers(groupId: number, now: number, limit: number) {
    return this.call<Customer[]>("th_expired_customers", { p_group_id: groupId, p_now: now, p_limit: limit });
  }
  markClosed(customerId: string, now: number) {
    return this.call<boolean>("th_mark_closed", { p_customer_id: customerId, p_now: now });
  }

  // Messages
  findByCustomerMsg(customerId: string, customerMsgId: number) {
    return this.call<StoredMessage | null>("th_find_by_customer_msg", { p_customer_id: customerId, p_customer_msg_id: customerMsgId });
  }
  findByGroupMsg(customerId: string, groupMsgId: number) {
    return this.call<StoredMessage | null>("th_find_by_group_msg", { p_customer_id: customerId, p_group_msg_id: groupMsgId });
  }
  async recordMessage(message: NewMessage, now: number) {
    await this.call("th_record_message", { p_message: message, p_now: now });
  }
  reserveOutbound(input: {
    customerId: string; groupMsgId: number; senderId: number; kind: string;
    text: string | null; fileId: string | null; now: number;
  }) {
    return this.call<{ state: "reserved" | "exists"; message: StoredMessage }>("th_reserve_outbound", {
      p_customer_id: input.customerId, p_group_msg_id: input.groupMsgId, p_sender_id: input.senderId,
      p_kind: input.kind, p_text: input.text, p_file_id: input.fileId, p_now: input.now,
    });
  }
  async finishOutbound(id: number, status: MessageStatus, customerMsgId: number | null, error: string | null) {
    await this.call("th_finish_outbound", { p_id: id, p_status: status, p_customer_msg_id: customerMsgId, p_error: error });
  }
  async releaseOutbound(id: number) {
    await this.call("th_release_outbound", { p_id: id });
  }
  async updateMessage(id: number, text: string | null, fileId: string | null) {
    await this.call("th_update_message", { p_id: id, p_text: text, p_file_id: fileId });
  }

  // Config and retention
  configGet(key: string) {
    return this.call<string | null>("th_config_get", { p_key: key });
  }
  configSetIfAbsent(key: string, value: string) {
    return this.call<string>("th_config_set_if_absent", { p_key: key, p_value: value });
  }
  async configDelete(key: string) {
    await this.call("th_config_delete", { p_key: key });
  }
  purge(now: number) {
    return this.call<{ messages: number; updates: number }>("th_purge", { p_now: now });
  }
}
