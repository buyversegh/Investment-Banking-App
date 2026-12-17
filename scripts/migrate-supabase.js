import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const connectionString = process.env.SUPABASE_DB_URL;
if (!connectionString) {
  throw new Error("SUPABASE_DB_URL is required.");
}

const migrationsDirectory = path.resolve("supabase", "migrations");
const client = new pg.Client({
  connectionString,
  ssl: false
});

await client.connect();

try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const migrationFiles = (await fs.readdir(migrationsDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of migrationFiles) {
    const { rows } = await client.query(
      "SELECT 1 FROM public.schema_migrations WHERE name = $1",
      [name]
    );
    if (rows.length) {
      console.log(`Skipping ${name}: already applied`);
      continue;
    }

    const sql = await fs.readFile(path.join(migrationsDirectory, name), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query(
        "INSERT INTO public.schema_migrations (name) VALUES ($1)",
        [name]
      );
      await client.query("COMMIT");
      console.log(`Applied ${name}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
} finally {
  await client.end();
}
