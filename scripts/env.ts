/** Reads a required value from .env (loaded by `tsx --env-file=.env`). */
export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
  return value;
}
