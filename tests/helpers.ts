// Shared test setup. Every test file wipes and rebuilds the test database.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!process.env.DATABASE_URL) throw new Error('set TEST_DATABASE_URL to run tests');

export async function freshDatabase() {
  const { pool } = await import('../src/server/db.js');
  const { migrate } = await import('../src/server/migrate.js');
  await pool.query('drop schema public cascade; create schema public; drop schema if exists app cascade;');
  await migrate();
  return pool;
}
