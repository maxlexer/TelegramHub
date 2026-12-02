export type LogFields = Record<string, string | number | boolean | null | undefined>;
export type Logger = (level: "info" | "warn" | "error", event: string, fields?: LogFields) => void;

/** Structured logs: ids, kinds, statuses and error codes only. Never message text or tokens. */
export const consoleLogger: Logger = (level, event, fields) => {
  console[level](JSON.stringify({ level, event, ...fields }));
};
