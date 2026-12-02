import { textContent } from "../telegram/content";
import { describeError, isThreadMissing } from "../telegram/port";
import type { Deps } from "./deps";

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
export async function alertInternal(text: string, deps: Deps): Promise<void> {
  const { config, repo, tg, log } = deps;
  const send = async () => tg.send(config.teamGroupId, textContent(text), { threadId: await internalThreadId(deps) });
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
