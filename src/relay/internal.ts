import { textContent, type Content } from "../telegram/content";
import { describeError, isRateLimit, isRefusal, isThreadMissing, type SendOptions } from "../telegram/port";
import type { Deps } from "./deps";

/**
 * Sends, and if Telegram refuses a message that carries a mention, sends it again as plain text.
 * A mention by id is not guaranteed (the customer wrote to the owner, not to the bot, and may
 * restrict linking to their account), and a lost info card costs more than a lost link.
 */
export async function sendWithMention(chatId: number, content: Content, options: SendOptions, deps: Deps): Promise<number> {
  try {
    return await deps.tg.send(chatId, content, options);
  } catch (e) {
    if (!content.mention || !isRefusal(e) || isRateLimit(e) || isThreadMissing(e)) throw e;
    deps.log("warn", "mention_dropped", { error: describeError(e) });
    return deps.tg.send(chatId, { ...content, mention: undefined }, options);
  }
}

export const INTERNAL_TOPIC_NAME = "Internal";
export const internalKey = (groupId: number) => `internal_thread_id:${groupId}`;

export async function internalThreadId(deps: Deps): Promise<number> {
  const { config, repo, tg } = deps;
  const key = internalKey(config.teamGroupId);
  const stored = await repo.configGet(key);
  if (stored) return Number(stored);

  const created = await tg.createTopic(config.teamGroupId, INTERNAL_TOPIC_NAME);
  const winner = Number(await repo.configSetIfAbsent(key, String(created)));
  // Someone else created it first: remove ours.
  if (winner !== created) await tg.deleteTopic(config.teamGroupId, created).catch(() => {});
  return winner;
}

/** Best effort: an alert that fails is logged, never allowed to break message relay. */
export async function alertInternal(message: string | Content, deps: Deps): Promise<void> {
  const { config, repo, log } = deps;
  const content = typeof message === "string" ? textContent(message) : message;
  const send = async () => sendWithMention(config.teamGroupId, content, { threadId: await internalThreadId(deps) }, deps);
  try {
    try {
      await send();
    } catch (e) {
      if (!isThreadMissing(e)) throw e;
      await repo.configDelete(internalKey(config.teamGroupId));
      await send();
    }
  } catch (e) {
    log("error", "internal_alert_failed", { error: describeError(e) });
  }
}
