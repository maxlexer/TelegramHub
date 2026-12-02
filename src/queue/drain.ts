import type { Deps } from "../relay/deps";
import { alertInternal } from "../relay/internal";
import { describeError, isRateLimit } from "../telegram/port";
import { UpdateSchema } from "../telegram/schema";
import { dispatch } from "./dispatch";

export const MAX_ATTEMPTS = 5;
/**
 * Updates per invocation. The free plan allows 50 subrequests per invocation and
 * one update costs at most about 13, so 4 plus the waits below stays under it.
 */
export const DRAIN_LIMIT = 4;
/** A webhook that finds its chat busy waits and takes over, using its own budget. */
export const BUSY_WAITS = 4;
export const BUSY_WAIT_MS = 1500;
const BACKOFF_SECONDS = [15, 60, 120, 300];

const deadAlert = (updateId: number) =>
  `⚠️ A message could not be relayed after ${MAX_ATTEMPTS} tries (update ${updateId}). Check the Worker logs.`;

/**
 * Works through one chat's queue in order. Stops at the first failure so a
 * later message can never overtake an earlier one. Returns how many were claimed.
 */
export async function drainChat(
  chatKey: string,
  deps: Deps,
  { limit = DRAIN_LIMIT, busyWaits = BUSY_WAITS } = {},
): Promise<number> {
  const { repo, now, log, sleep } = deps;
  let claimed = 0;
  let waits = 0;
  while (claimed < limit) {
    const job = await repo.claimNext(chatKey, now());
    if (!job) break;
    if ("busy" in job) {
      if (waits++ >= busyWaits) break;
      await sleep(BUSY_WAIT_MS);
      continue;
    }
    claimed++;
    try {
      // More claims than attempts means the Worker keeps dying on this update.
      if (job.attempts > MAX_ATTEMPTS) throw new Error("abandoned");
      await dispatch(UpdateSchema.parse(job.payload), deps);
      await repo.completeUpdate(job.update_id, job.attempts);
    } catch (e) {
      const limited = isRateLimit(e);
      const delay = limited
        ? (e.retryAfter ?? 30) + 1
        : (BACKOFF_SECONDS[job.attempts - 1] ?? BACKOFF_SECONDS[BACKOFF_SECONDS.length - 1]!);
      const { dead } = await repo.failUpdate(
        job.update_id, job.attempts, describeError(e), now() + delay, !limited, MAX_ATTEMPTS,
      );
      log("error", "update_failed", { update_id: job.update_id, attempts: job.attempts, dead, error: describeError(e) });
      if (dead) {
        await alertInternal(deadAlert(job.update_id), deps);
        continue;
      }
      break;
    }
  }
  return claimed;
}
