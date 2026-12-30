'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createPostgresDatabase, schemaForTenantId } = require('../postgres-db');

function fakePool() {
  const clients = [];
  const poolCalls = [];
  const pool = {
    async query(text, values) {
      poolCalls.push({ text, values });
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      const client = {
        calls: [],
        released: false,
        release(error) { this.released = true; this.releaseError = error; },
        async query(text, values) {
          this.calls.push({ text, values });
          if (text === 'FAIL') throw new Error('test query failure');
          if (text.includes('pg_catalog.pg_tables')) {
            return { rows: [{ tablename: 'users' }, { tablename: 'jadwal' }], rowCount: 2 };
          }
          return { rows: [], rowCount: 0 };
        }
      };
      clients.push(client);
      return client;
    },
    async end() {}
  };
  return { pool, clients, poolCalls };
}

test('validates tenant schema names before using them in SQL', () => {
  assert.equal(schemaForTenantId(22), 'tenant_22');
  for (const id of [0, -1, 1.5, 'abc', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => schemaForTenantId(id), /bilangan bulat positif/);
  }
});

test('scopes a checked-out connection to one schema and always resets it', async () => {
  const { pool, clients } = fakePool();
  const db = createPostgresDatabase(pool);

  await db.withSchema(schemaForTenantId(9), async () => {
    await db.query('SELECT tenant_data');
    assert.equal(clients[0].released, false);
  });

  assert.deepEqual(clients[0].calls.map(call => call.text), [
    'SET search_path TO "tenant_9"',
    'SELECT tenant_data',
    'RESET search_path'
  ]);
  assert.equal(clients[0].released, true);
});

test('translates SQLite parameters and scalar functions before sending service queries', async () => {
  const { pool, clients } = fakePool();
  const db = createPostgresDatabase(pool);

  await db.withSchema('tenant_6', () => db.query('SELECT IFNULL(?, 0) AS count', [null]));
  assert.deepEqual(clients[0].calls[1], {
    text: 'SELECT COALESCE($1, 0) AS count',
    values: [null]
  });
});

test('releases failed tenant work without leaking its schema', async () => {
  const { pool, clients } = fakePool();
  const db = createPostgresDatabase(pool);

  await assert.rejects(db.withSchema('tenant_2', () => db.query('FAIL')), /test query failure/);
  assert.equal(clients[0].calls.at(-1).text, 'RESET search_path');
  assert.equal(clients[0].released, true);
});

test('refuses schema switching inside an active tenant scope', async () => {
  const { pool } = fakePool();
  const db = createPostgresDatabase(pool);

  await db.withSchema('tenant_2', async () => {
    await assert.rejects(db.withSchema('tenant_3', async () => {}), /Tidak boleh mengganti schema/);
  });
});

test('supports top-level and nested savepoint transactions', async () => {
  const { pool, clients, poolCalls } = fakePool();
  const db = createPostgresDatabase(pool);

  await db.withSchema('tenant_4', async () => {
    await db.transaction(async () => {
      await db.query('SELECT outer');
      await db.transaction(async () => db.query('SELECT inner'));
    });
  });

  assert.deepEqual(
    clients[0].calls.map(call => call.text)
      .filter(text => /^(BEGIN|COMMIT)$/.test(text) || text.startsWith('SAVEPOINT ') || text.startsWith('RELEASE SAVEPOINT ')),
    ['BEGIN', 'SAVEPOINT stt_sp_1', 'RELEASE SAVEPOINT stt_sp_1', 'COMMIT']
  );
  assert.equal(poolCalls.length, 0);

  await assert.rejects(db.transaction(async () => { throw new Error('rollback expected'); }), /rollback expected/);
  assert.deepEqual(
    clients[1].calls.map(call => call.text).filter(text => /^(BEGIN|ROLLBACK|COMMIT)$/.test(text)),
    ['BEGIN', 'ROLLBACK']
  );
  assert.equal(clients[1].released, true);
});

test('provisions an isolated tenant schema by cloning the canonical template', async () => {
  const { pool, clients } = fakePool();
  const db = createPostgresDatabase(pool);

  const schema = await db.createTenantSchema(15);
  assert.equal(schema, 'tenant_15');
  assert.deepEqual(clients[0].calls.map(call => call.text), [
    'SET search_path TO "public"',
    'BEGIN',
    'CREATE SCHEMA "tenant_15"',
    'SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=$1 ORDER BY tablename',
    'CREATE TABLE "tenant_15"."users" (LIKE "tenant_template"."users" INCLUDING ALL)',
    'CREATE TABLE "tenant_15"."jadwal" (LIKE "tenant_template"."jadwal" INCLUDING ALL)',
    'COMMIT',
    'RESET search_path'
  ]);
});

test('marks a connection unusable when search_path cannot be reset', async () => {
  const clients = [];
  const pool = {
    async query() { return { rows: [], rowCount: 0 }; },
    async connect() {
      const client = {
        released: false,
        async query(text) {
          if (text === 'RESET search_path') throw new Error('reset failed');
          return { rows: [], rowCount: 0 };
        },
        release(error) { this.released = true; this.releaseError = error; }
      };
      clients.push(client);
      return client;
    }
  };
  const db = createPostgresDatabase(pool);

  await assert.rejects(db.withSchema('tenant_8', async () => {}), /reset failed/);
  assert.equal(clients[0].released, true);
  assert.ok(clients[0].releaseError);
});
