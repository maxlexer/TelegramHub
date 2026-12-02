import type { Config } from "../config";
import type { Repo } from "../db/repo";
import type { Logger } from "../log";
import type { TelegramPort } from "../telegram/port";
import type { Budget } from "./budget";

export interface Deps {
  config: Config;
  repo: Repo;
  tg: TelegramPort;
  log: Logger;
  /** Unix seconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** This invocation's subrequests. `repo` and `tg` spend from it. */
  budget: Budget;
}
