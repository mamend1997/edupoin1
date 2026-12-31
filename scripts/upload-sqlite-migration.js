'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const CONTROL_FILE = 'saas.sqlite';
const STORED_DATA_PREFIX = 'data/incoming/';
const ENDPOINT_PATH = '/api/internal/sqlite-migration/upload';

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function sourcesFromControl(sourceDir, DatabaseCtor = Database) {
  const controlPath = path.join(sourceDir, CONTROL_FILE);
  const db = new DatabaseCtor(controlPath, { readonly: true, fileMustExist: true });
  try {
    const hasTenants = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenants'"
    ).get();
    if (!hasTenants) throw new Error('Tabel tenants tidak ditemukan pada saas.sqlite.');

    const sources = [{ key: CONTROL_FILE, source: controlPath }];
    const keys = new Set([CONTROL_FILE]);
    for (const tenant of db.prepare('SELECT id, db_file FROM tenants ORDER BY id').all()) {
      if (!Number.isSafeInteger(Number(tenant.id)) || Number(tenant.id) < 1) {
        throw new Error('Ditemukan ID tenant yang tidak valid pada saas.sqlite.');
      }
      const storedPath = String(tenant.db_file || '').replace(/\\/g, '/');
      if (!storedPath.startsWith(STORED_DATA_PREFIX)) {
        throw new Error(`Path database tenant ${tenant.id} tidak berada di data/incoming.`);
      }
      const relative = storedPath.slice(STORED_DATA_PREFIX.length);
      if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..')
        || !/\.sqlite$/i.test(relative)) {
        throw new Error(`Path database tenant ${tenant.id} tidak valid.`);
      }
      const source = path.resolve(sourceDir, ...relative.split('/'));
      const key = `incoming/${relative}`;
      if (!isWithin(sourceDir, source) || keys.has(key)) {
        throw new Error(`Path database tenant ${tenant.id} duplikat atau tidak valid.`);
      }
      if (!fs.existsSync(source)) throw new Error(`Database tenant ${tenant.id} tidak ditemukan.`);
      keys.add(key);
      sources.push({ key, source });
    }
    return sources;
  } finally {
    db.close();
  }
}

async function createSnapshot(source, target, DatabaseCtor = Database) {
  const db = new DatabaseCtor(source, { readonly: true, fileMustExist: true });
  try {
    await db.backup(target);
  } finally {
    db.close();
  }
}

async function uploadMigration({
  sourceDir,
  baseUrl,
  token,
  fetchImpl = fetch,
  log = console.log
}) {
  if (!sourceDir || !baseUrl || !token) {
    throw new Error('SQLITE_SOURCE_DIR, MIGRATION_UPLOAD_URL, dan MIGRATION_UPLOAD_TOKEN wajib diatur.');
  }
  if (String(token).length < 32) throw new Error('MIGRATION_UPLOAD_TOKEN harus berisi minimal 32 karakter.');

  const endpoint = new URL(baseUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash) {
    throw new Error('MIGRATION_UPLOAD_URL harus berupa URL HTTP(S) tanpa kredensial atau query.');
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}${ENDPOINT_PATH}`;

  const root = path.resolve(sourceDir);
  const sources = sourcesFromControl(root);
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'edupoin-sqlite-upload-'));
  try {
    let result;
    for (const source of sources) {
      const snapshot = path.join(tempDir, ...source.key.split('/'));
      await fs.promises.mkdir(path.dirname(snapshot), { recursive: true });
      await createSnapshot(source.source, snapshot);
      const bytes = await fs.promises.readFile(snapshot);
      const uploadUrl = new URL(endpoint);
      uploadUrl.searchParams.set('file', source.key);
      const response = await fetchImpl(uploadUrl, {
        method: 'POST',
        headers: {
          'x-migration-token': String(token),
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length)
        },
        body: bytes,
        signal: AbortSignal.timeout(120_000)
      });
      const text = await response.text();
      try {
        result = JSON.parse(text);
      } catch {
        throw new Error(`Respons upload ${source.key} bukan JSON (HTTP ${response.status}).`);
      }
      if (!response.ok) {
        throw new Error(`Upload ${source.key} gagal (HTTP ${response.status}): ${result.error || 'kesalahan server'}`);
      }
      log(`${source.key}: HTTP ${response.status}`);
    }
    return result;
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const sourceDir = path.resolve(process.env.SQLITE_SOURCE_DIR || path.resolve(process.cwd(), '..', 'database', 'incoming'));
  const result = await uploadMigration({
    sourceDir,
    baseUrl: process.env.MIGRATION_UPLOAD_URL,
    token: process.env.MIGRATION_UPLOAD_TOKEN
  });
  logResult(result);
}

function logResult(result) {
  if (!result || result.ok !== true) throw new Error(result && result.error || 'Migrasi tidak berhasil.');
  if (!Number.isSafeInteger(result.databases) || !Number.isSafeInteger(result.tables)
    || !result.dry_run || result.databases !== result.dry_run.databases
    || result.tables !== result.dry_run.tables) {
    throw new Error('Server belum menyelesaikan impor seluruh database yang terdaftar.');
  }
  console.log(`Migrasi selesai: ${result.databases} database, ${result.tables} tabel.`);
  console.log(`Dry-run: ${result.dry_run.databases} database, ${result.dry_run.tables} tabel.`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[sqlite-postgres-upload] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { sourcesFromControl, createSnapshot, uploadMigration, logResult };
