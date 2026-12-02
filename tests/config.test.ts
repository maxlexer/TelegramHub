import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config";

const env = {
  BOT_TOKEN: `999:${"A".repeat(35)}`,
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_0000000000000000",
  WEBHOOK_SECRET: "s".repeat(48),
  WEBHOOK_PATH_TOKEN: "p".repeat(48),
  TEAM_GROUP_ID: "-1001234567890",
  OWNER_USER_ID: "111",
  TEAM_USER_IDS: "*",
  ALLOWED_CUSTOMER_IDS: "555, 556",
};

describe("parseConfig", () => {
  it("reads a complete environment", () => {
    expect(parseConfig(env)).toMatchObject({ botId: 999, teamGroupId: -1001234567890, teamUserIds: "*", allowedCustomerIds: [555, 556] });
  });

  it.each(["", undefined, "everyone"])("fails closed when ALLOWED_CUSTOMER_IDS is %j", (value) => {
    expect(() => parseConfig({ ...env, ALLOWED_CUSTOMER_IDS: value })).toThrow(/ALLOWED_CUSTOMER_IDS/);
  });

  it("never echoes a secret in the error", () => {
    const secret = "short-secret-value";
    expect(() => parseConfig({ ...env, WEBHOOK_SECRET: secret })).toThrow(/WEBHOOK_SECRET/);
    try {
      parseConfig({ ...env, WEBHOOK_SECRET: secret });
    } catch (e) {
      expect(String(e)).not.toContain(secret);
    }
  });
});
