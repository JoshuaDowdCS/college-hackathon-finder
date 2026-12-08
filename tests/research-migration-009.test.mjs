import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { database } from '../scripts/db.mjs';

const connection = process.env.FINDER_TEST_RESEARCH_URL;

test('research migration 009 attributes eligible legacy discovery records only', { skip: !connection }, async () => {
  await database(connection, async db => {
    const schema = `research_provenance_test_${process.pid}`;
    const quotedSchema = `"${schema}"`;
    const migration = (await readFile(new URL('../db/research/009.sql', import.meta.url), 'utf8'))
      .replaceAll('research.', `${quotedSchema}.`);
    await db.query(`CREATE SCHEMA ${quotedSchema}`);
    try {
      await db.query(`
        CREATE TABLE ${quotedSchema}.records (
          id text PRIMARY KEY,
          record_type text NOT NULL,
          status text NOT NULL,
          checked_at timestamptz NOT NULL
        );
        CREATE TABLE ${quotedSchema}.source_health (
          id text PRIMARY KEY,
          last_success timestamptz
        );
      `);
      await db.query(`INSERT INTO ${quotedSchema}.source_health(id,last_success)
        VALUES ('test-provider','2026-12-07T12:00:00Z')`);
      await db.query(`INSERT INTO ${quotedSchema}.records(id,record_type,status,checked_at) VALUES
        ('test-provider-old-event','lead','unresolved','2026-12-07T11:00:00Z'),
        ('manual-search-note','lead','unresolved','2026-12-07T11:00:00Z'),
        ('report-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','lead','pending','2026-12-07T11:00:00Z'),
        ('test-provider-after-refresh','lead','unresolved','2026-12-07T13:00:00Z'),
        ('test-provider-correction','correction','pending','2026-12-07T11:00:00Z')`);

      await db.query(migration);
      const { rows } = await db.query(`SELECT id, discovery_source_id FROM ${quotedSchema}.records ORDER BY id`);
      assert.deepEqual(rows, [
        { id: 'manual-search-note', discovery_source_id: null },
        { id: 'report-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', discovery_source_id: null },
        { id: 'test-provider-after-refresh', discovery_source_id: null },
        { id: 'test-provider-correction', discovery_source_id: null },
        { id: 'test-provider-old-event', discovery_source_id: 'test-provider' },
      ]);
    } finally {
      await db.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
    }
  });
});
