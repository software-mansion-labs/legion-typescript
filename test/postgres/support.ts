import pg from "pg";

const HOST = process.env.POSTGRES_HOST ?? "localhost";
const PORT = Number(process.env.POSTGRES_PORT ?? 5432);
const USER = process.env.POSTGRES_USER ?? "postgres";
const PASSWORD = process.env.POSTGRES_PASSWORD ?? "postgres";
export const DATABASE = process.env.POSTGRES_DB ?? "legion_typescript_test";

const connection = {
  host: HOST,
  port: PORT,
  user: USER,
  password: PASSWORD,
  connectionTimeoutMillis: 2_000,
};

/**
 * A pool on the test database, created on first use, or `undefined` when no
 * development Postgres answers on this machine - the tests that need one are
 * then skipped, loudly, or fail with LEGION_REQUIRE_POSTGRES=1, as in CI.
 */
export async function testPool(): Promise<pg.Pool | undefined> {
  const admin = new pg.Client({ ...connection, database: "postgres" });
  try {
    await admin.connect();
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DATABASE]);
    if (existing.rowCount === 0) {
      // Another test file may be creating it at the same moment.
      await admin.query(`CREATE DATABASE ${DATABASE}`).catch((error: { code?: string }) => {
        if (error.code !== "42P04" && error.code !== "23505") throw error;
      });
    }
  } catch (error) {
    if (process.env.LEGION_REQUIRE_POSTGRES === "1") throw error;
    console.warn(
      `Postgres tests skipped: no database reachable at ${HOST}:${PORT} (${String(error)})`,
    );
    return undefined;
  } finally {
    await admin.end().catch(() => {});
  }
  return new pg.Pool({ ...connection, database: DATABASE, max: 30 });
}

/** Another pool on the test database, as a second process would have. */
export function otherPool(max: number, applicationName?: string): pg.Pool {
  return new pg.Pool({
    ...connection,
    database: DATABASE,
    max,
    ...(applicationName ? { application_name: applicationName } : {}),
  });
}

export function listener(): pg.Client {
  return new pg.Client({ ...connection, database: DATABASE });
}

export function uniqueTable(): string {
  return `legion_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
