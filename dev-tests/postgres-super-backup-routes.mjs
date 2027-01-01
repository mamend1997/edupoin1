import assert from 'node:assert/strict';
import test from 'node:test';
import mountSuperBackupRoutes from '../postgres-super-backup-routes.js';

test('PostgreSQL Super Admin backup exports tenant schemas and restores the complete archive', async () => {
  const routes = new Map();
  const calls = [];
  const tenant = { id: 5, kode: '0005', nama: 'Sekolah PG', slug: 'sekolah-pg' };
  const controlDump = { app: 'tata-tertib-platform', versi: 1, dibuat: '2027-01-01', tabel: { tenants: [] } };
  const tenantDump = {
    app: 'tata-tertib-sekolah', versi: 2, tabel: { siswa: [{ id: 1, nama: 'Siswa' }] },
    tenant: { id: 5, kode: '0005', nama: 'Sekolah PG', slug: 'sekolah-pg' }
  };
  const controlPlane = {
    async dumpControlPlane() { calls.push('dump-control'); return controlDump; },
    async tenantList() { return [tenant]; },
    async backupLogList() { return []; },
    async settings() { return {}; },
    async databaseSizes() { return { tenants: 20, platform: 10, byTenant: { 5: 20 } }; },
    async backupLog(...values) { calls.push(['log', ...values]); },
    async restoreControlPlane(payload) {
      calls.push(['restore-control', payload.app]);
      return { rowCount: 1, snapshot: 'tersimpan' };
    }
  };
  const tenantData = {
    async dumpAll(id) { calls.push(['dump-tenant', id]); return tenantDump; },
    async validateBackup(payload) { assert.equal(payload.app, 'tata-tertib-sekolah'); },
    async restoreAll(id) { calls.push(['restore-tenant', id]); return { total: 3 }; }
  };
  let zipFiles;
  const register = (method, route, handler) => routes.set(`${method} ${route}`, handler);
  const api = {
    get: (route, handler) => register('GET', route, handler),
    post: (route, handler) => register('POST', route, handler),
    json: (res, status, body) => { res.statusCode = status; res.body = body; },
    fail: (res, status, error) => { res.statusCode = status; res.body = { ok: false, error }; },
    readBody: async req => req.body,
    guardSuper: () => true,
    contextOf: () => ({ user: { nama: 'Admin PG' } }),
    ipOf: () => '127.0.0.1',
    controlPlane, tenantData,
    postgres: {
      schemaForTenantId: id => `tenant_${id}`,
      async query() { return { rowCount: 1, rows: [{ '?column?': 1 }] }; },
      async ensureTenantSchema() { calls.push('ensure-schema'); },
      async dropTenantSchema() { calls.push('drop-schema'); }
    },
    telegramBackup: {
      redactSettingRows: (_table, rows) => rows,
      maskSecret: () => '', safeSchedule: value => value,
      partsAt: () => ({ stamp: '20270101-0800', date: '2027-01-01' }),
      parseSchedule: value => [value], isValidToken: () => true,
      testConnection: async () => {}, sendDocument: async () => {}
    },
    sendFile(res, buffer, mime, filename) {
      res.statusCode = 200;
      res.file = { buffer, mime, filename };
    },
    lib: { zip(files) { zipFiles = files; return Buffer.from('zip-data'); } },
    unzipEntries() {
      return {
        'saas/database.json': Buffer.from(JSON.stringify(controlDump)),
        'sekolah/5-0005-sekolah-pg/database.json': Buffer.from(JSON.stringify(tenantDump))
      };
    },
    env: {}
  };
  mountSuperBackupRoutes(api);

  const invoke = async (method, route, req = {}) => {
    const res = {};
    await routes.get(`${method} ${route}`)(req, res, req.query || {});
    return res;
  };

  const summary = await invoke('GET', '/api/super/backup');
  assert.equal(summary.statusCode, 200);
  assert.equal(summary.body.ringkas.sekolah, 1);
  assert.equal(summary.body.tenants[0].db_size, 20);

  const archive = await invoke('GET', '/api/super/backup/zip');
  assert.equal(archive.statusCode, 200);
  assert.ok(zipFiles.some(file => file.name === 'sekolah/5-0005-sekolah-pg/database.json'));

  const restore = await invoke('POST', '/api/super/backup/restore', {
    body: { base64: Buffer.from('PK\x03\x04').toString('base64') }
  });
  assert.equal(restore.statusCode, 200);
  assert.equal(restore.body.tenants, 1);
  assert.equal(restore.body.baris, 4);
  assert.ok(calls.includes('dump-tenant') || calls.some(call => Array.isArray(call) && call[0] === 'dump-tenant'));
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'restore-control'));
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'restore-tenant'));
});
