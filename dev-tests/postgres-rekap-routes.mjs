import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import mountRekapRoutes from '../postgres-rekap-routes.js';
import rekapModule from '../postgres-rekap-data.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = await fs.readFile(path.join(root, 'migrations', 'postgres', '000-schema.sql'), 'utf8');

function createPool(engine) {
  const client = { query: (text, values) => engine.query(text, values), release() {} };
  return { query: (text, values) => engine.query(text, values), async connect() { return client; }, async end() { await engine.close(); } };
}

function mount(postgres) {
  const routes = new Map(), markers = [], audit = [], authCalls = [];
  const context = {
    tenant: { id: 701, kode: 'PG701', schema: 'tenant_701' },
    user: { id: 8, nama: 'Admin PG', role: 'admin', roles: '["admin"]', pass_hash: 'hash:secret' },
    schema: 'tenant_701'
  };
  const api = {
    postgres, today: () => '2027-01-06', now: () => '2027-01-06T10:00:00+07:00',
    get(path, fn, options) { routes.set(`GET ${path}`, fn); markers.push(options); },
    post(path, fn, options) { routes.set(`POST ${path}`, fn); markers.push(options); },
    async authorized(_req, _res, requirements) {
      const req = requirements[0];
      authCalls.push([req.feature, req.action]);
      return req.action === 'write' || req.action === 'view' ? context : null;
    },
    async auditTenant(...args) { audit.push(args); },
    verifyPassword: (pin, hash) => pin === 'secret' && hash === 'hash:secret',
    readBody: async req => req.body || {},
    ipOf: () => '127.0.0.1',
    lib: { xlsxBuffer: (_name, rows) => Buffer.from(JSON.stringify(rows)) },
    printdoc: { page: ({ title, subtitle, body }) => `<html><h1>${title}</h1><p>${subtitle}</p>${body}</html>` },
    doc: { wordPage: ({ title, subtitle, body }) => `<word><h1>${title}</h1><p>${subtitle}</p>${body}</word>` },
    json(_res, status, body) { _res.status = status; _res.body = body; return body; },
    fail(_res, status, message) { _res.status = status; _res.body = { ok: false, error: message }; return _res.body; }
  };
  mountRekapRoutes(api);
  return { routes, markers, context, audit, authCalls, api };
}
async function seed(postgres) {
  await postgres.createTenantSchema(701);
  await postgres.createTenantSchema(702);
  await postgres.withSchema('tenant_701', async () => {
    await postgres.query("INSERT INTO tahun_ajaran(id,nama,aktif,tanggal_mulai,tanggal_selesai) VALUES(5,'2026/2027',1,'2026-07-01','2027-06-30')");
    await postgres.query("INSERT INTO settings(key,value) VALUES('ta_aktif','5'),('sekolah_nama','SMK PostgreSQL'),('jadwal_sesi','[{\"idx\":1,\"no\":1,\"label\":\"Jam ke-1\",\"mulai\":\"08:00\",\"selesai\":\"09:00\"}]')");
    await postgres.query("INSERT INTO users(id,nama,username,pass_hash,role,aktif,phone,nip) VALUES(8,'Guru Pagi','guru-pagi','hash:secret','guru',1,NULL,'123'),(9,'Wali','wali','hash:x','wali_kelas',1,'62812345678','456'),(10,'Wali Lain','wali-lain','hash:x','wali_kelas',1,NULL,'789')");
    await postgres.query("INSERT INTO kelas(id,nama,tingkat,wali_id,tahun_ajaran_id) VALUES(20,'X RPL','X',9,5),(21,'XI RPL','XI',10,5)");
    await postgres.query("INSERT INTO siswa(id,nama,nis,nisn,kelas_id,status) VALUES(30,'Alya','100','N100',20,'aktif'),(31,'Bima','101','N101',20,'aktif'),(32,'Citra','102','N102',21,'aktif'),(33,'Dina','103','N103',20,'aktif')");
    await postgres.query("INSERT INTO mapel(id,kode,nama,aktif) VALUES(40,'MTK','Matematika',1),(41,'IPA','IPA',1)");
    await postgres.query("INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,created_at) VALUES(50,5,3,1,40,8,'[20]','2027-01-01'),(51,5,3,1,41,8,'[21]','2027-01-01')");
    await postgres.query("INSERT INTO absensi_guru(id,jadwal_id,tanggal,guru_id,ta_id,status,materi,created_at,updated_at) VALUES(80,50,'2027-01-06',8,5,'hadir','Aljabar','2027-01-06','2027-01-06'),(81,51,'2027-01-06',8,5,'alpha','','2027-01-06','2027-01-06')");
    await postgres.query("INSERT INTO absensi_sesi(id,jadwal_id,tanggal,ta_id,mapel_id,kelas_ids,pencatat) VALUES(70,50,'2027-01-06',5,40,'[20]','Guru Pagi')");
    await postgres.query("INSERT INTO absensi_siswa(id,sesi_id,jadwal_id,tanggal,siswa_id,kelas_id,status,oleh_nama) VALUES(90,70,50,'2027-01-06',30,20,'A','Guru Pagi'),(91,70,50,'2027-01-06',31,20,'H','Guru Pagi')");
    await postgres.query("INSERT INTO asesmen_instrumen(kode,nama,tipe,aktif,versi) VALUES('akpd','AKPD','likert4',1,1)");
    await postgres.query(`INSERT INTO asesmen_hasil(kode,siswa_id,nama,kelas_id,skor,tanggal)
      VALUES('akpd',30,'Alya',20,'{"dim":{"pribadi":{"sum":3,"count":1}}}','2027-01-06')`);
  });
  await postgres.withSchema('tenant_702', async () => {
    await postgres.query("INSERT INTO tahun_ajaran(id,nama,aktif) VALUES(1,'Other',1)");
    await postgres.query("INSERT INTO absensi_siswa(id,siswa_id,tanggal,status) VALUES(90,999,'2027-01-06','A')");
  });
}
async function call(mounted, method, route, body = {}, query = {}) {
  const handler = mounted.routes.get(`${method} ${route}`);
  assert.ok(handler, `route registered ${method} ${route}`);
  const res = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; }
  };
  await handler({ body, headers: {} }, res, query);
  return res;
}

test('PostgreSQL attendance recaps preserve contracts, exports, deletion confirmation and tenant isolation', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  await seed(postgres);
  const mounted = mount(postgres);
  try {
    assert.ok(mounted.markers.length >= 13);
    assert.ok(mounted.markers.every(option => option && option.postgresTenant === true));
    let response = await call(mounted, 'GET', '/api/rekap/absensi-guru', {}, {
      periode: 'harian', tanggal: '2027-01-06', ta: 5
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.rows.length, 2);
    assert.equal(response.body.guru[0].H, 1);
    assert.equal(response.body.guru[0].A, 1);
    response = await call(mounted, 'GET', '/api/rekap/absensi-guru/cetak', {}, {
      periode: 'harian', tanggal: '2027-01-06', ta: 5
    });
    assert.match(response.body, /Ringkasan per Guru/);
    response = await call(mounted, 'GET', '/api/rekap/absensi-siswa', {}, {
      periode: 'harian', tanggal: '2027-01-06', ta: 5, kelas: 20, mapel: 40
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.siswa.length, 3);
    assert.equal(response.body.siswa.find(row => row.nama === 'Dina').total, 0);
    assert.equal(response.body.siswa_list.length, 4);
    assert.equal(response.body.total.A, 1);
    assert.equal(response.body.total.H, 1);
    response = await call(mounted, 'GET', '/api/rekap/ranking', {}, {
      periode: 'harian', tanggal: '2027-01-06', ta: 5, kelas: 20
    });
    assert.equal(response.body.ranking.alfa[0].nama, 'Alya');
    response = await call(mounted, 'GET', '/api/rekap/absensi-siswa/export', {}, {
      periode: 'harian', tanggal: '2027-01-06', ta: 5, kelas: 20
    });
    assert.equal(response.status, 200);
    assert.match(response.headers['Content-Disposition'], /rekap-absensi-siswa/);
    response = await call(mounted, 'GET', '/api/rekap/absensi-siswa/cetak', {}, {
      periode: 'harian', tanggal: '2027-01-06', ta: 5, kelas: 20
    });
    assert.equal(response.status, 200);
    assert.match(response.body, /Rekap Absensi Siswa/);

    response = await call(mounted, 'POST', '/api/rekap/absensi-siswa/hapus', {
      ids: [90], pin: 'wrong'
    });
    assert.equal(response.status, 400);
    response = await call(mounted, 'POST', '/api/rekap/absensi-siswa/hapus', {
      ids: '90', pin: 'secret'
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.dihapus, 1);
    const snapshot = await postgres.withSchema('tenant_701', () => postgres.query(
      "SELECT payload FROM rekap_hapus_snapshot WHERE kind='absensi-siswa'"
    ));
    assert.equal(snapshot.rowCount, 1);
    const otherTenant = await postgres.withSchema('tenant_702', () => postgres.query('SELECT COUNT(*) AS count FROM absensi_siswa'));
    assert.equal(Number(otherTenant.rows[0].count), 1);
    assert.equal(mounted.audit.length, 1);

    response = await call(mounted, 'POST', '/api/rekap/absensi-siswa/hapus', {
      siswa_ids: [31], pin: 'secret', periode: 'harian', tanggal: '2027-01-06', ta: 5, kelas: 20, mapel: 40
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.dihapus, 1);
    const remainingStudent = await postgres.withSchema('tenant_701', () => postgres.query('SELECT COUNT(*) AS count FROM absensi_siswa'));
    assert.equal(Number(remainingStudent.rows[0].count), 0);

    response = await call(mounted, 'POST', '/api/rekap/absensi-guru/hapus', {
      pin: 'secret', items: [{ jadwal_id: 50, tanggal: '2027-01-06', abaikan_rekap: true }]
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.dihapus, 2);
    assert.equal(response.body.absensi_dihapus, 1);
    assert.equal(response.body.alfa_dikeluarkan, 1);
    const ignored = await postgres.withSchema('tenant_701', () => postgres.query('SELECT COUNT(*) AS count FROM absensi_guru_abaikan'));
    assert.equal(Number(ignored.rows[0].count), 1);

    response = await call(mounted, 'POST', '/api/rekap/absensi-guru/hapus-filter', {
      pin: 'secret', dari: '2027-01-06', sampai: '2027-01-06', guru: 8
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.dihapus, 1);
    const remaining = await postgres.withSchema('tenant_701', () => postgres.query('SELECT COUNT(*) AS count FROM absensi_guru'));
    assert.equal(Number(remaining.rows[0].count), 0);
  } finally {
    await engine.close();
  }
});

test('PostgreSQL monthly recap enforces wali scope and WA preview/manual Fonnte-safe fallback', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  await seed(postgres);
  const mounted = mount(postgres);
  try {
    let response = await call(mounted, 'GET', '/api/rekap-bulanan', {}, { bulan: '2027-01', kelas: 20, ta: 5 });
    assert.equal(response.status, 200);
    assert.equal(response.body.kelas.nama, 'X RPL');
    assert.equal(response.body.siswa.length, 3);
    assert.equal(response.body.total.A, 1);
    assert.equal(response.body.asesmen[0].jumlah_terisi, 1);
    assert.equal(response.body.asesmen[0].utama.label, 'Bidang Pribadi');

    response = await call(mounted, 'GET', '/api/rekap-bulanan/cetak', {}, { bulan: '2027-01', kelas: 20, ta: 5 });
    assert.equal(response.status, 200);
    assert.match(response.body, /Poin Pelanggaran/);
    response = await call(mounted, 'GET', '/api/rekap-bulanan/export', {}, { bulan: '2027-01', kelas: 20, ta: 5 });
    assert.equal(response.status, 200);
    assert.match(response.headers['Content-Disposition'], /\.xlsx"/);
    response = await call(mounted, 'GET', '/api/rekap-bulanan/word', {}, { bulan: '2027-01', kelas: 20, ta: 5 });
    assert.equal(response.status, 200);
    assert.match(response.headers['Content-Disposition'], /\.doc"/);
    assert.match(response.body, /Nama Siswa/);

    mounted.context.user = { id: 9, nama: 'Wali', role: 'wali_kelas', roles: '["wali_kelas"]', pass_hash: 'hash:x' };
    response = await call(mounted, 'GET', '/api/rekap-bulanan', {}, { bulan: '2027-01', kelas: 21, ta: 5 });
    assert.equal(response.status, 400);
    response = await call(mounted, 'GET', '/api/rekap-bulanan', {}, { bulan: '2027-01', kelas: 20, ta: 5 });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.kelas_list.map(row => Number(row.id)), [20]);
    mounted.context.user = { id: 8, nama: 'Admin PG', role: 'admin', roles: '["admin"]', pass_hash: 'hash:secret' };

    response = await call(mounted, 'POST', '/api/rekap-absensi/pengaturan', {
      aktif: true, jam: '15:00', hari: [1,2,3,4,5], auto_poin: false
    });
    assert.equal(response.status, 200);
    response = await call(mounted, 'GET', '/api/rekap-absensi/pengaturan');
    assert.equal(response.body.config.aktif, true);
    assert.deepEqual(response.body.config.hari, [1,2,3,4,5]);
    response = await call(mounted, 'GET', '/api/rekap-absensi/wa/preview', {}, { tanggal: '2027-01-06', kelas: 20 });
    assert.equal(response.status, 200);
    assert.equal(response.body.satu, true);
    assert.match(response.body.pesan, /REKAP ABSENSI HARIAN/);
    response = await call(mounted, 'POST', '/api/rekap-absensi/wa/kirim', { tanggal: '2027-01-06' });
    assert.equal(response.status, 200);
    assert.equal(response.body.gateway, false);
    assert.equal(response.body.tautan.length, 1);
    await postgres.withSchema('tenant_701', async () => {
      await postgres.query(`INSERT INTO settings(key,value) VALUES
        ('wa_aktif','1'),('wa_gateway_url','https://api.fonnte.com/send'),('wa_provider','fonnte'),('wa_gateway_token','fake-token')
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
    });
    const sentRequests = [];
    mounted.api.fetch = async (url, options) => {
      sentRequests.push({ url, options });
      return { ok: true, status: 200, text: async () => '{"status":true}' };
    };
    response = await call(mounted, 'POST', '/api/rekap-absensi/wa/kirim', { tanggal: '2027-01-06' });
    assert.equal(response.status, 200);
    assert.equal(response.body.gateway, true);
    assert.equal(response.body.terkirim, 1);
    assert.equal(sentRequests.length, 1);
    assert.equal(sentRequests[0].url, 'https://api.fonnte.com/send');
    assert.equal(sentRequests[0].options.headers.Authorization, 'fake-token');
    assert.match(sentRequests[0].options.body, /target=62812345678/);
    await postgres.withSchema('tenant_701', async () => {
      await postgres.query(`INSERT INTO settings(key,value) VALUES
        ('wa_gateway_url','https://gateway.example.test/send'),('wa_provider','generik'),
        ('wa_gateway_token','secret-generic'),('wa_gateway_header','X-API-Key'),
        ('wa_gateway_prefix','Token '),('wa_gateway_payload','{"phone":"{phone}","message":"{message}"}')
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
    });
    response = await call(mounted, 'POST', '/api/rekap-absensi/wa/kirim', { tanggal: '2027-01-06' });
    assert.equal(response.status, 200);
    assert.equal(response.body.gateway, true);
    assert.equal(sentRequests.length, 2);
    assert.equal(sentRequests[1].url, 'https://gateway.example.test/send');
    assert.equal(sentRequests[1].options.headers['X-API-Key'], 'Token secret-generic');
    assert.equal(JSON.parse(sentRequests[1].options.body).phone, '62812345678');
    await postgres.withSchema('tenant_701', () => postgres.query(
      "UPDATE settings SET value='invalid-json' WHERE key='wa_gateway_payload'"
    ));
    response = await call(mounted, 'POST', '/api/rekap-absensi/wa/kirim', { tanggal: '2027-01-06' });
    assert.equal(response.status, 200);
    assert.equal(sentRequests.length, 3);
    assert.deepEqual(JSON.parse(sentRequests[2].options.body).target, '62812345678');
    const logs = await postgres.withSchema('tenant_701', () => postgres.query('SELECT COUNT(*) AS count FROM wa_log'));
    assert.equal(Number(logs.rows[0].count), 8);
    assert.ok(mounted.authCalls.some(([feature, action]) => feature === 'rekap_bulanan' && action === 'view'));
    assert.ok(mounted.markers.every(option => option && option.postgresTenant === true));
  } finally {
    await engine.close();
  }
});

test('checkWaClass honors opt-in, gateway, day, time, and once-per-date with fake fetch', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  await seed(postgres);
  let date = '2027-01-06';
  let clock = '2027-01-06T08:59:00+07:00';
  const requests = [];
  const recap = rekapModule.createPostgresRekapData(postgres, {
    today: () => date,
    now: () => clock,
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200, text: async () => '{"status":true}' };
    }
  });
  try {
    assert.equal(typeof recap.checkWaClass, 'function');
    let result = await recap.checkWaClass(701);
    assert.equal(result.skip, 'nonaktif');
    await postgres.withSchema('tenant_701', async () => {
      await postgres.query(`INSERT INTO settings(key,value) VALUES
        ('absensi_wa_kelas_aktif','1'),('absensi_wa_kelas_hari','3'),('absensi_wa_kelas_jam','09:00'),
        ('sekolah_nama','Scheduler School') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
    });
    result = await recap.checkWaClass(701);
    assert.equal(result.skip, 'gateway');
    await postgres.withSchema('tenant_701', async () => {
      await postgres.query(`INSERT INTO settings(key,value) VALUES
        ('wa_aktif','1'),('wa_gateway_url','https://api.fonnte.com/send'),('wa_provider','fonnte'),
        ('wa_gateway_token','scheduler-token') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
    });
    result = await recap.checkWaClass(701);
    assert.equal(result.skip, 'belum-waktunya');
    await postgres.withSchema('tenant_701', () => postgres.query(
      "UPDATE settings SET value='2' WHERE key='absensi_wa_kelas_hari'"
    ));
    clock = '2027-01-06T09:00:00+07:00';
    result = await recap.checkWaClass(701);
    assert.equal(result.skip, 'bukan-hari-kerja');
    await postgres.withSchema('tenant_701', () => postgres.query(
      "UPDATE settings SET value='3' WHERE key='absensi_wa_kelas_hari'"
    ));
    result = await recap.checkWaClass(701);
    assert.equal(result.sent, true);
    assert.equal(result.tanggal, '2027-01-06');
    assert.equal(result.total, 2);
    assert.equal(result.terkirim, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.fonnte.com/send');
    result = await recap.checkWaClass(701);
    assert.equal(result.skip, 'sudah');
    assert.equal(requests.length, 1);
    await postgres.withSchema('tenant_701', async () => {
      await postgres.query("UPDATE settings SET value='4' WHERE key='absensi_wa_kelas_hari'");
      await postgres.query("INSERT INTO absensi_sesi(id,jadwal_id,tanggal,ta_id,mapel_id,kelas_ids,pencatat) VALUES(71,50,'2027-01-07',5,40,'[20]','Guru Pagi')");
      await postgres.query("INSERT INTO absensi_siswa(sesi_id,jadwal_id,tanggal,siswa_id,kelas_id,status,oleh_nama) VALUES(71,50,'2027-01-07',30,20,'A','Guru Pagi')");
    });
    date = '2027-01-07';
    clock = '2027-01-07T09:00:00+07:00';
    const parallel = await Promise.all([recap.checkWaClass(701), recap.checkWaClass(701)]);
    assert.equal(parallel.filter(item => item.sent).length, 1);
    assert.equal(parallel.filter(item => item.skip === 'sudah').length, 1);
    assert.equal(requests.length, 2);
    const markers = await postgres.withSchema('tenant_701', () => postgres.query(
      'SELECT tanggal,status FROM rekap_wa_scheduler'
    ));
    assert.deepEqual(markers.rows.map(row => [row.tanggal, row.status]), [
      ['2027-01-06', 'selesai'], ['2027-01-07', 'selesai']
    ]);
  } finally {
    await engine.close();
  }
});
