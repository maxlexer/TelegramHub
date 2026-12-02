import { GrammyError, HttpError } from "grammy";
import { describeError } from "../src/telegram/port";

/** Reads a required value from .env (loaded by `tsx --env-file=.env`). */
export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
  return value;
}

/**
 * A safe one-line description for script output. HttpError wraps the request URL,
 * which contains the bot token, so only its name is shown.
 */
export function describeScriptError(e: unknown): string {
  if (e instanceof GrammyError) return `tg:${e.error_code} ${e.description}`;
  if (e instanceof HttpError) return e.name;
  if (e instanceof Error && e.name === "Error") return e.message;
  return describeError(e);
}
