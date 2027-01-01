import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import attendanceModule from '../postgres-attendance-data.js';
import substitutionModule from '../postgres-guru-pengganti-data.js';
import mountSubstitutionRoutes from '../postgres-guru-pengganti-routes.js';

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

test('PostgreSQL substitute assignment, absence preservation, cancellation cleanup, and fail-closed', async () => {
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
      ('absensi_buka_menit','15'),('absensi_toleransi_tutup','0'),
      ('absensi_jurnal_min','4'),('absensi_foto_wajib','0'),
      ('absensi_siswa_aktif','1'),('absensi_auto_alpha','1')`);
    await postgres.query(`INSERT INTO users(id,nama,username,pass_hash,role,aktif,roles)
      VALUES(8,'Guru Utama','guru-utama','x','guru',1,'["guru"]'),
      (9,'Guru Pengganti','guru-pengganti','x','guru',1,'["guru"]'),
      (10,'Admin Uji','admin-uji','x','admin',1,'["admin"]')`);
    await postgres.query("INSERT INTO kelas(id,nama,tingkat) VALUES(20,'X RPL','X')");
    await postgres.query("INSERT INTO siswa(id,nama,kelas_id,status) VALUES(30,'Siswa A',20,'aktif')");
    await postgres.query("INSERT INTO mapel(id,kode,nama,aktif) VALUES(40,'MTK','Matematika',1),(41,'IPA','IPA',1)");
    await postgres.query(`INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at)
      VALUES(50,5,2,1,40,8,'[20]','2027-01-01'),(51,5,2,2,41,9,'[20]','2027-01-01')`);
    await postgres.query(`INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,catatan,created_at,updated_at)
      VALUES(50,'2027-01-05',8,5,'izin','Sakit mendadak','2027-01-05','2027-01-05')`);
  });
  const user = { id: 10, nama: 'Admin Uji', role: 'admin', roles: '["admin"]' };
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
  mountSubstitutionRoutes({
    postgres, attendanceData: attendance,
    substitutionData: substitutionModule.createPostgresGuruPenggantiData(postgres, attendance),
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
    assert.equal(markers.length, 6);
    assert.ok(markers.every(option => option && option.postgresTenant === true));
    let response = await call('GET', '/api/guru-pengganti/kandidat', {}, {
      jadwal_id: 50, tanggal: '2027-01-05'
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.kandidat.find(row => Number(row.id) === 9).bisa, true);

    response = await call('GET', '/api/guru-pengganti', {}, { tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    assert.equal(response.body.slots.length, 2);
    assert.equal(response.body.jumlah_perlu, 1);

    response = await call('POST', '/api/guru-pengganti/tunjuk', {
      jadwal_id: 50, tanggal: '2027-01-05', ke_guru: 9, status: 'sakit', catatan: 'Guru sakit'
    });
    assert.equal(response.status, 200);
    const assignmentId = response.body.id;
    const assigned = await postgres.withSchema('tenant_701', async () => ({
      absent: await postgres.query('SELECT * FROM absensi_guru WHERE jadwal_id=50 AND tanggal=$1', ['2027-01-05']),
      original: await postgres.query('SELECT status,guru_id FROM absensi_guru_izin WHERE jadwal_id=50 AND tanggal=$1', ['2027-01-05']),
      effective: await attendance.effectiveTeacher({ id: 50 }, '2027-01-05')
    }));
    assert.equal(assigned.absent.rowCount, 0);
    assert.equal(assigned.original.rows[0].status, 'sakit');
    assert.equal(Number(assigned.original.rows[0].guru_id), 8);
    assert.equal(Number(assigned.effective.ke_guru), 9);

    const session = await postgres.withSchema('tenant_701', () =>
      attendance.sessionForSlot({ id: 50, ta_id: 5, mapel_id: 40, guru_id: 8, kelas_ids: '[20]' },
        '2027-01-05', user, 'PG701'));
    await postgres.withSchema('tenant_701', async () => {
      await postgres.query(`INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,foto_id,created_at,updated_at)
        VALUES(50,'2027-01-05',9,5,'hadir','Materi pengganti',80,'2027-01-05','2027-01-05')`);
      await postgres.query(`INSERT INTO absensi_siswa(sesi_id,jadwal_id,tanggal,siswa_id,kelas_id,status,created_at,updated_at)
        VALUES($1,50,'2027-01-05',30,20,'A','2027-01-05','2027-01-05')`, [Number(session.id)]);
      await postgres.query(`INSERT INTO kejadian(siswa_id,tanggal,sumber,ref_id)
        VALUES(30,'2027-01-05','absensi',1)`);
      await postgres.query(`INSERT INTO uploads(id,filename,url,mime,ukuran,jenis,ref_tabel,ref_id,created_at)
        VALUES(80,'foto.webp','/uploads/foto.webp','image/webp',1,'absensi','absensi_guru',1,'2027-01-05')`);
    });
    response = await call('GET', '/api/guru-pengganti/riwayat/detail', {}, { id: assignmentId });
    assert.equal(response.status, 200);
    assert.equal(response.body.slots[0].presensi_siswa.total, 1);

    response = await call('POST', '/api/guru-pengganti/batal', { id: assignmentId });
    assert.equal(response.status, 200);
    assert.equal(response.body.presensi_siswa_dihapus, 1);
    assert.equal(response.body.sesi_dihapus, 1);
    const restored = await postgres.withSchema('tenant_701', async () => ({
      absence: await postgres.query('SELECT guru_id,status FROM absensi_guru WHERE jadwal_id=50 AND tanggal=$1', ['2027-01-05']),
      leave: await postgres.query('SELECT id FROM absensi_guru_izin WHERE jadwal_id=50 AND tanggal=$1', ['2027-01-05']),
      students: await postgres.query('SELECT id FROM absensi_siswa WHERE sesi_id=$1', [Number(session.id)]),
      incidents: await postgres.query("SELECT id FROM kejadian WHERE sumber='absensi' AND ref_id=1"),
      uploads: await postgres.query('SELECT id FROM uploads WHERE id=80'),
      swap: await postgres.query('SELECT status FROM jadwal_tukar WHERE id=$1', [assignmentId])
    }));
    assert.equal(Number(restored.absence.rows[0].guru_id), 8);
    assert.equal(restored.absence.rows[0].status, 'sakit');
    assert.equal(restored.leave.rowCount, 0);
    assert.equal(restored.students.rowCount, 0);
    assert.equal(restored.incidents.rowCount, 0);
    assert.equal(restored.uploads.rowCount, 0);
    assert.equal(restored.swap.rows[0].status, 'batal');

    response = await call('POST', '/api/guru-pengganti/riwayat/hapus', { ids: [assignmentId] });
    assert.equal(response.status, 200);
    assert.equal(response.body.dihapus, 1);
    assert.ok(audits.length >= 2);

    await postgres.withSchema('tenant_701', () => postgres.query('DROP TABLE jadwal_tukar'));
    response = await call('GET', '/api/guru-pengganti', {}, { tanggal: '2027-01-05' });
    assert.equal(response.status, 503);
  } finally {
    await engine.close();
  }
});
