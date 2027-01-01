'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { translateSql } = require('./postgres-sql');

const SCHEMA_NAME = /^[a-z][a-z0-9_]{0,62}$/;

function schemaForTenantId(id) {
  const tenantId = Number(id);
  if (!Number.isSafeInteger(tenantId) || tenantId < 1) {
    throw new TypeError('ID tenant PostgreSQL harus bilangan bulat positif.');
  }
  return `tenant_${tenantId}`;
}

function quoteSchema(schema) {
  if (typeof schema !== 'string' || !SCHEMA_NAME.test(schema)) {
    throw new TypeError('Nama schema PostgreSQL tidak valid.');
  }
  return `"${schema}"`;
}

function quoteIdentifier(identifier) {
  if (typeof identifier !== 'string' || !identifier) {
    throw new TypeError('Identifier PostgreSQL tidak valid.');
  }
  return `"${identifier.replace(/"/g, '""')}"`;
}

function createPostgresDatabase(pool) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new TypeError('Pool PostgreSQL wajib menyediakan connect() dan query().');
  }

  const context = new AsyncLocalStorage();

  async function query(text, values) {
    const active = context.getStore();
    const translated = translateSql(text, values);
    return active
      ? active.client.query(translated.text, translated.values)
      : pool.query(translated.text, translated.values);
  }

  async function withSchema(schema, callback) {
    if (typeof callback !== 'function') throw new TypeError('Callback schema wajib berupa fungsi.');
    const quotedSchema = quoteSchema(schema);
    const active = context.getStore();

    if (active) {
      if (active.schema !== schema) {
        throw new Error('Tidak boleh mengganti schema di tengah konteks database aktif.');
      }
      return callback();
    }

    const client = await pool.connect();
    let discardClient = false;
    try {
      await client.query(`SET search_path TO ${quotedSchema}`);
      return await context.run({ client, schema, transactionDepth: 0, savepoint: 0 }, callback);
    } finally {
      try {
        await client.query('RESET search_path');
      } catch (error) {
        discardClient = true;
        throw error;
      } finally {
        client.release(discardClient ? new Error('Gagal mereset search_path PostgreSQL.') : undefined);
      }
    }
  }

  async function transaction(callback) {
    if (typeof callback !== 'function') throw new TypeError('Callback transaksi wajib berupa fungsi.');
    const active = context.getStore();

    if (active) {
      const nested = active.transactionDepth > 0;
      const savepoint = nested ? `stt_sp_${++active.savepoint}` : '';
      await active.client.query(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN');
      active.transactionDepth++;
      try {
        const result = await callback();
        await active.client.query(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        try {
          await active.client.query(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}` : 'ROLLBACK');
        } catch (_) {
          /* Keep the application error; the connection is reset on release. */
        }
        throw error;
      } finally {
        active.transactionDepth--;
      }
    }

    return withSchema('public', async () => transaction(callback));
  }

  async function createTenantSchema(tenantId) {
    const schema = schemaForTenantId(tenantId);
    const quotedSchema = quoteSchema(schema);
    const template = quoteSchema('tenant_template');
    return transaction(async () => {
      await query(`CREATE SCHEMA ${quotedSchema}`);
      const tables = await query(
        'SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=$1 ORDER BY tablename',
        ['tenant_template']
      );
      if (!tables.rows.length) throw new Error('Schema tenant_template belum memiliki tabel untuk provisioning.');
      for (const row of tables.rows) {
        const table = quoteIdentifier(row.tablename);
        await query(`CREATE TABLE ${quotedSchema}.${table} (LIKE ${template}.${table} INCLUDING ALL)`);
      }
      return schema;
    });
  }

  async function ensureTenantSchema(tenantId) {
    const schema = schemaForTenantId(tenantId);
    const quotedSchema = quoteSchema(schema);
    const template = quoteSchema('tenant_template');
    return transaction(async () => {
      await query(`CREATE SCHEMA IF NOT EXISTS ${quotedSchema}`);
      const tables = await query(
        'SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=$1 ORDER BY tablename',
        ['tenant_template']
      );
      if (!tables.rows.length) throw new Error('Schema tenant_template belum memiliki tabel untuk provisioning.');
      for (const row of tables.rows) {
        const table = quoteIdentifier(row.tablename);
        await query(`CREATE TABLE IF NOT EXISTS ${quotedSchema}.${table} (LIKE ${template}.${table} INCLUDING ALL)`);
      }
      return schema;
    });
  }

  async function dropTenantSchema(tenantId) {
    const schema = schemaForTenantId(tenantId);
    return transaction(async () => {
      await query(`DROP SCHEMA IF EXISTS ${quoteSchema(schema)} CASCADE`);
      return schema;
    });
  }

  return Object.freeze({
    query,
    withSchema,
    transaction,
    createTenantSchema,
    ensureTenantSchema,
    dropTenantSchema,
    schemaForTenantId,
    close: () => pool.end()
  });
}

module.exports = { createPostgresDatabase, schemaForTenantId };
