'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const test = require('node:test');
const { uploadMigration } = require('../scripts/upload-sqlite-migration');

function sqliteFixture(file, sql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec(sql);
  db.close();
}

test('uploads WAL-consistent snapshots listed by the local control plane', async () => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-sender-source-'));
  const controlFile = path.join(sourceDir, 'saas.sqlite');
  const tenantFile = path.join(sourceDir, 'school.sqlite');
  sqliteFixture(controlFile, `
    CREATE TABLE tenants (id INTEGER PRIMARY KEY, db_file TEXT NOT NULL);
    INSERT INTO tenants(id, db_file) VALUES (8, 'data/incoming/school.sqlite');
  `);
  sqliteFixture(tenantFile, `
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users(id, username) VALUES (1, 'school-admin');
  `);
  const tenantWriter = new Database(tenantFile);
  tenantWriter.pragma('journal_mode = WAL');
  tenantWriter.prepare('INSERT INTO users(id, username) VALUES (2, ?)').run('wal-admin');

  const uploads = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    assert.equal(req.headers['x-migration-token'], 'test-upload-token-'.repeat(3));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    uploads.push({ file: url.searchParams.get('file'), bytes: Buffer.concat(chunks) });
    const final = uploads.length === 2;
    res.statusCode = final ? 200 : 202;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(final
      ? { ok: true, databases: 2, tables: 2, dry_run: { databases: 2, tables: 2 } }
      : { ok: true, received: 'saas.sqlite', waiting_for: ['incoming/school.sqlite'] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    const result = await uploadMigration({
      sourceDir,
      baseUrl: `http://127.0.0.1:${address.port}`,
      token: 'test-upload-token-'.repeat(3),
      log() {}
    });
    assert.equal(result.ok, true);
    assert.deepEqual(uploads.map(upload => upload.file), ['saas.sqlite', 'incoming/school.sqlite']);

    for (const [index, upload] of uploads.entries()) {
      const file = path.join(sourceDir, `uploaded-${index}.sqlite`);
      fs.writeFileSync(file, upload.bytes);
      const db = new Database(file, { readonly: true });
      try {
        assert.equal(db.pragma('integrity_check')[0].integrity_check, 'ok');
        if (index === 1) {
          assert.deepEqual(
            db.prepare('SELECT username FROM users ORDER BY id').all().map(row => row.username),
            ['school-admin', 'wal-admin']
          );
        }
      } finally {
        db.close();
        fs.rmSync(file, { force: true });
      }
    }
  } finally {
    tenantWriter.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(sourceDir, { recursive: true, force: true });
  }
});

test('rejects database paths outside data/incoming', () => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-sender-invalid-'));
  const controlFile = path.join(sourceDir, 'saas.sqlite');
  sqliteFixture(controlFile, `
    CREATE TABLE tenants (id INTEGER PRIMARY KEY, db_file TEXT NOT NULL);
    INSERT INTO tenants(id, db_file) VALUES (8, 'data/incoming/../outside.sqlite');
  `);
  try {
    assert.throws(
      () => require('../scripts/upload-sqlite-migration').sourcesFromControl(sourceDir),
      /Path database tenant 8 tidak valid/
    );
  } finally {
    fs.rmSync(sourceDir, { recursive: true, force: true });
  }
});
