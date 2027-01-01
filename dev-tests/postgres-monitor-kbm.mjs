import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import attendanceModule from '../postgres-attendance-data.js';
import monitorModule from '../postgres-monitor-data.js';
import mountMonitorRoutes from '../postgres-monitor-routes.js';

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

test('PostgreSQL Monitoring KBM summary, preview, nonaktif, permissions, and fail-closed', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const clock = { value: '2027-01-05T01:10:00.000Z' };
  const attendance = attendanceModule.createPostgresAttendanceData(postgres, {
    now: () => new Date(clock.value), today: () => '2027-01-05', timeZone: 'Asia/Jakarta'
  });
  await postgres.createTenantSchema(701);
  await postgres.withSchema('tenant_701', async () => {
    await postgres.query("INSERT INTO tahun_ajaran(id,nama,aktif) VALUES(5,'2026/2027',1)");
    await postgres.query(`INSERT INTO settings(key,value) VALUES
      ('ta_aktif','5'),('jadwal_hari','[1,2,3,4,5,6]'),
      ('jadwal_sesi','[{"idx":1,"no":1,"label":"Jam ke-1","mulai":"08:00","selesai":"09:00"},{"idx":2,"no":2,"label":"Jam ke-2","mulai":"09:05","selesai":"10:00"}]'),
      ('absensi_buka_menit','15'),('absensi_toleransi_tutup','0'),
      ('absensi_jurnal_min','4'),('absensi_foto_wajib','0'),
      ('absensi_siswa_aktif','1'),('absensi_auto_alpha','1')`);
    await postgres.query(`INSERT INTO users(id,nama,username,pass_hash,role,aktif,roles)
      VALUES(8,'Guru Pagi','guru-pagi','x','guru',1,'["guru"]'),
      (9,'Guru Lain','guru-lain','x','guru',1,'["guru"]'),
      (10,'Admin Uji','admin-uji','x','admin',1,'["admin"]')`);
    await postgres.query("INSERT INTO kelas(id,nama,tingkat) VALUES(20,'X RPL','X'),(21,'X TKJ','X')");
    await postgres.query("INSERT INTO siswa(id,nama,kelas_id,status) VALUES(30,'Siswa Alpha',20,'aktif'),(31,'Siswa Hadir',20,'aktif')");
    await postgres.query("INSERT INTO mapel(id,kode,nama,aktif) VALUES(40,'MTK','Matematika',1),(41,'IPA','IPA',1)");
    await postgres.query(`INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at)
      VALUES(50,5,2,1,40,8,'[20]','2027-01-01'),
      (51,5,2,2,41,8,'[20]','2027-01-01'),
      (52,5,2,1,41,9,'[21]','2027-01-01')`);
  });
  const user = { id: 10, nama: 'Admin Uji', role: 'admin', roles: '["admin"]' };
  const context = { scope: 'tenant', tenant: { id: 701, kode: 'PG701' }, user };
  const routes = new Map();
  const markers = [];
  const audits = [];
  const json = (_res, status, body) => { _res.status = status; _res.body = body; return body; };
  const fail = (_res, status, message, details) => {
    _res.status = status;
    _res.body = { ok: false, error: message, ...(details || {}) };
    return _res.body;
  };
  const api = {
    postgres, attendanceData: attendance,
    monitorData: monitorModule.createPostgresMonitorData(postgres, attendance),
    get(route, handler, option) { routes.set(`GET ${route}`, handler); markers.push(option); },
    post(route, handler, option) { routes.set(`POST ${route}`, handler); markers.push(option); },
    async authorized() { return context; },
    async auditTenant(...args) { audits.push(args); },
    readBody: async req => req.body || {}, ipOf: () => '127.0.0.1', json, fail
  };
  mountMonitorRoutes(api);
  async function call(method, route, body = {}, query = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.ok(handler, `${method} ${route} registered`);
    const res = {};
    await handler({ body, headers: {}, __postgresPublicTenant: { id: 701 } }, res, query);
    return res;
  }

  try {
    assert.equal(markers.length, 4);
    assert.ok(markers.every(option => option && option.postgresTenant === true));
    let response = await call('GET', '/api/monitor-kbm', {}, { tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    assert.equal(response.body.ta, 5);
    assert.equal(response.body.stats.slot, 3);
    assert.equal(response.body.stats.kelas, 2);
    assert.equal(response.body.monitor_jadwal.length, 3);
    assert.equal(response.body.monitor_jadwal[0].alur_selesai, false);
    assert.equal(response.body.stats.berlangsung, 2);

    response = await call('GET', '/api/monitor-kbm/pratinjau', {}, { jadwal_id: 50, tanggal: '2027-01-05' });
    assert.equal(response.status, 409);
    assert.match(response.body.error, /Pratinjau hanya tersedia/);

    await postgres.withSchema('tenant_701', async () => {
      await postgres.query(`INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,created_at,updated_at)
        VALUES(50,'2027-01-05',8,5,'hadir','Materi sudah lengkap','2027-01-05','2027-01-05')`);
      await postgres.query(`INSERT INTO absensi_sesi(jadwal_id,tanggal,token,ta_id,mapel_id,guru_id,kelas_ids,created_at,updated_at)
        VALUES(50,'2027-01-05','PG701.ps.preview',5,40,8,'[20]','2027-01-05','2027-01-05')`);
      await postgres.query(`INSERT INTO absensi_siswa(sesi_id,jadwal_id,tanggal,siswa_id,kelas_id,status,created_at,updated_at)
        VALUES(1,50,'2027-01-05',30,20,'A','2027-01-05','2027-01-05'),
        (1,50,'2027-01-05',31,20,'H','2027-01-05','2027-01-05')`);
    });
    response = await call('GET', '/api/monitor-kbm/pratinjau', {}, { jadwal_id: 50, tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    assert.equal(response.body.slots[0].absensi_siswa.length, 2);
    assert.equal(response.body.slots[0].ringkasan.A, 1);
    assert.equal(response.body.slots[0].guru_nama, 'Guru Pagi');

    response = await call('POST', '/api/monitor-kbm/nonaktif', {
      jadwal_id: 50, tanggal: '2027-01-12', alasan: 'Kegiatan sekolah'
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.jadwal_ids.length, 1);
    assert.equal(audits.length, 1);
    const saved = await postgres.withSchema('tenant_701', () => postgres.query(
      "SELECT alasan,dibuat_oleh FROM jadwal_kbm_nonaktif WHERE tanggal='2027-01-12'"
    ));
    assert.equal(saved.rows[0].alasan, 'Kegiatan sekolah');
    assert.equal(Number(saved.rows[0].dibuat_oleh), 10);

    response = await call('POST', '/api/monitor-kbm/nonaktif', {
      jadwal_id: 50, tanggal: '2027-01-12', alasan: 'Kegiatan sekolah'
    });
    assert.equal(response.status, 409);
    response = await call('POST', '/api/monitor-kbm/nonaktif', {
      jadwal_id: 50, tanggal: '2027-01-05', alasan: 'Sudah dimulai'
    });
    assert.equal(response.status, 409);
    response = await call('POST', '/api/monitor-kbm/nonaktif-masal', {
      jadwal_ids: [], tanggal: '2027-01-12', alasan: 'Kegiatan sekolah'
    });
    assert.equal(response.status, 400);

    user.role = 'guru';
    user.roles = '["guru"]';
    response = await call('POST', '/api/monitor-kbm/nonaktif', {
      jadwal_id: 51, tanggal: '2027-01-12', alasan: 'Kegiatan sekolah'
    });
    assert.equal(response.status, 403);

    user.role = 'admin';
    user.roles = '["admin"]';
    await postgres.withSchema('tenant_701', () => postgres.query('DROP TABLE jadwal_kbm_nonaktif'));
    response = await call('GET', '/api/monitor-kbm', {}, { tanggal: '2027-01-05' });
    assert.equal(response.status, 503);
    assert.match(response.body.error, /PostgreSQL/);
  } finally {
    await engine.close();
  }
});
