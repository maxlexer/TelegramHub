import type { Deps } from "../relay/deps";
import { textContent } from "../telegram/content";
import { describeError, isNotModified, isRateLimit, isThreadMissing } from "../telegram/port";

export const CLOSE_NOTICE = "🔒 24 h window closed — topic reopens when the customer writes";
/** Up to 4 subrequests each (notice, close, mark, reopen); keeps one cron run under 50. */
export const CLOSE_BATCH = 12;
const CLOSE_COST = 4;

export async function closeExpired(deps: Deps): Promise<void> {
  const { config, repo, tg, now, log } = deps;
  const group = config.teamGroupId;
  for (const customer of await repo.expiredCustomers(group, now(), CLOSE_BATCH)) {
    if (deps.budget.remaining() < CLOSE_COST) break;
    const threadId = customer.thread_id!;
    try {
      await tg.send(group, textContent(CLOSE_NOTICE), { threadId, silent: true });
      await tg.closeTopic(group, threadId).catch((e) => {
        if (!isNotModified(e)) throw e;
      });
      // The customer may have written while we were closing.
      if (!(await repo.markClosed(customer.id, now()))) await tg.reopenTopic(group, threadId);
    } catch (e) {
      // A deleted topic is forgotten; the next customer message creates a new one.
      if (isThreadMissing(e)) await repo.setTopic(customer.id, null, "creating");
      else log("warn", "close_failed", { customer_id: customer.id, error: describeError(e) });
      if (isRateLimit(e)) break;
    }
  }
}
