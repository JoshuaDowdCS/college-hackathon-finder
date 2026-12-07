import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { database, transaction } from './db.mjs';

const kind = process.argv[2];
const variables = { catalog: 'CATALOG_OWNER_URL', research: 'RESEARCH_DATABASE_URL' };
if (!Object.hasOwn(variables, kind)) throw new Error('Usage: migrate.mjs catalog|research');
const directory = new URL(`../db/${kind}/`, import.meta.url);
await database(process.env[variables[kind]], db => transaction(db, async () => {
  const tracking = `public.hackathon_${kind}_migrations`;
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tracking]);
  await db.query(`CREATE TABLE IF NOT EXISTS ${tracking} (name text PRIMARY KEY, digest text NOT NULL)`);
  for (const name of (await readdir(directory)).filter(name => /^\d+\.sql$/.test(name)).sort()) {
    const sql = await readFile(new URL(name, directory), 'utf8');
    const digest = createHash('sha256').update(sql).digest('hex');
    const { rows: [applied] } = await db.query(`SELECT digest FROM ${tracking} WHERE name=$1`, [name]);
    if (!applied) {
      await db.query(sql);
      await db.query(`INSERT INTO ${tracking} VALUES ($1,$2)`, [name, digest]);
    } else if (applied.digest !== digest) {
      throw new Error(`Applied migration changed: ${name}`);
    }
  }
}));
