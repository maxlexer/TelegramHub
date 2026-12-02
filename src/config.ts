import { z } from "zod";

export interface Config {
  botToken: string;
  botId: number;
  supabaseUrl: string;
  supabaseKey: string;
  webhookSecret: string;
  webhookPathToken: string;
  teamGroupId: number;
  ownerUserId: number;
  /** "*" = any group member may reply. */
  teamUserIds: number[] | "*";
  /** "*" = live. A list = test mode: every other customer is ignored and never stored. */
  allowedCustomerIds: number[] | "*";
}

const idList = z
  .string()
  .trim()
  .regex(/^(\*|\d+(\s*,\s*\d+)*)$/, 'must be "*" or a comma-separated list of numeric ids')
  .transform((v) => (v === "*" ? ("*" as const) : v.split(",").map((s) => Number(s.trim()))));

const secretToken = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/, "must be 32-256 chars of A-Z a-z 0-9 _ -");

const EnvSchema = z.object({
  BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{30,}$/, "does not look like a bot token"),
  SUPABASE_URL: z.url({ protocol: /^https$/ }),
  SUPABASE_SECRET_KEY: z.string().min(20),
  WEBHOOK_SECRET: secretToken,
  WEBHOOK_PATH_TOKEN: secretToken,
  TEAM_GROUP_ID: z.string().regex(/^-100\d+$/, "must be a supergroup id starting with -100").transform(Number),
  OWNER_USER_ID: z.string().regex(/^\d+$/, "must be a numeric id").transform(Number),
  TEAM_USER_IDS: idList,
  // No default on purpose: a missing value must never mean "everyone".
  ALLOWED_CUSTOMER_IDS: idList,
});

export function parseConfig(env: unknown): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    // Names and rules only. Never echo values: they are secrets.
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration. ${problems.join("; ")}`);
  }
  const e = result.data;
  return {
    botToken: e.BOT_TOKEN,
    botId: Number(e.BOT_TOKEN.split(":")[0]),
    supabaseUrl: e.SUPABASE_URL,
    supabaseKey: e.SUPABASE_SECRET_KEY,
    webhookSecret: e.WEBHOOK_SECRET,
    webhookPathToken: e.WEBHOOK_PATH_TOKEN,
    teamGroupId: e.TEAM_GROUP_ID,
    ownerUserId: e.OWNER_USER_ID,
    teamUserIds: e.TEAM_USER_IDS,
    allowedCustomerIds: e.ALLOWED_CUSTOMER_IDS,
  };
}
