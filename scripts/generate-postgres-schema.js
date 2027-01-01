'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTableSql, createIndexSql, inspectSqliteDatabase } = require('./migrate-sqlite-to-postgres');

function idempotentCreateSql(sql) {
  if (/^CREATE TABLE /.test(sql)) return sql.replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS ');
  return sql.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX IF NOT EXISTS ');
}

function buildSchemaSql(Database, databases, { idempotent = false } = {}) {
  const statements = ['CREATE SCHEMA IF NOT EXISTS "tenant_template";'];
  for (const { file, schema } of databases) {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const tables = inspectSqliteDatabase(db);
      for (const table of tables) {
        const tableSql = createTableSql(schema, table.name, table.sql, table.columns);
        statements.push(`${idempotent ? idempotentCreateSql(tableSql) : tableSql};`);
        for (const index of table.indexes) {
          const indexSql = createIndexSql(schema, table.name, index);
          if (indexSql) statements.push(`${idempotent ? idempotentCreateSql(indexSql) : indexSql};`);
        }
      }
    } finally {
      db.close();
    }
  }
  return `${statements.join('\n')}\n`;
}

function withTemporaryAppDatabases(appDir, callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-postgres-schema-'));
  const env = {
    DB_PATH: process.env.DB_PATH,
    SAAS_DB_PATH: process.env.SAAS_DB_PATH,
    RAILWAY_VOLUME_MOUNT_PATH: process.env.RAILWAY_VOLUME_MOUNT_PATH
  };
  const files = {
    main: path.join(tempDir, 'tenant-template.sqlite'),
    control: path.join(tempDir, 'saas.sqlite')
  };

  process.env.DB_PATH = files.main;
  process.env.SAAS_DB_PATH = files.control;
  delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
  try {
    const dbm = require(path.join(appDir, 'db.js'));
    const saas = require(path.join(appDir, 'saas.js'));
    try {
      return callback(dbm, saas, files);
    } finally {
      dbm.closeTenantDb(dbm.DB_PATH);
      saas.sdb.close();
    }
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function generateSchema(appDir) {
  return withTemporaryAppDatabases(appDir, (_dbm, _saas, files) => {
    const Database = require('better-sqlite3');
    return buildSchemaSql(Database, [
      { file: files.control, schema: 'public' },
      { file: files.main, schema: 'tenant_template' }
    ]);
  });
}

function generateTenantTemplateSchema(appDir) {
  return withTemporaryAppDatabases(appDir, (_dbm, _saas, files) => {
    const Database = require('better-sqlite3');
    return buildSchemaSql(Database, [
      { file: files.main, schema: 'tenant_template' }
    ], { idempotent: true });
  });
}

function main(argv) {
  const appDir = path.resolve(__dirname, '..');
  const outputFlag = argv.indexOf('--output');
  if (outputFlag >= 0 && !argv[outputFlag + 1]) throw new Error('--output perlu diikuti path berkas.');
  const templateOnly = argv.includes('--tenant-template-only');
  const outputPath = outputFlag >= 0
    ? path.resolve(argv[outputFlag + 1])
    : path.join(appDir, 'migrations', 'postgres', templateOnly ? '001-tenant-template.sql' : '000-schema.sql');
  const sql = templateOnly ? generateTenantTemplateSchema(appDir) : generateSchema(appDir);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, sql, 'utf8');
  console.log(`Skema PostgreSQL ditulis ke ${path.relative(appDir, outputPath)}.`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`[postgres-schema] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  buildSchemaSql,
  withTemporaryAppDatabases,
  generateSchema,
  generateTenantTemplateSchema
};
