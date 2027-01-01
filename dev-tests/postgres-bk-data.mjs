import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import bkDataModule from '../postgres-bk-data.js';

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

test('PostgreSQL BK complaints require exact tenant token and DOB identity', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const audits = [];
  const identity = {
    async recordTenantAudit(...values) { audits.push(values); }
  };
  const dbm = {
    TRASH_DAYS: 30,
    ASESMEN_KATEGORI: {
      akpd: [{ key: 'belajar', label: 'Bidang Belajar' }],
      riasec: [{ key: 'R', label: 'Realistic' }, { key: 'I', label: 'Investigative' }]
    }
  };
  const bk = bkDataModule.createPostgresBkData(postgres, identity, dbm, {
    now: () => '2027-01-01 08:00:00',
    today: () => '2027-01-01',
    tenantKode: tenantId => String(1000 + tenantId).slice(-4)
  });
  const tenantId = 88;
  await postgres.createTenantSchema(tenantId);
  await postgres.withSchema(postgres.schemaForTenantId(tenantId), async () => {
    await postgres.query(`INSERT INTO settings(key,value,tenant_kode) VALUES
      ('sekolah_nama','SMK PG','1088'),('ta_aktif','1','1088')`);
    await postgres.query(`INSERT INTO tahun_ajaran(id,nama,aktif,created_at)
      VALUES(1,'2026/2027',1,'2027-01-01')`);
    await postgres.query(`INSERT INTO users(id,nama,username,pass_hash,role,aktif,aduan_token)
      VALUES(7,'Guru BK','gubk','hash','guru_bk',1,'1088.aduan.valid'),
        (8,'Guru BK Lain','gubk2','hash','guru_bk',1,'1088.aduan.other')`);
    await postgres.query(`INSERT INTO kelas(id,nama,tingkat,urut,tahun_ajaran_id)
      VALUES(11,'X RPL','X',1,1)`);
    await postgres.query(`INSERT INTO siswa(id,nama,nisn,kelas_id,status,tanggal_lahir,tahun_ajaran_id)
      VALUES(31,'Nanda Putra','NISN31',11,'aktif','2010-05-10',1)`);
  });

  assert.equal(await bk.aduanPublicResolve(tenantId, '1088.aduan.invalid'), null);
  assert.equal((await bk.aduanPublicResolve(tenantId, '1088.aduan.valid')).id, 7);
  await assert.rejects(
    bk.aduanSubmit(tenantId, '1088.aduan.valid', {
      siswa_id: 31, tanggal_lahir: '2010-05-11',
      kronologi: 'Terdapat kejadian kekerasan yang perlu ditindaklanjuti dengan jelas.'
    }),
    error => error.statusCode === 403
  );
  const submitted = await bk.aduanSubmit(tenantId, '1088.aduan.valid', {
    siswa_id: 31, tanggal_lahir: '2010-05-10',
    kronologi: 'Terdapat kejadian kekerasan yang perlu ditindaklanjuti dengan jelas.',
    jenis: 'Perundungan'
  });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.row.nama_siswa, 'Nanda Putra');
  await postgres.withSchema(postgres.schemaForTenantId(tenantId), () =>
    postgres.query(`INSERT INTO aduan(guru_id,token,siswa_id,nama_siswa,kelas_id,kelas_nama,
      kronologi,status,created_at) VALUES(8,'1088.aduan.other',31,'Nanda Putra',11,'X RPL',
      'Laporan milik kanal lain','baru','2027-01-01 09:00:00')`));
  const ownedRows = await bk.aduanRowsForOwner(tenantId, { id: 7 }, {}, 0);
  assert.equal(ownedRows.length, 1);
  assert.equal(ownedRows[0].guru_id, 7);
  assert.deepEqual(await bk.aduanRowsForOwner(tenantId, { id: 7 }, {}, ownedRows[0].id), [ownedRows[0]]);
  assert.deepEqual(await bk.aduanRowsForOwner(tenantId, { id: 7 }, {}, 9999), []);

  const search = await bk.publicStudentSearch(tenantId, 'Nan');
  assert.equal(search.length, 1);
  assert.equal(search[0].kelas_nama, 'X RPL');
  assert.equal(audits.length, 1, 'public complaint intake is audited without an account session');
});

test('PostgreSQL assessment is tenant-scoped and one submission per siswa', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const identity = { async recordTenantAudit() {} };
  const bk = bkDataModule.createPostgresBkData(postgres, identity, {
    ASESMEN_KATEGORI: {
      akpd: [{ key: 'belajar', label: 'Bidang Belajar' }]
    }
  }, {
    now: () => '2027-01-01 09:00:00',
    today: () => '2027-01-01',
    tenantKode: () => '1088'
  });
  const tenantId = 89;
  await postgres.createTenantSchema(tenantId);
  await postgres.withSchema(postgres.schemaForTenantId(tenantId), async () => {
    await postgres.query(`INSERT INTO asesmen_instrumen
      (kode,nama,deskripsi,petunjuk,tipe,aktif,token,token_aktif,versi,created_at)
      VALUES('akpd','AKPD','Deskripsi','Petunjuk','likert4',1,'1088.as.valid',1,1,'2027-01-01')`);
    await postgres.query(`INSERT INTO asesmen_soal
      (kode,nomor,teks,kategori,indikator,aktif,versi,created_at)
      VALUES('akpd',1,'Saya dapat mengatur waktu belajar','belajar','Manajemen',1,1,'2027-01-01')`);
    await postgres.query(`INSERT INTO siswa(id,nama,nisn,kelas_id,status,tanggal_lahir,tahun_ajaran_id)
      VALUES(31,'Nanda Putra','NISN31',11,'aktif','2010-05-10',1)`);
    await postgres.query(`INSERT INTO kelas(id,nama,tingkat,urut,tahun_ajaran_id)
      VALUES(11,'X RPL','X',1,1)`);
  });

  assert.equal(await bk.publicAsesmenResolve(tenantId, '1088.as.invalid'), null);
  const checked = await bk.publicAsesmenCek(tenantId, '1088.as.valid', {
    siswa_id: 31, tanggal_lahir: '2010-05-10'
  });
  assert.equal(checked.sudah, false);
  const saved = await bk.publicAsesmenSubmit(tenantId, '1088.as.valid', {
    siswa_id: 31, tanggal_lahir: '2010-05-10', jawaban: { 1: 4 }
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.row.skor ? JSON.parse(saved.row.skor).dim.belajar : null, { sum: 4, count: 1 });
  assert.equal(JSON.parse(saved.row.jawaban)[0].teks, 'Saya dapat mengatur waktu belajar');
  assert.equal(saved.ringkas.utama, 'Bidang Belajar');
  const already = await bk.publicAsesmenCek(tenantId, '1088.as.valid', {
    siswa_id: 31, tanggal_lahir: '2010-05-10'
  });
  assert.equal(already.sudah, true);
  assert.equal(already.hasil.ringkas.utama, 'Bidang Belajar');
  assert.equal(already.siswa.kelas, 'X RPL');
  const analysis = await bk.asesmenAnalisis(tenantId, 'akpd');
  assert.equal(analysis.analisis.bidang[0].key, 'belajar');
  assert.equal(analysis.analisis.program[0].program.length, 3);
  assert.equal(analysis.kelas_analisis[0].kelas, 'X RPL');

  const importResult = await bk.importAsesmenQuestions(
    tenantId, { id: 7, nama: 'Admin', role: 'admin' }, 'akpd',
    [{ teks: 'Saya menyusun target belajar', kategori: 'belajar', indikator: 'Perencanaan' }],
    'ganti'
  );
  assert.equal(importResult.versi, 2);
  assert.equal((await bk.asesmenSoal(tenantId, 'akpd')).rows.length, 1);
  await assert.rejects(
    bk.importAsesmenQuestions(tenantId, { id: 7 }, 'akpd',
      [{ teks: 'Soal kategori salah', kategori: 'unknown' }], 'ganti'),
    error => error.statusCode === 400
  );
  assert.equal((await bk.asesmenSoal(tenantId, 'akpd')).rows.length, 1,
    'invalid import leaves existing bank intact');
  await assert.rejects(
    bk.publicAsesmenSubmit(tenantId, '1088.as.valid', {
      siswa_id: 31, tanggal_lahir: '2010-05-10', jawaban: { 1: 4 }
    }),
    error => error.statusCode === 409
  );
  const deleted = await bk.deleteAsesmenHasil(
    tenantId, { id: 7, nama: 'Admin', role: 'admin' }, [saved.row.id], ''
  );
  assert.equal(deleted.jumlah, 1);
  const replacementQuestion = (await bk.asesmenSoal(tenantId, 'akpd')).rows[0];
  const again = await bk.publicAsesmenSubmit(tenantId, '1088.as.valid', {
    siswa_id: 31, tanggal_lahir: '2010-05-10', jawaban: { [replacementQuestion.id]: 3 }
  });
  assert.equal(again.ok, true);
});
