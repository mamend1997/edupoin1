import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import attendanceModule from '../postgres-attendance-data.js';
import mountAttendanceRoutes from '../postgres-attendance-routes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = await fs.readFile(path.join(root, 'migrations', 'postgres', '000-schema.sql'), 'utf8');

function createPool(engine) {
  const client = {
    query: (text, values) => engine.query(text, values),
    release() {}
  };
  return {
    query: (text, values) => engine.query(text, values),
    async connect() { return client; },
    async end() { await engine.close(); }
  };
}

function mount(postgres, now) {
  const routes = new Map();
  const markers = [];
  const waCalls = [];
  const user = { id: 8, nama: 'Guru Pagi', role: 'guru', roles: '["guru"]' };
  const context = { tenant: { id: 701, kode: 'PG701' }, user, schema: 'tenant_701' };
  const audit = [];
  const api = {
    postgres, now: () => now.value, today: () => '2027-01-05',
    get(path, handler, option) { routes.set(`GET ${path}`, handler); markers.push(option); },
    post(path, handler, option) { routes.set(`POST ${path}`, handler); markers.push(option); },
    async authorized() { return context; },
    async auditTenant(...args) { audit.push(args); },
    async waSend(phone, message, options) {
      waCalls.push({ phone, message, options });
      return { status: 'terkirim', error: '' };
    },
    readBody: async req => req.body || {},
    async uploadBuffer(data) {
      return postgres.withSchema(data.schema, async () => {
        const inserted = await postgres.query(
          `INSERT INTO uploads(filename,url,mime,ukuran,jenis,ref_tabel,ref_id,oleh,oleh_nama,created_at)
           VALUES($1,$2,'image/webp',$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [data.filename, '/media/attendance-test.webp', data.buf.length, data.jenis,
            data.refTabel, data.refId || null, data.user.id, data.user.nama, now.value]
        );
        return { ok: true, id: Number(inserted.rows[0].id), url: '/media/attendance-test.webp' };
      });
    },
    json(_res, status, body) { _res.status = status; _res.body = body; return body; },
    fail(_res, status, message, details) { _res.status = status; _res.body = { ok: false, error: message, ...(details || {}) }; return _res.body; },
    ipOf: () => '127.0.0.1'
  };
  mountAttendanceRoutes(api);
  return { routes, markers, context, audit, waCalls };
}

async function seed(postgres) {
  await postgres.createTenantSchema(701);
  await postgres.withSchema('tenant_701', async () => {
    await postgres.query("INSERT INTO tahun_ajaran(id,nama,aktif) VALUES(5,'2026/2027',1)");
    await postgres.query(`INSERT INTO settings(key,value) VALUES
      ('ta_aktif','5'),('jadwal_hari','[1,2,3,4,5,6]'),
      ('jadwal_sesi','[{"idx":1,"no":1,"label":"Jam ke-1","mulai":"08:00","selesai":"09:00"},{"idx":2,"no":2,"label":"Jam ke-2","mulai":"09:05","selesai":"10:00"}]'),
      ('absensi_buka_menit','15'),('absensi_toleransi_tutup','0'),
      ('absensi_jurnal_min','4'),('absensi_foto_wajib','0'),
      ('absensi_siswa_aktif','1'),('absensi_auto_alpha','1'),('absensi_auto_poin','1'),
      ('kepsek_wa','081234567890'),('wakasek_kur_wa','081298765432'),
      ('sekolah_nama','SMK Uji PG'),('wa_aktif','1'),('wa_gateway_url','https://gateway.invalid/send')`);
    await postgres.query("INSERT INTO users(id,nama,username,pass_hash,role,aktif,roles) VALUES(8,'Guru Pagi','guru-pagi','x','guru',1,'[\"guru\"]'),(9,'Guru Lain','guru-lain','x','guru',1,'[\"guru\"]')");
    await postgres.query("INSERT INTO kelas(id,nama,tingkat) VALUES(20,'X RPL','X'),(21,'X TKJ','X')");
    await postgres.query("INSERT INTO siswa(id,nama,kelas_id,status) VALUES(30,'Siswa Alpha',20,'aktif'),(31,'Siswa Hadir',20,'aktif')");
    await postgres.query("INSERT INTO mapel(id,kode,nama,aktif) VALUES(40,'MTK','Matematika',1),(41,'IPA','IPA',1)");
    await postgres.query("INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at) VALUES(50,5,2,1,40,8,'[20]','2027-01-01')");
    await postgres.query("INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at) VALUES(51,5,2,2,41,8,'[20]','2027-01-01')");
    await postgres.query("INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at) VALUES(52,5,2,1,41,9,'[21]','2027-01-01')");
    await postgres.query("INSERT INTO kategori(id,nama,jenis,poin,aktif,auto_key) VALUES(60,'Alpha Otomatis','pelanggaran',5,1,'absensi_alfa'),(61,'Bolos Otomatis','pelanggaran',10,1,'absensi_bolos')");
  });
}

async function call(routes, method, path, body = {}, query = {}, extra = {}) {
  const handler = routes.get(`${method} ${path}`);
  assert.ok(handler, `route registered: ${method} ${path}`);
  const res = {};
  const req = { headers: { 'user-agent': 'test-agent' }, body, __postgresPublicTenant: { id: 701 }, ...extra };
  await handler(req, res, query, extra.params || {});
  return res;
}

test('PostgreSQL attendance check-in, public presence, points, and fail-closed token routing', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const clock = { value: '2027-01-05T01:10:00.000Z' };
  await seed(postgres);
  const mounted = mount(postgres, clock);
  try {
    assert.equal(mounted.markers.length, 16);
    assert.ok(mounted.markers.every(option => option && option.postgresTenant === true));
    let response = await call(mounted.routes, 'GET', '/api/absensi-guru/jadwal-mengajar', {}, { hari: 4 });
    assert.equal(response.status, 200);
    assert.equal(response.body.jumlah_hari, 4);
    assert.equal(response.body.total_slot, 2);
    assert.equal(response.body.hari[0].slots.length, 2);
    assert.equal(response.body.hari[0].slots[0].countdown.arah, 'tutup');
    mounted.context.user.role = 'wakasek_kurikulum';
    mounted.context.user.roles = '["wakasek_kurikulum"]';
    response = await call(mounted.routes, 'GET', '/api/absensi-guru/jadwal-mengajar', {}, { hari: 1, guru: 8 });
    assert.equal(response.status, 200);
    assert.equal(response.body.lihat_semua, false);
    assert.equal(response.body.guru.length, 0);
    mounted.context.user.role = 'admin';
    mounted.context.user.roles = '["admin"]';
    response = await call(mounted.routes, 'GET', '/api/absensi-guru/jadwal-mengajar', {}, { hari: 1, guru: 8 });
    assert.equal(response.body.lihat_semua, true);
    assert.equal(response.body.guru.length, 2);
    mounted.context.user.role = 'guru';
    mounted.context.user.roles = '["guru"]';
    response = await call(mounted.routes, 'POST', '/api/absensi-guru/checkin',
      { jadwal_id: 50, tanggal: '2027-01-05', status: 'hadir' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.langkah, ['absensi_siswa', 'jurnal', 'foto']);
    response = await call(mounted.routes, 'GET', '/api/absensi-guru/rekap', {}, { tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    assert.equal(response.body.rekap.guru, 1);
    assert.equal(response.body.rekap.jadwal, 2);
    assert.equal(response.body.rekap.rows[0].ringkas, 'Sebagian');
    assert.equal(response.body.rekap.rows[0].hadir, 1);
    assert.equal(response.body.rekap.rows[0].belum, 1);
    assert.equal(response.body.catatan.length, 1);
    assert.equal(response.body.status_list.length, 4);
    mounted.context.user.role = 'wakasek_kurikulum';
    mounted.context.user.roles = '["wakasek_kurikulum"]';
    response = await call(mounted.routes, 'GET', '/api/absensi-guru/rekap', {}, { tanggal: '2027-01-05' });
    assert.equal(response.body.rekap.guru, 1);
    assert.equal(response.body.rekap.rows[0].nama, 'Guru Pagi');
    mounted.context.user.role = 'admin';
    mounted.context.user.roles = '["admin"]';
    response = await call(mounted.routes, 'GET', '/api/absensi-guru/rekap', {}, { tanggal: '2027-01-05' });
    assert.equal(response.body.rekap.guru, 2);
    mounted.context.user.role = 'guru';
    mounted.context.user.roles = '["guru"]';
    response = await call(mounted.routes, 'GET', '/api/absensi-guru/rekap-wa/preview', {}, { tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    assert.match(response.body.pesan, /REKAP ABSENSI GURU MENGAJAR/);
    assert.match(response.body.pesan, /Guru Pagi/);
    assert.equal(response.body.nomor.kepsek, '081234567890');
    assert.equal(response.body.gateway_aktif, true);
    response = await call(mounted.routes, 'POST', '/api/absensi-guru/rekap-wa', { tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    assert.equal(response.body.hasil.length, 2);
    assert.equal(mounted.waCalls.length, 2);
    assert.equal(mounted.waCalls[0].message, response.body.pesan);
    assert.match(response.body.tautan[0].url, /^https:\/\/wa\.me\/081234567890\?text=/);
    const waState = await postgres.withSchema('tenant_701', async () => ({
      setting: await postgres.query("SELECT value FROM settings WHERE key='absensi_wa_terakhir'"),
      logs: await postgres.query("SELECT COUNT(*) AS count FROM wa_log WHERE jenis='rekap-absensi-guru'")
    }));
    assert.equal(waState.setting.rows[0].value, '2027-01-05');
    assert.equal(Number(waState.logs.rows[0].count), 2);
    assert.equal(mounted.audit.filter(row => row[2] === 'WA' && row[3] === 'absensi_guru').length, 1);
    await postgres.withSchema('tenant_701', () => postgres.query(
      "UPDATE settings SET value='' WHERE key IN ('kepsek_wa','wakasek_kur_wa')"
    ));
    response = await call(mounted.routes, 'POST', '/api/absensi-guru/rekap-wa', {});
    assert.equal(response.status, 400);
    assert.equal(mounted.waCalls.length, 2);
    response = await call(mounted.routes, 'POST', '/api/absensi-guru/checkin',
      { jadwal_id: 50, tanggal: '2027-01-05', status: 'hadir' });
    assert.equal(response.status, 409);

    response = await call(mounted.routes, 'POST', '/api/absensi-siswa/sesi',
      { jadwal_id: 50, tanggal: '2027-01-05' });
    assert.equal(response.status, 200);
    const token = response.body.sesi.token;
    const sessionId = Number(response.body.sesi.id);
    assert.match(token, /^PG701\.ps\./);
    response = await call(mounted.routes, 'POST', '/api/public/presensi/:token',
      { pencatat: 'Siswa Alpha', items: [{ siswa_id: 30, status: 'A' }, { siswa_id: 31, status: 'H' }] },
      {}, { params: { token } });
    assert.equal(response.status, 200);
    assert.equal(response.body.pencatat_info.nama, 'Siswa Alpha');
    const point = await postgres.withSchema('tenant_701', () => postgres.query(
      "SELECT siswa_id,poin,sumber,ref_id FROM kejadian WHERE sumber='absensi'"
    ));
    assert.equal(point.rowCount, 1);
    assert.equal(Number(point.rows[0].siswa_id), 30);
    assert.equal(Number(point.rows[0].poin), 5);
    assert.equal(point.rows[0].sumber, 'absensi');
    response = await call(mounted.routes, 'GET', '/api/absensi-siswa/rekap', {}, {
      dari: '2027-01-05', sampai: '2027-01-05', kelas: 20, mapel: 40
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.jumlah, 2);
    assert.equal(response.body.total.A, 1);
    assert.equal(response.body.total.H, 1);
    assert.equal(response.body.per_siswa.length, 2);

    response = await call(mounted.routes, 'POST', '/api/public/presensi/:token',
      { pencatat: 'Siswa Alpha', items: [{ siswa_id: 30, status: 'H' }] }, {}, { params: { token } });
    assert.equal(response.status, 409);

    response = await call(mounted.routes, 'POST', '/api/absensi-siswa/simpan', {
      sesi_id: sessionId,
      items: [{ siswa_id: 30, status: 'H' }, { siswa_id: 31, status: 'H' }]
    });
    assert.equal(response.status, 200);
    const cleared = await postgres.withSchema('tenant_701', () => postgres.query("SELECT id FROM kejadian WHERE sumber='absensi'"));
    assert.equal(cleared.rowCount, 0);
    response = await call(mounted.routes, 'POST', '/api/absensi-siswa/simpan', {
      sesi_id: sessionId,
      items: [{ siswa_id: 30, status: 'B' }, { siswa_id: 31, status: 'H' }]
    });
    assert.equal(response.status, 200);
    const bolos = await postgres.withSchema('tenant_701', () => postgres.query("SELECT poin FROM kejadian WHERE sumber='absensi'"));
    assert.equal(Number(bolos.rows[0].poin), 10);
    response = await call(mounted.routes, 'POST', '/api/absensi-guru/jurnal', {
      jadwal_id: 50, tanggal: '2027-01-05', materi: 'Materi kelas lengkap', foto: 'data:image/webp;base64,QQ=='
    });
    assert.equal(response.status, 200);
    const uploadLink = await postgres.withSchema('tenant_701', () => postgres.query(
      `SELECT a.foto_id,u.ref_id,u.ref_tabel FROM absensi_guru a JOIN uploads u ON u.id=a.foto_id WHERE a.jadwal_id=50`
    ));
    assert.equal(uploadLink.rowCount, 1);
    assert.equal(Number(uploadLink.rows[0].foto_id), Number(uploadLink.rows[0].ref_id));
    assert.equal(uploadLink.rows[0].ref_tabel, 'absensi_guru');
    await postgres.withSchema('tenant_701', () => postgres.query(
      "INSERT INTO siswa(id,nama,kelas_id,status) VALUES(32,'Siswa Tanpa Catatan',20,'aktif')"
    ));
    response = await call(mounted.routes, 'GET', '/api/absensi-siswa/rekap', {}, {
      dari: '2027-01-05', sampai: '2027-01-05', kelas: 20, mapel: 40
    });
    assert.equal(response.body.siswa.length, 3);
    const zeroAttendance = response.body.siswa.find(student => Number(student.siswa_id) === 32);
    assert.ok(zeroAttendance);
    assert.equal(zeroAttendance.total, 0);
    assert.equal(response.body.mapel_ringkas[0].nama, 'Matematika');
    response = await call(mounted.routes, 'GET', '/api/absensi-siswa/rekap', {}, {
      mode: 'siswa', siswa: 30, q: 'alpha',
      dari: '2027-01-05', sampai: '2027-01-05', kelas: 20, mapel: 40
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.mode, 'siswa');
    assert.equal(response.body.siswa.length, 1);
    assert.equal(Number(response.body.siswa[0].siswa_id), 30);
    assert.equal(response.body.rows.length, 1);
    response = await call(mounted.routes, 'GET', '/api/absensi-siswa/rekap', {}, {
      mode: 'siswa', q: 'hadir', dari: '2027-01-05', sampai: '2027-01-05', mapel: 40
    });
    assert.equal(response.body.siswa.length, 1);
    assert.equal(Number(response.body.siswa[0].siswa_id), 31);
    assert.equal(response.body.mapel_ringkas[0].nama, 'Matematika');
    response = await call(mounted.routes, 'GET', '/api/absensi-siswa/rekap', {}, {
      dari: '2027-01-05', sampai: '2027-01-05', kelas: 20, mapel: 41
    });
    assert.equal(response.body.rows.length, 0);
    response = await call(mounted.routes, 'GET', '/api/absensi-siswa/rekap', {}, {
      mode: 'kelas', dari: '2027-01-04', sampai: '2027-01-04', kelas: 20, mapel: 40
    });
    assert.equal(response.body.rows.length, 0);
    assert.equal(response.body.siswa.length, 3);
    assert.equal(response.body.total.total, 0);
    response = await call(mounted.routes, 'GET', '/api/public/presensi/:token', {}, {}, {
      params: { token: `${token}-not-exact` }
    });
    assert.equal(response.status, 404);
    response = await call(mounted.routes, 'GET', '/api/public/presensi/:token', {}, {}, {
      params: { token }, __postgresPublicTenant: null
    });
    assert.equal(response.status, 404);
    assert.ok(mounted.audit.length >= 2);

    clock.value = '2027-01-05T02:05:00.000Z';
    response = await call(mounted.routes, 'POST', '/api/public/presensi/:token',
      { pencatat: 'Siswa Hadir', items: [{ siswa_id: 31, status: 'H' }] }, {}, { params: { token } });
    assert.equal(response.status, 403);
  } finally {
    await postgres.close();
  }
});

test('automatic alpha writes idempotent PostgreSQL records and only for today after the lock', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const clock = { value: '2027-01-05T03:01:00.000Z' };
  await seed(postgres);
  await postgres.withSchema('tenant_701', () => postgres.query(
    `INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,catatan,validasi,created_at,updated_at)
     VALUES(51,'2027-01-05',8,5,'hadir','','','{"sumber":"checkin"}',$1,$1)`,
    [clock.value]
  ));
  const attendance = attendanceModule.createPostgresAttendanceData(postgres, {
    now: () => clock.value, today: () => '2027-01-05'
  });
  try {
    const made = await postgres.withSchema('tenant_701', () => attendance.autoAlpha('2027-01-05'));
    assert.equal(made.dibuat, 2);
    assert.equal(made.diturunkan, 1);
    const repeated = await postgres.withSchema('tenant_701', () => attendance.autoAlpha('2027-01-05'));
    assert.equal(repeated.dibuat, 0);
    assert.equal(repeated.diturunkan, 0);
    const record = await postgres.withSchema('tenant_701', () => postgres.query(
      'SELECT status,validasi FROM absensi_guru WHERE jadwal_id=50 AND tanggal=$1', ['2027-01-05']
    ));
    assert.equal(record.rows[0].status, 'alpha');
    assert.match(record.rows[0].validasi, /"auto":true/);
    const incomplete = await postgres.withSchema('tenant_701', () => postgres.query(
      'SELECT status,catatan FROM absensi_guru WHERE jadwal_id=51 AND tanggal=$1', ['2027-01-05']
    ));
    assert.equal(incomplete.rows[0].status, 'alpha');
    assert.match(incomplete.rows[0].catatan, /absensi siswa belum lengkap/);
    assert.equal((await postgres.withSchema('tenant_701', () => attendance.autoAlpha('2027-01-04'))).dibuat, 0);
  } finally {
    await postgres.close();
  }
});

