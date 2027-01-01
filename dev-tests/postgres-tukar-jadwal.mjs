import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import attendanceModule from '../postgres-attendance-data.js';
import tukarModule from '../postgres-tukar-data.js';
import mountTukarRoutes from '../postgres-tukar-routes.js';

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

test('PostgreSQL timetable exchange, decision, cancellation, audit, and tenant fail-closed', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const attendance = attendanceModule.createPostgresAttendanceData(postgres, {
    now: () => new Date('2027-01-05T00:30:00.000Z'),
    today: () => '2027-01-05', timeZone: 'Asia/Jakarta'
  });
  await postgres.createTenantSchema(701);
  await postgres.withSchema('tenant_701', async () => {
    await postgres.query("INSERT INTO tahun_ajaran(id,nama,aktif) VALUES(5,'2026/2027',1)");
    await postgres.query(`INSERT INTO settings(key,value) VALUES
      ('ta_aktif','5'),('jadwal_hari','[1,2,3,4,5,6]'),
      ('jadwal_sesi','[{"idx":1,"no":1,"label":"Jam ke-1","mulai":"08:00","selesai":"09:00"},{"idx":2,"no":2,"label":"Jam ke-2","mulai":"09:05","selesai":"10:00"}]'),
      ('absensi_buka_menit','15'),('absensi_toleransi_tutup','0')`);
    await postgres.query(`INSERT INTO users(id,nama,username,pass_hash,role,aktif,roles)
      VALUES(8,'Guru Satu','guru-satu','x','guru',1,'["guru"]'),
      (9,'Guru Dua','guru-dua','x','guru',1,'["guru"]'),
      (10,'Admin Uji','admin-uji','x','admin',1,'["admin"]')`);
    await postgres.query("INSERT INTO kelas(id,nama,tingkat) VALUES(20,'X RPL','X')");
    await postgres.query("INSERT INTO mapel(id,kode,nama,aktif) VALUES(40,'MTK','Matematika',1),(41,'IPA','IPA',1)");
    await postgres.query(`INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at)
      VALUES(50,5,2,1,40,8,'[20]','2027-01-01'),
      (51,5,2,2,41,9,'[20]','2027-01-01'),
      (52,5,3,1,41,9,'[20]','2027-01-01')`);
  });
  const user = { id: 8, nama: 'Guru Satu', role: 'guru', roles: '["guru"]' };
  const context = { scope: 'tenant', tenant: { id: 701 }, user };
  const routes = new Map();
  const markers = [];
  const audits = [];
  const json = (_res, status, body) => { _res.status = status; _res.body = body; return body; };
  const fail = (_res, status, message, details) => {
    _res.status = status;
    _res.body = { ok: false, error: message, ...(details || {}) };
    return _res.body;
  };
  mountTukarRoutes({
    postgres, attendanceData: attendance, tukarData: tukarModule.createPostgresTukarData(postgres, attendance),
    get(route, handler, option) { routes.set(`GET ${route}`, handler); markers.push(option); },
    post(route, handler, option) { routes.set(`POST ${route}`, handler); markers.push(option); },
    async authorized() { return context; },
    async auditTenant(...args) { audits.push(args); },
    readBody: async req => req.body || {}, ipOf: () => '127.0.0.1', json, fail
  });
  async function call(method, route, body = {}, query = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.ok(handler, `${method} ${route} registered`);
    const res = {};
    await handler({ body, headers: {} }, res, query);
    return res;
  }

  try {
    assert.equal(markers.length, 7);
    assert.ok(markers.every(option => option && option.postgresTenant === true));
    let response = await call('GET', '/api/tukar-jadwal/kandidat', {}, {
      jadwal_id: 50, tanggal: '2027-01-05', alasan_jenis: 'lainnya'
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.kandidat.length, 1);
    assert.equal(Number(response.body.kandidat[0].id), 9);
    assert.equal(Number(response.body.kandidat[0].mapel[0].mapel_id), 41);

    response = await call('POST', '/api/tukar-jadwal', {
      jadwal_id: 50, tanggal: '2027-01-05', ke_guru: 9, mapel_id: 41,
      alasan: 'Pertukaran jadwal'
    });
    assert.equal(response.status, 200);
    const requestId = response.body.id;
    assert.ok(requestId > 0);
    assert.equal(audits.length, 1);
    const requestRows = await postgres.withSchema('tenant_701', () => postgres.query(
      'SELECT jadwal_id,tanggal,status,permintaan_id FROM jadwal_tukar ORDER BY jadwal_id'
    ));
    assert.equal(requestRows.rowCount, 2);
    assert.ok(requestRows.rows.every(row => row.status === 'pending' && Number(row.permintaan_id) === requestId));

    user.id = 9;
    user.nama = 'Guru Dua';
    response = await call('GET', '/api/tukar-jadwal');
    assert.equal(response.status, 200);
    assert.equal(response.body.jumlah_masuk, 1);
    response = await call('POST', '/api/tukar-jadwal/putus', { id: requestId, aksi: 'terima' });
    assert.equal(response.status, 200);
    const changed = await postgres.withSchema('tenant_701', async () => {
      const source = await attendance.effectiveTeacher({ id: 50 }, '2027-01-05');
      const target = await attendance.effectiveTeacher({ id: 51 }, '2027-01-05');
      const base = await postgres.query('SELECT guru_id,mapel_id FROM jadwal ORDER BY id');
      return { source, target, base };
    });
    assert.equal(Number(changed.source.ke_guru), 9);
    assert.equal(Number(changed.target.ke_guru), 8);
    assert.equal(Number(changed.base.rows[0].guru_id), 8);
    assert.equal(Number(changed.base.rows[1].guru_id), 9);

    user.id = 8;
    user.nama = 'Guru Satu';
    response = await call('POST', '/api/tukar-jadwal/pembatalan', { id: requestId });
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'pending');
    user.id = 10;
    user.nama = 'Admin Uji';
    user.role = 'admin';
    user.roles = '["admin"]';
    response = await call('GET', '/api/tukar-jadwal/pembatalan/masuk');
    assert.equal(response.status, 200);
    assert.equal(response.body.permintaan.length, 1);
    response = await call('POST', '/api/tukar-jadwal/pembatalan/putus', { id: requestId, aksi: 'setujui' });
    assert.equal(response.status, 200);
    const canceled = await postgres.withSchema('tenant_701', () =>
      postgres.query('SELECT DISTINCT status,pembatalan_status FROM jadwal_tukar WHERE permintaan_id=$1', [requestId]));
    assert.ok(canceled.rows.every(row => row.status === 'batal'));
    assert.ok(canceled.rows.some(row => row.pembatalan_status === 'disetujui'));
    assert.ok(audits.length >= 3);

    user.id = 8;
    user.nama = 'Guru Satu';
    user.role = 'guru';
    user.roles = '["guru"]';
    response = await call('GET', '/api/tukar-jadwal/kandidat', {}, {
      jadwal_id: 50, tanggal: '2027-01-05', alasan_jenis: 'sakit'
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.kandidat[0].mapel[0].tanggal, '2027-01-06');
    response = await call('POST', '/api/tukar-jadwal', {
      jadwal_id: 50, tanggal: '2027-01-05', alasan_jenis: 'sakit',
      ke_guru: 9, pasangan_jadwal_id: 52, pasangan_tanggal: '2027-01-06',
      alasan: 'Guru sedang sakit'
    });
    assert.equal(response.status, 200);
    const illnessRequest = response.body.id;
    user.id = 9;
    user.nama = 'Guru Dua';
    response = await call('POST', '/api/tukar-jadwal/putus', { id: illnessRequest, aksi: 'terima' });
    assert.equal(response.status, 200);
    const crossDay = await postgres.withSchema('tenant_701', async () => ({
      source: await attendance.effectiveTeacher({ id: 50 }, '2027-01-05'),
      target: await attendance.effectiveTeacher({ id: 52 }, '2027-01-06')
    }));
    assert.equal(Number(crossDay.source.ke_guru), 9);
    assert.equal(Number(crossDay.target.ke_guru), 8);

    await postgres.withSchema('tenant_701', () => postgres.query('DROP TABLE jadwal_tukar'));
    response = await call('GET', '/api/tukar-jadwal');
    assert.equal(response.status, 503);
  } finally {
    await engine.close();
  }
});
