import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import identityModule from '../postgres-identity.js';
import tenantDataModule from '../postgres-tenant-data.js';
import mountTenantRoutes from '../postgres-tenant-routes.js';
import dbm from '../db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = await fs.readFile(path.join(root, 'migrations', 'postgres', '000-schema.sql'), 'utf8');

function createPool(engine) {
  const client = { query: (text, values) => engine.query(text, values), release() {} };
  return {
    query: (text, values) => engine.query(text, values),
    async connect() { return client; },
    async end() { await engine.close(); }
  };
}

test('PostgreSQL promotion preview, active promotion, inactive class copy, snapshots and audit', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const tenantId = 712;
  await postgres.createTenantSchema(tenantId);
  const audits = [];
  const identity = {
    async recordTenantAudit(...args) {
      if (identity.failAudit) throw new Error('Simulated audit failure');
      audits.push(args);
    },
    failAudit: false,
    async sessionDeleteTenantUser() {}
  };
  const tenantData = tenantDataModule.createPostgresTenantData(
    postgres, identity, dbm, {
      now: () => '2027-01-05T01:00:00.000Z',
      hashPassword: value => `hash:${value}`,
      verifyPassword: async () => false,
      normalizePhone: value => String(value || '').replace(/\D/g, ''),
      settingKeys: () => ['ta_aktif', 'tenant_kode', 'jenjang_pendidikan', 'tingkat_mode', 'tingkat_custom']
    }
  );
  const routes = new Map();
  const context = {
    scope: 'tenant', tenant: { id: tenantId, status: 'aktif', lifetime: 1 },
    user: { id: 10, nama: 'Admin PG', role: 'admin', roles: '["admin"]' }
  };
  const json = (_res, status, body) => { _res.status = status; _res.body = body; return body; };
  const fail = (_res, status, message, extra) => {
    _res.status = status;
    _res.body = { ok: false, error: message, ...(extra || {}) };
    return _res.body;
  };
  mountTenantRoutes({
    get(route, handler, option) { routes.set(`GET ${route}`, { handler, option }); },
    post(route, handler, option) { routes.set(`POST ${route}`, { handler, option }); },
    del(route, handler, option) { routes.set(`DELETE ${route}`, { handler, option }); },
    json, fail, readBody: async req => req.body || {}, contextOf: () => context,
    tenantData, identity,
    dbm: { ...dbm, userRoleList: account => [account.role] },
    controlPlane: {
      async settings() { return {}; },
      async tenantFeatureAllowed() { return true; },
      async tenantCan() { return true; }
    },
    today: () => '2027-01-05', ipOf: () => '127.0.0.1',
    lib: { xlsxBuffer: () => Buffer.from('xlsx') },
    sendFile() {}, sendHtml() {}
  });

  async function call(method, route, body = {}, query = {}) {
    const found = routes.get(`${method} ${route}`);
    assert.ok(found, `${method} ${route} registered`);
    const res = {};
    await found.handler({ body, query, headers: {} }, res, query, {});
    return { ...res, option: found.option };
  }

  try {
    await postgres.withSchema('tenant_712', async () => {
      await postgres.query(`INSERT INTO settings(key,value,tenant_kode) VALUES
        ('ta_aktif','5','0712'),('jenjang_pendidikan','SMK','0712'),('tingkat_mode','jenjang','0712')`);
      await postgres.query(`INSERT INTO tahun_ajaran(id,nama,tanggal_mulai,tanggal_selesai,aktif,created_at)
        VALUES(5,'2026/2027','2026-07-01','2027-06-30',1,'2026-07-01'),
        (6,'2027/2028','2027-07-01','2028-06-30',0,'2027-07-01')`);
      await postgres.query(`INSERT INTO users(id,nama,username,pass_hash,role,aktif,roles)
        VALUES(10,'Admin PG','admin-pg','x','admin',1,'["admin"]')`);
      await postgres.query(`INSERT INTO kelas(id,nama,tingkat,urut,tahun_ajaran_id)
        VALUES(20,'X RPL','X',1,5),(21,'XII TKJ','XII',2,5)`);
      await postgres.query(`INSERT INTO siswa(id,nama,kelas_id,status,tahun_ajaran_id)
        VALUES(30,'Siswa Naik',20,'aktif',5),(31,'Siswa Lulus',21,'aktif',5)`);
    });

    const preview = await call('GET', '/api/tahun/kenaikan/preview', {}, { dari: '5', ke: '6' });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview.naik, 1);
    assert.equal(preview.body.preview.lulus, 1);
    assert.equal(preview.body.preview.plan[0].aksi, 'naik');

    const promoted = await call('POST', '/api/tahun/kenaikan', { dari: 5, ke: 6 });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.body.hasil.naik, 1);
    assert.equal(promoted.body.hasil.lulus, 1);
    assert.equal(promoted.body.hasil.kelasBaru, 1);
    assert.equal(promoted.body.hasil.snapshot, 'tersimpan');
    const state = await postgres.withSchema('tenant_712', async () => ({
      classes: await postgres.query('SELECT id,nama,tingkat,tahun_ajaran_id FROM kelas ORDER BY id'),
      students: await postgres.query('SELECT id,kelas_id,status,tahun_ajaran_id FROM siswa ORDER BY id'),
      history: await postgres.query('SELECT siswa_id,kelas_id,ta_id FROM siswa_kelas ORDER BY siswa_id,ta_id'),
      snapshots: await postgres.query('SELECT payload FROM tenant_backup_snapshot')
    }));
    const newClass = state.classes.rows.find(row => Number(row.tahun_ajaran_id) === 6);
    assert.equal(newClass.nama, 'XI RPL');
    assert.equal(Number(state.students.rows[0].kelas_id), Number(newClass.id));
    assert.equal(Number(state.students.rows[0].tahun_ajaran_id), 6);
    assert.equal(state.students.rows[1].status, 'lulus');
    assert.equal(state.history.rowCount, 3);
    assert.equal(state.snapshots.rowCount, 1);
    assert.equal(state.snapshots.rows[0].payload.jenis, 'kenaikan-kelas');
    assert.equal(state.snapshots.rows[0].payload.siswa.length, 2);

    identity.failAudit = true;
    const failedAudit = await call('POST', '/api/tahun/kenaikan', { dari: 5, ke: 6 });
    identity.failAudit = false;
    assert.equal(failedAudit.status, 400);
    const afterRollback = await postgres.withSchema('tenant_712', async () => ({
      snapshots: await postgres.query('SELECT COUNT(*) AS jumlah FROM tenant_backup_snapshot'),
      activeStudents: await postgres.query("SELECT COUNT(*) AS jumlah FROM siswa WHERE status='aktif'")
    }));
    assert.equal(Number(afterRollback.snapshots.rows[0].jumlah), 1);
    assert.equal(Number(afterRollback.activeStudents.rows[0].jumlah), 1);

    const repeated = await call('POST', '/api/tahun/kenaikan', { dari: 5, ke: 6 });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.hasil.naik, 0);
    const classCount = await postgres.withSchema('tenant_712', () =>
      postgres.query('SELECT COUNT(*) AS jumlah FROM kelas WHERE tahun_ajaran_id=6'));
    assert.equal(Number(classCount.rows[0].jumlah), 1);

    const yearCreated = await call('POST', '/api/tahun/save', {
      nama: '2028/2029', tanggal_mulai: '2028-07-01', tanggal_selesai: '2029-06-30',
      aktif: false, salin_periodik: true
    });
    assert.equal(yearCreated.status, 200);
    assert.equal(yearCreated.body.kenaikan.belum_aktif, true);
    assert.equal(yearCreated.body.kenaikan.naik, 0);
    const inactiveClasses = await postgres.withSchema('tenant_712', () =>
      postgres.query('SELECT id,nama,tingkat FROM kelas WHERE tahun_ajaran_id=$1', [yearCreated.body.id]));
    assert.equal(inactiveClasses.rowCount, 1);
    assert.equal(inactiveClasses.rows[0].tingkat, 'XI');
    const copiedStudents = await postgres.withSchema('tenant_712', () =>
      postgres.query('SELECT COUNT(*) AS jumlah FROM siswa WHERE tahun_ajaran_id=$1', [yearCreated.body.id]));
    assert.equal(Number(copiedStudents.rows[0].jumlah), 0);

    const latestSnapshot = await postgres.withSchema('tenant_712', () =>
      postgres.query('SELECT payload FROM tenant_backup_snapshot ORDER BY id DESC LIMIT 1'));
    assert.equal(latestSnapshot.rows[0].payload.jenis, 'kenaikan-kelas');
    assert.ok(audits.some(row => row[2] === 'KENAIKAN KELAS'));
    assert.ok(audits.some(row => row[4].includes('salin periodik + kenaikan kelas')));
  } finally {
    await postgres.close();
  }
});
