import { createClient } from "@supabase/supabase-js";
import type { RpcClient } from "./repo";

export class DbError extends Error {
  constructor(fn: string, code: string) {
    super(`db:${fn} ${code}`);
    this.name = "DbError";
  }
}

export function supabaseRpc(url: string, secretKey: string): RpcClient {
  const client = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    // The code only: database messages can quote row values.
    if (error) throw new DbError(fn, error.code || "request-failed");
    return data;
  };
}
