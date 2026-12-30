import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import mountPostgresService from '../postgres-service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = await fs.readFile(path.join(root, 'migrations', 'postgres', '000-schema.sql'), 'utf8');

function createPool(engine) {
  const client = {
    query: (text, values) => engine.query(text, values),
    release() {}
  };
  return {
    query: (text, values) => engine.query(text, values),
    async connect() { return client; },
    async end() { await engine.close(); }
  };
}

test('PostgreSQL schema and tenant query/transaction semantics work end-to-end', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const db = postgresAdapter.createPostgresDatabase(createPool(engine));

  try {
    const tableCount = await engine.query(
      "SELECT count(*)::integer AS count FROM pg_catalog.pg_tables WHERE schemaname='tenant_template'"
    );
    assert.equal(tableCount.rows[0].count, 42);

    await db.withSchema('tenant_template', async () => {
      const scalar = await db.query('SELECT IFNULL(?, 7) AS value', [null]);
      assert.equal(scalar.rows[0].value, 7);

      const inserted = await db.query(
        'INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)',
        ['adapter-check', 'first']
      );
      assert.equal(inserted.rowCount, 1);
      const ignored = await db.query(
        'INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)',
        ['adapter-check', 'duplicate']
      );
      assert.equal(ignored.rowCount, 0);

      await db.transaction(async () => {
        await db.query('INSERT INTO settings(key,value) VALUES (?,?)', ['outer', 'kept']);
        await assert.rejects(db.transaction(async () => {
          await db.query('INSERT INTO settings(key,value) VALUES (?,?)', ['inner', 'rolled-back']);
          throw new Error('rollback savepoint');
        }), /rollback savepoint/);
      });

      await assert.rejects(db.transaction(async () => {
        await db.query('INSERT INTO settings(key,value) VALUES (?,?)', ['outer-rollback', 'discarded']);
        throw new Error('rollback transaction');
      }), /rollback transaction/);
    });

    const tenantSchema = await db.createTenantSchema(401);
    assert.equal(tenantSchema, 'tenant_401');
    await db.withSchema(tenantSchema, async () => {
      const before = await db.query('SELECT COUNT(*)::integer AS count FROM settings');
      assert.equal(before.rows[0].count, 0);
      await db.query('INSERT INTO settings(key,value) VALUES (?,?)', ['isolated', 'tenant']);
    });

    await db.withSchema('tenant_template', async () => {
      const rows = await db.query('SELECT key,value FROM settings ORDER BY key');
      assert.deepEqual(rows.rows, [
        { key: 'adapter-check', value: 'first' },
        { key: 'outer', value: 'kept' }
      ]);
    });
    await db.withSchema(tenantSchema, async () => {
      const rows = await db.query('SELECT key,value FROM settings');
      assert.deepEqual(rows.rows, [{ key: 'isolated', value: 'tenant' }]);
    });
  } finally {
    await db.close();
  }
});

test('Super Admin health service probes PostgreSQL through the application adapter', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  let route;
  mountPostgresService({
    get(path, handler, options) {
      assert.equal(path, '/api/super/postgres/health');
      assert.deepEqual(options, { saas: true });
      route = handler;
    },
    guardSuper() { return true; },
    json(_res, status, body) { _res.status = status; _res.body = body; },
    fail(_res, status, message) { _res.status = status; _res.body = { ok: false, error: message }; },
    postgres
  });

  const res = {};
  try {
    await route({}, res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      ok: true,
      connected: true,
      tenant_template_ready: true,
      tenant_template_tables: 42
    });
  } finally {
    await postgres.close();
  }
});
