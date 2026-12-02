import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { Repo, type RpcClient } from "../../src/db/repo";

const MIGRATIONS = join(process.cwd(), "supabase", "migrations");

/** A real Postgres in memory, running the real migrations. */
export async function createTestDb() {
  const db = new PGlite();
  // Recreate what Supabase provides before the migrations run, including its
  // default grants (which the migration must then take back).
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  for (const file of readdirSync(MIGRATIONS).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  const rpc: RpcClient = async (fn, args) => {
    const names = Object.keys(args);
    const params = names.map((name, i) => `${name} => $${i + 1}`).join(", ");
    const values = names.map((name) => {
      const v = args[name];
      return v !== null && typeof v === "object" ? JSON.stringify(v) : (v ?? null);
    });
    const result = await db.query<{ r: unknown }>(`select public.${fn}(${params}) as r`, values);
    return result.rows[0]?.r ?? null;
  };
  const reset = async () => {
    await db.exec(
      "truncate public.th_messages, public.th_customers, public.th_inbound_updates, public.th_business_connections, public.th_app_config restart identity",
    );
  };
  return { db, rpc, repo: new Repo(rpc), reset };
}

export type TestDb = Awaited<ReturnType<typeof createTestDb>>;
