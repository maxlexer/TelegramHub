import { DRAIN_LIMIT, drainChat } from "../queue/drain";
import { UPDATE_RESERVE } from "../relay/budget";
import type { Deps } from "../relay/deps";
import { closeExpired } from "./close-expired";

export async function retryDue(deps: Deps): Promise<void> {
  let left = DRAIN_LIMIT;
  for (const key of await deps.repo.dueChatKeys(deps.now(), left)) {
    // Several new customers in one run would otherwise exceed the subrequest limit.
    if (left <= 0 || deps.budget.remaining() < UPDATE_RESERVE) break;
    left -= Math.max(1, await drainChat(key, deps, { limit: left, busyWaits: 0 }));
  }
}

/**
 * Runs every minute. The two jobs alternate so each gets the full subrequest
 * budget: closing every 5th minute, retries the other four.
 */
export async function runScheduled(scheduledTimeMs: number, deps: Deps): Promise<void> {
  const time = new Date(scheduledTimeMs);
  const minute = time.getUTCMinutes();
  if (minute % 5 === 0) await closeExpired(deps);
  else await retryDue(deps);
  // Once a day, 20:01 UTC (03:01 in Cambodia).
  if (time.getUTCHours() === 20 && minute === 1) {
    const removed = await deps.repo.purge(deps.now());
    deps.log("info", "purged", removed);
  }
}
