import type { Customer } from "../db/repo";
import { clip, textContent, type Content } from "../telegram/content";
import { describeError, isNotModified, isRateLimit, isRefusal, isThreadMissing } from "../telegram/port";
import type { Deps } from "./deps";
import { alertInternal, sendWithMention } from "./internal";

export function displayName(c: Customer): string {
  return [c.first_name, c.last_name].filter(Boolean).join(" ");
}

export function topicName(c: Customer): string {
  return clip(c.username ? `${displayName(c)} (@${c.username})` : displayName(c), 128);
}

export function topicLink(groupId: number, threadId: number): string {
  return `https://t.me/c/${String(groupId).replace(/^-100/, "")}/${threadId}`;
}

/**
 * `prefix` + the customer's name + `suffix`, with the name tappable so the team can open
 * the profile even when the customer has no username. Only the name is linked, never the
 * "(@username)" part, so the two links do not overlap.
 */
export function withCustomerMention(prefix: string, c: Customer, suffix: string): Content {
  const shown = topicName(c);
  const content = textContent(`${prefix}${shown}${suffix}`);
  // In a private (business) chat the chat id is the customer's user id.
  return { ...content, mention: { offset: prefix.length, length: Math.min(displayName(c).length, shown.length), userId: c.chat_id } };
}

export function infoCard(c: Customer): Content {
  const seen = new Date(c.created_at * 1000).toISOString().slice(0, 16).replace("T", " ");
  const details = [
    `ID: ${c.chat_id}`,
    `Language: ${c.language_code ?? "unknown"}`,
    `First seen: ${seen} UTC`,
  ].join("\n");
  return withCustomerMention("👤 ", c, `\n${details}`);
}

/** Pin and alert are extras: failing them must not stop the customer's message. */
async function announce(customer: Customer, threadId: number, deps: Deps): Promise<void> {
  const { config, repo, tg, log } = deps;
  try {
    const card = await sendWithMention(config.teamGroupId, infoCard(customer), { threadId }, deps);
    await repo.setInfoMessage(customer.id, card);
    await tg.pin(config.teamGroupId, card);
  } catch (e) {
    log("warn", "info_card_failed", { customer_id: customer.id, error: describeError(e) });
  }
  await alertInternal(withCustomerMention("🆕 New customer: ", customer, `\n${topicLink(config.teamGroupId, threadId)}`), deps);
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

/**
 * Runs a mirror-only call (owner-phone copy, edit, note) on the customer queue.
 * A deleted topic or a definite refusal is final: retrying would hold up the
 * customer's later messages, and the owner's own Telegram still has the original.
 * A deleted topic is forgotten so the next customer message builds a new one.
 * Rate limits, server errors and unknown outcomes still throw so the queue retries.
 * Returns false when the call was dropped.
 */
export async function mirrorOrDrop(customer: Customer, deps: Deps, call: () => Promise<unknown>): Promise<boolean> {
  try {
    await call();
    return true;
  } catch (e) {
    if (isThreadMissing(e)) {
      await deps.repo.setTopic(customer.id, null, "creating");
      customer.thread_id = null;
      deps.log("warn", "topic_forgotten", { customer_id: customer.id, error: describeError(e) });
      return false;
    }
    if (isRefusal(e) && !isRateLimit(e)) {
      deps.log("warn", "mirror_dropped", { customer_id: customer.id, error: describeError(e) });
      return false;
    }
    throw e;
  }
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
