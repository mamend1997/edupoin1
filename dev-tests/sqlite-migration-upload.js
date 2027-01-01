'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');
const {
  createMigrationUpload,
  resolveMigrationDatabaseUrl,
  MAX_SESSION_MS
} = require('../scripts/sqlite-migration-upload');

function response() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = JSON.parse(body); }
  };
}

function request(bytes, token) {
  const req = Readable.from([bytes]);
  req.headers = {
    'x-migration-token': token,
    'content-type': 'application/octet-stream',
    'content-length': String(bytes.length)
  };
  return req;
}

function sqliteFixture(file, sql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec(sql);
  db.close();
}

test('resolves an isolated migration database while preserving the app connection options', () => {
  const databaseUrl = 'postgres://user:password@db.example/app?sslmode=require';
  assert.equal(
    resolveMigrationDatabaseUrl({ databaseUrl, migrationDatabaseName: 'edupoin_migration' }),
    'postgres://user:password@db.example/edupoin_migration?sslmode=require'
  );
  assert.equal(
    resolveMigrationDatabaseUrl({
      databaseUrl,
      migrationDatabaseUrl: 'postgres://migration-target/db'
    }),
    'postgres://migration-target/db'
  );
  assert.equal(resolveMigrationDatabaseUrl({ databaseUrl }), databaseUrl);
  assert.throws(
    () => resolveMigrationDatabaseUrl({ databaseUrl, migrationDatabaseName: 'bad/name' }),
    /MIGRATION_DATABASE_NAME/
  );
});

test('accepts only referenced SQLite snapshots and migrates once after all tenants arrive', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-upload-test-'));
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-upload-source-'));
  const token = 'test-token-'.repeat(5);
  const sourceData = path.join(fixture, 'data');
  const controlFile = path.join(sourceData, 'saas.sqlite');
  const tenantFile = path.join(sourceData, 'incoming', 'tata-tertib.sqlite');
  const secondTenantFile = path.join(sourceData, 'incoming', 'sekolah', 'second.sqlite');
  sqliteFixture(controlFile, `
    CREATE TABLE tenants (id INTEGER PRIMARY KEY, db_file TEXT NOT NULL);
    INSERT INTO tenants(id, db_file) VALUES
      (1, 'data/incoming/tata-tertib.sqlite'),
      (2, 'data/incoming/sekolah/second.sqlite');
  `);
  sqliteFixture(tenantFile, `
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users(id, username) VALUES (1, 'school-admin');
  `);
  sqliteFixture(secondTenantFile, `
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users(id, username) VALUES (1, 'second-admin');
  `);

  let migrations = 0;
  let clock = Date.now();
  const upload = createMigrationUpload({
    token,
    databaseUrl: 'postgres://placeholder',
    baseDir,
    now: () => clock,
    schedule: () => ({ unref() {} }),
    cancel() {},
    migrate: async ({ databaseUrl }) => {
      migrations += 1;
      assert.equal(databaseUrl, 'postgres://placeholder');
      return { databases: 3, tables: 3 };
    }
  });

  try {
    let res = response();
    await upload.handle(request(fs.readFileSync(controlFile), 'wrong-token'), res, { file: 'saas.sqlite' });
    assert.equal(res.statusCode, 401);

    clock += MAX_SESSION_MS + 1;
    res = response();
    await upload.handle(request(Buffer.from('not a database'), token), res, { file: 'saas.sqlite' });
    assert.equal(res.statusCode, 422);

    res = response();
    await upload.handle(request(fs.readFileSync(controlFile), token), res, { file: 'saas.sqlite' });
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.body.waiting_for, [
      'incoming/tata-tertib.sqlite',
      'incoming/sekolah/second.sqlite'
    ]);

    res = response();
    await upload.handle(request(fs.readFileSync(tenantFile), token), res, { file: '../saas.sqlite' });
    assert.equal(res.statusCode, 400);

    res = response();
    await upload.handle(request(fs.readFileSync(tenantFile), token), res, { file: 'incoming/other.sqlite' });
    assert.equal(res.statusCode, 400);

    res = response();
    await upload.handle(request(fs.readFileSync(tenantFile), token), res, { file: 'incoming/tata-tertib.sqlite' });
    assert.equal(res.statusCode, 202);

    res = response();
    await upload.handle(
      request(fs.readFileSync(secondTenantFile), token),
      res,
      { file: 'incoming/sekolah/second.sqlite' }
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      ok: true,
      databases: 3,
      tables: 3,
      dry_run: { databases: 3, tables: 3 }
    });
    assert.equal(migrations, 1);

    res = response();
    await upload.handle(request(fs.readFileSync(controlFile), token), res, { file: 'saas.sqlite' });
    assert.equal(res.statusCode, 410);
    assert.equal(fs.existsSync(upload.workspace), false);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
