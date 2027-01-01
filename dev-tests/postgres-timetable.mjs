import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import dbm from '../db.js';
import timetableModule from '../postgres-timetable-data.js';
import mountTimetableRoutes from '../postgres-timetable-routes.js';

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

test('AI timetable PostgreSQL tenant routes generate, apply, configure, manage loads/rooms, and fail closed', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  await postgres.createTenantSchema(711);
  await postgres.withSchema('tenant_711', async () => {
    await postgres.query("INSERT INTO tahun_ajaran(id,nama,aktif) VALUES(5,'2026/2027',1)");
    await postgres.query(`INSERT INTO settings(key,value) VALUES
      ('ta_aktif','5'),('jadwal_hari','[1]'),
      ('jadwal_sesi','[{"idx":1,"no":1,"label":"Jam ke-1","mulai":"08:00","selesai":"08:45"}]')`);
    await postgres.query(`INSERT INTO users(id,nama,username,pass_hash,role,aktif,roles)
      VALUES(8,'Guru Satu','guru-satu','x','guru',1,'["guru"]'),
      (10,'Admin Uji','admin-uji','x','admin',1,'["admin"]')`);
    await postgres.query("INSERT INTO kelas(id,nama,tingkat,tahun_ajaran_id) VALUES(20,'X RPL','X',5)");
    await postgres.query("INSERT INTO mapel(id,kode,nama,aktif,max_jam_hari) VALUES(40,'MTK','Matematika',1,2)");
    await postgres.query("INSERT INTO guru_mapel(guru_id,mapel_id) VALUES(8,40)");
    await postgres.query("INSERT INTO jadwal_beban(ta_id,kelas_id,mapel_id,guru_id,jam_minggu,ruang) VALUES(5,20,40,8,1,'')");
  });
  const audits = [];
  const identity = { async recordTenantAudit(...args) { audits.push(args); } };
  const tenantData = {
    async resolveYear(_tenantId, requested) {
      return { selected: { id: Number(requested) || 5, nama: '2026/2027' } };
    },
    async scheduleSettings() {
      return { config: {
        hari: [1], sesi: [{ idx: 1, no: 1, label: 'Jam ke-1', mulai: '08:00', selesai: '08:45' }],
        sesiHari: {}, maxMapelJam: 2, maxGuruJam: 8
      } };
    }
  };
  const routes = new Map();
  const markers = [];
  let context = { scope: 'tenant', tenant: { id: 711 }, user: { id: 10, nama: 'Admin Uji', role: 'admin' } };
  const json = (_res, status, body) => { _res.status = status; _res.body = body; return body; };
  const fail = (_res, status, message, extra) => {
    _res.status = status;
    _res.body = { ok: false, error: message, ...(extra || {}) };
    return _res.body;
  };
  const service = timetableModule.createPostgresTimetableData(
    postgres, identity, tenantData, dbm, { now: () => '2027-01-05T01:00:00.000Z' }
  );
  mountTimetableRoutes({
    timetableData: service,
    get(route, handler, option) { routes.set(`GET ${route}`, handler); markers.push(option); },
    post(route, handler, option) { routes.set(`POST ${route}`, handler); markers.push(option); },
    async authorized(_req, res) {
      if (!context) { fail(res, 401, 'Sesi sekolah berakhir.'); return null; }
      return context;
    },
    readBody: async req => req.body || {},
    ipOf: () => '127.0.0.1', json, fail
  });
  async function call(method, route, body = {}, query = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.ok(handler, `${method} ${route} registered`);
    const res = {};
    await handler({ body, query, headers: {} }, res, query);
    return res;
  }

  try {
    assert.equal(markers.length, 10);
    assert.ok(markers.every(option => option && option.postgresTenant === true));
    let response = await call('GET', '/api/jadwal/ai/konfigurasi', {}, { ta: 5 });
    assert.equal(response.status, 200);
    assert.equal(response.body.ringkasan.beban_total, 1);
    assert.equal(response.body.guru.find(row => Number(row.guru_id) === 8).mapel[0].kode, 'MTK');

    response = await call('POST', '/api/jadwal/ai/konfigurasi', {
      ta: 5, mode: 'ganti', kelas_ids: [20], aturan: { sebar_mapel_berat: 0 }, seed: 7
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.pengaturan.mode, 'ganti');

    response = await call('POST', '/api/jadwal/ai/generate', {}, { ta: 5 });
    assert.equal(response.status, 200);
    assert.equal(response.body.hasil.slots.length, 1);
    assert.equal(response.body.hasil.slots[0].kelas_ids[0], 20);
    response = await call('GET', '/api/jadwal/ai/terakhir');
    assert.equal(response.status, 200);
    assert.equal(response.body.info.slot, 1);

    response = await call('POST', '/api/jadwal/ai/apply', { ta: 5 });
    assert.equal(response.status, 200);
    assert.equal(response.body.masuk, 1);
    let slots = await postgres.withSchema('tenant_711', () => postgres.query('SELECT * FROM jadwal WHERE ta_id=5'));
    assert.equal(slots.rowCount, 1);
    const originalSlotId = Number(slots.rows[0].id);
    await postgres.withSchema('tenant_711', async () => {
      await postgres.query("INSERT INTO siswa(id,nama,kelas_id,status) VALUES(30,'Siswa A',20,'aktif')");
      const session = await postgres.query(
        `INSERT INTO absensi_sesi(jadwal_id,tanggal,token,ta_id,mapel_id,guru_id,kelas_ids,created_at)
         VALUES($1,'2027-01-05','tok',5,40,8,'[20]','2027-01-05') RETURNING id`,
        [originalSlotId]
      );
      await postgres.query(
        `INSERT INTO absensi_siswa(sesi_id,jadwal_id,tanggal,siswa_id,kelas_id,status,created_at)
         VALUES($1,$2,'2027-01-05',30,20,'A','2027-01-05')`,
        [Number(session.rows[0].id), originalSlotId]
      );
      await postgres.query(
        `INSERT INTO absensi_pencatat(sesi_id,jadwal_id,tanggal,siswa_id,nama,kelas,created_at)
         VALUES($1,$2,'2027-01-05',30,'Siswa A','X RPL','2027-01-05')`,
        [Number(session.rows[0].id), originalSlotId]
      );
      await postgres.query(
        `INSERT INTO kejadian(siswa_id,tanggal,sumber,ref_id) VALUES(30,'2027-01-05','absensi',1)`
      );
    });

    response = await call('POST', '/api/jadwal/ai/apply', { ta: 5 });
    assert.equal(response.status, 200);
    assert.equal(response.body.dihapus, 1);
    const cascade = await postgres.withSchema('tenant_711', async () => ({
      slots: await postgres.query('SELECT id FROM jadwal WHERE ta_id=5'),
      sessions: await postgres.query('SELECT id FROM absensi_sesi'),
      students: await postgres.query('SELECT id FROM absensi_siswa'),
      recorders: await postgres.query('SELECT id FROM absensi_pencatat'),
      points: await postgres.query("SELECT id FROM kejadian WHERE sumber='absensi'")
    }));
    assert.equal(cascade.slots.rowCount, 1);
    assert.notEqual(Number(cascade.slots.rows[0].id), originalSlotId);
    assert.equal(cascade.sessions.rowCount, 0);
    assert.equal(cascade.students.rowCount, 0);
    assert.equal(cascade.recorders.rowCount, 0);
    assert.equal(cascade.points.rowCount, 0);

    response = await call('POST', '/api/jadwal/ai/guru', {
      ta: 5, items: [{ guru_id: 8, max_jam: 28, tidak_hadir: [5], catatan: 'Batas' }]
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.guru.find(row => Number(row.guru_id) === 8).max_jam, 28);
    response = await call('POST', '/api/jadwal/ai/beban', {
      ta: 5, items: [{ kelas_id: 20, mapel_id: 40, guru_id: 8, jam_minggu: 0 }]
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.hapus, 1);

    response = await call('POST', '/api/jadwal/ai/beban/sinkron', {}, { ta: 5 });
    assert.equal(response.status, 200);
    assert.equal(response.body.beban[0].jam_minggu, 1);
    response = await call('POST', '/api/jadwal/ai/ruang', {
      nama: 'Lab PG', jenis: 'lab', kapasitas: 24, aktif: 1
    });
    assert.equal(response.status, 200);
    const roomId = response.body.id;
    response = await call('POST', '/api/jadwal/ai/ruang', { id: roomId, nama: 'Lab Baru', jenis: 'lab', aktif: 1 });
    assert.equal(response.status, 200);
    assert.equal(response.body.ruang[0].nama, 'Lab Baru');
    response = await call('POST', '/api/jadwal/ai/ruang/hapus', { id: roomId });
    assert.equal(response.status, 200);
    assert.ok(audits.length >= 7);

    context = null;
    response = await call('GET', '/api/jadwal/ai/konfigurasi');
    assert.equal(response.status, 401);
    context = { scope: 'tenant', tenant: { id: 711 }, user: { id: 10, nama: 'Admin Uji', role: 'admin' } };
    await postgres.withSchema('tenant_711', () => postgres.query('DROP TABLE jadwal_beban'));
    response = await call('GET', '/api/jadwal/ai/konfigurasi');
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
  } finally {
    await postgres.close();
  }
});
