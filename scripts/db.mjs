import { Client } from 'pg';

export async function database(connectionString, work) {
  if (!connectionString) throw new Error('Missing PostgreSQL connection configuration');
  const client = new Client({ connectionString, connectionTimeoutMillis: 4000 });
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end();
  }
}

export async function transaction(db, work) {
  await db.query('BEGIN');
  try {
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
