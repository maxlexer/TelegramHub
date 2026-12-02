import type { Customer } from "../db/repo";
import { clip, textContent, type Content } from "../telegram/content";
import { describeError, isNotModified, isThreadMissing } from "../telegram/port";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";

export function displayName(c: Customer): string {
  return [c.first_name, c.last_name].filter(Boolean).join(" ");
}

export function topicName(c: Customer): string {
  return clip(c.username ? `${displayName(c)} (@${c.username})` : displayName(c), 128);
}

export function topicLink(groupId: number, threadId: number): string {
  return `https://t.me/c/${String(groupId).replace(/^-100/, "")}/${threadId}`;
}

export function infoCard(c: Customer): string {
  const seen = new Date(c.created_at * 1000).toISOString().slice(0, 16).replace("T", " ");
  return [
    `👤 ${topicName(c)}`,
    `ID: ${c.chat_id}`,
    `Language: ${c.language_code ?? "unknown"}`,
    `First seen: ${seen} UTC`,
  ].join("\n");
}

/** Pin and alert are extras: failing them must not stop the customer's message. */
async function announce(customer: Customer, threadId: number, deps: Deps): Promise<void> {
  const { config, repo, tg, log } = deps;
  try {
    const card = await tg.send(config.teamGroupId, textContent(infoCard(customer)), { threadId });
    await repo.setInfoMessage(customer.id, card);
    await tg.pin(config.teamGroupId, card);
  } catch (e) {
    log("warn", "info_card_failed", { customer_id: customer.id, error: describeError(e) });
  }
  await alertInternal(`🆕 New customer: ${topicName(customer)}\n${topicLink(config.teamGroupId, threadId)}`, deps);
}

async function createTopic(customer: Customer, deps: Deps): Promise<number> {
  const { config, repo, tg } = deps;
  const threadId = await tg.createTopic(config.teamGroupId, topicName(customer));
  await repo.setTopic(customer.id, threadId, "open");
  customer.thread_id = threadId;
  customer.topic_state = "open";
  await announce(customer, threadId, deps);
  return threadId;
}

/** Returns an open topic for the customer, creating or reopening as needed. */
export async function ensureOpenTopic(customer: Customer, deps: Deps): Promise<number> {
  const { config, repo, tg } = deps;
  const threadId = customer.thread_id;
  if (threadId === null) return createTopic(customer, deps);
  if (customer.topic_state === "closed") {
    try {
      await tg.reopenTopic(config.teamGroupId, threadId);
    } catch (e) {
      if (isThreadMissing(e)) return createTopic(customer, deps);
      if (!isNotModified(e)) throw e;
    }
    await repo.setTopic(customer.id, threadId, "open");
    customer.topic_state = "open";
  }
  return threadId;
}

/** Sends into the customer's topic, rebuilding it once if someone deleted it. */
export async function sendToTopic(customer: Customer, content: Content, replyTo: number | null, deps: Deps): Promise<number> {
  const { config, tg } = deps;
  const send = async (reply: number | null) => {
    const threadId = await ensureOpenTopic(customer, deps);
    return tg.send(config.teamGroupId, content, { threadId, replyTo: reply ?? undefined });
  };
  try {
    return await send(replyTo);
  } catch (e) {
    if (!isThreadMissing(e)) throw e;
    customer.thread_id = null;
    return send(null);
  }
}
