'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_SESSION_MS = 30 * 60 * 1000;
const TOKEN_HEADER = 'x-migration-token';

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function matchesToken(expected, actual) {
  if (!expected || typeof actual !== 'string') return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function uploadFileKey(value) {
  const file = String(value || '').replace(/\\/g, '/');
  if (!file || file.startsWith('/') || /^[a-z]:/i.test(file)
    || file.split('/').some(part => !part || part === '.' || part === '..')
    || !/\.sqlite$/i.test(file)) return '';
  return file;
}

function resolveMigrationDatabaseUrl({
  databaseUrl = '',
  migrationDatabaseUrl = '',
  migrationDatabaseName = ''
} = {}) {
  const explicitUrl = String(migrationDatabaseUrl || '').trim();
  if (explicitUrl) return explicitUrl;

  const name = String(migrationDatabaseName || '').trim();
  if (!name) return String(databaseUrl || '');
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) {
    throw new Error('MIGRATION_DATABASE_NAME tidak valid.');
  }
  if (!databaseUrl) return '';

  const url = new URL(String(databaseUrl));
  url.pathname = `/${name}`;
  return url.toString();
}

function expectedFiles(controlFile, workspace, dataDir) {
  const Database = require('better-sqlite3');
  const db = new Database(controlFile, { readonly: true, fileMustExist: true });
  try {
    const hasTenants = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenants'"
    ).get();
    if (!hasTenants) throw new Error('Tabel tenants tidak ditemukan pada control plane.');

    const files = new Set(['saas.sqlite']);
    for (const tenant of db.prepare('SELECT id, db_file FROM tenants ORDER BY id').all()) {
      if (!Number.isSafeInteger(Number(tenant.id)) || Number(tenant.id) < 1) {
        throw new Error('Ditemukan ID tenant yang tidak valid pada control plane.');
      }
      const storedPath = String(tenant.db_file || '').replace(/[\\/]/g, path.sep);
      if (!storedPath) throw new Error(`Path database tenant ${tenant.id} kosong.`);
      const target = path.resolve(workspace, storedPath);
      if (!isWithin(dataDir, target) || !/\.sqlite$/i.test(target)) {
        throw new Error(`Path database tenant ${tenant.id} berada di luar folder data.`);
      }
      const key = path.relative(dataDir, target).split(path.sep).join('/');
      if (files.has(key)) throw new Error(`Path database tenant duplikat: ${tenant.id}.`);
      files.add(key);
    }
    return files;
  } finally {
    db.close();
  }
}

async function readUpload(req, expectedBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) {
      const error = new Error('Berkas terlalu besar.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (size !== expectedBytes) {
    const error = new Error('Ukuran berkas tidak sesuai Content-Length.');
    error.status = 400;
    throw error;
  }
  return Buffer.concat(chunks, size);
}

function createMigrationUpload({
  token = '',
  databaseUrl = '',
  migrationDatabaseUrl = '',
  migrationDatabaseName = '',
  baseDir = os.tmpdir(),
  dryRun,
  migrate,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout
} = {}) {
  const configuredToken = String(token || '');
  const targetDatabaseUrl = resolveMigrationDatabaseUrl({
    databaseUrl,
    migrationDatabaseUrl,
    migrationDatabaseName
  });
  if (configuredToken && configuredToken.length < 32) {
    throw new Error('MIGRATION_UPLOAD_TOKEN harus berisi minimal 32 karakter.');
  }
  if (configuredToken && !targetDatabaseUrl) {
    throw new Error('MIGRATION_UPLOAD_TOKEN memerlukan DATABASE_URL.');
  }

  const enabled = Boolean(configuredToken && targetDatabaseUrl);
  const workspace = enabled
    ? fs.mkdtempSync(path.join(baseDir, 'stt-sqlite-migration-'))
    : '';
  const dataDir = workspace ? path.join(workspace, 'data') : '';
  if (dataDir) fs.mkdirSync(dataDir);

  let busy = false;
  let consumed = false;
  let expiresAt = null;
  let totalBytes = 0;
  let expected = null;
  const received = new Set();
  let cleanupTimer;
  const cleanup = () => {
    if (consumed) return;
    consumed = true;
    if (cleanupTimer) cancel(cleanupTimer);
    fs.rmSync(workspace, { recursive: true, force: true });
  };

  async function handle(req, res, query) {
    if (!enabled) return json(res, 404, { ok: false, error: 'Endpoint tidak ditemukan.' });
    if (consumed) return json(res, 410, { ok: false, error: 'Akses migrasi sudah digunakan.' });
    if (expiresAt !== null && now() >= expiresAt) {
      cleanup();
      return json(res, 410, { ok: false, error: 'Sesi migrasi sudah kedaluwarsa.' });
    }
    if (!matchesToken(configuredToken, req.headers[TOKEN_HEADER])) {
      return json(res, 401, { ok: false, error: 'Token migrasi tidak valid.' });
    }
    if (busy) return json(res, 409, { ok: false, error: 'Migrasi sedang berjalan.' });

    const file = uploadFileKey(query && query.file);
    if (!file) {
      return json(res, 400, { ok: false, error: 'Nama berkas tidak diizinkan.' });
    }
    if (!expected && file !== 'saas.sqlite') {
      return json(res, 409, { ok: false, error: 'Unggah saas.sqlite terlebih dahulu.' });
    }
    if (expected && !expected.has(file)) {
      return json(res, 400, { ok: false, error: 'Berkas tidak dirujuk oleh control plane.' });
    }
    if (received.has(file)) {
      return json(res, 409, { ok: false, error: 'Berkas tersebut sudah diterima.' });
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/octet-stream')) {
      return json(res, 415, { ok: false, error: 'Gunakan Content-Type application/octet-stream.' });
    }
    const contentLength = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > MAX_FILE_BYTES) {
      return json(res, 413, { ok: false, error: 'Content-Length tidak valid atau terlalu besar.' });
    }

    if (expiresAt === null) {
      expiresAt = now() + MAX_SESSION_MS;
      cleanupTimer = schedule(cleanup, MAX_SESSION_MS);
      if (cleanupTimer && typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
    }
    busy = true;
    try {
      const bytes = await readUpload(req, contentLength);
      if (totalBytes + bytes.length > MAX_TOTAL_BYTES) {
        const error = new Error('Total berkas migrasi terlalu besar.');
        error.status = 413;
        throw error;
      }
      const target = path.join(dataDir, ...file.split('/'));
      if (!isWithin(dataDir, target)) {
        const error = new Error('Path berkas tidak valid.');
        error.status = 400;
        throw error;
      }
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const partial = `${target}.part`;
      await fs.promises.writeFile(partial, bytes, { flag: 'w' });

      const Database = require('better-sqlite3');
      const sourceDb = new Database(partial, { readonly: true, fileMustExist: true });
      try {
        const integrity = sourceDb.pragma('integrity_check');
        if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
          throw new Error(`Integritas SQLite gagal: ${file}.`);
        }
      } finally {
        sourceDb.close();
      }
      await fs.promises.rename(partial, target);
      if (file === 'saas.sqlite') {
        try {
          expected = expectedFiles(target, workspace, dataDir);
        } catch (error) {
          cleanup();
          throw error;
        }
      }
      received.add(file);
      totalBytes += bytes.length;

      const waitingFor = [...(expected || [])].filter(name => !received.has(name));
      if (waitingFor.length) {
        return json(res, 202, { ok: true, received: file, waiting_for: waitingFor });
      }

      const migration = require('./migrate-sqlite-to-postgres');
      const runDryRun = dryRun || migration.dryRun;
      const runMigration = migrate || migration.migrate;
      const plan = { appDir: workspace, dataDir };
      try {
        const source = await runDryRun(plan);
        const result = await runMigration({ ...plan, databaseUrl: targetDatabaseUrl });
        cleanup();
        return json(res, 200, { ok: true, ...result, dry_run: source });
      } catch (error) {
        cleanup();
        const conflict = /Schema target sudah ada|Tabel target sudah ada/.test(error.message);
        console.error('[sqlite-migration-upload] import gagal:', error.message);
        return json(res, conflict ? 409 : 422, {
          ok: false,
          error: conflict
            ? 'Target PostgreSQL sudah berisi objek yang bertabrakan; transaksi dibatalkan.'
            : 'Dry-run atau impor gagal; detail tersedia di log service.'
        });
      }
    } catch (error) {
      try { fs.rmSync(path.join(dataDir, `${file}.part`), { force: true }); } catch (_) {}
      console.error('[sqlite-migration-upload] unggah gagal:', error.message);
      return json(res, error.status || 422, { ok: false, error: error.status ? error.message : 'Berkas SQLite tidak valid.' });
    } finally {
      if (!consumed) busy = false;
    }
  }

  return { enabled, handle, workspace };
}

module.exports = {
  createMigrationUpload,
  resolveMigrationDatabaseUrl,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  uploadFileKey
};
