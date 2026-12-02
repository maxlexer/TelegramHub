import type { Config } from "../config";
import type { Repo } from "../db/repo";
import type { Logger } from "../log";
import type { TelegramPort } from "../telegram/port";

export interface Deps {
  config: Config;
  repo: Repo;
  tg: TelegramPort;
  log: Logger;
  /** Unix seconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
