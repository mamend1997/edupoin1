import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import identityModule from '../postgres-identity.js';
import tenantDataModule from '../postgres-tenant-data.js';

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

test('PostgreSQL tenant master, student reads, and transactional core writes', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const audits = [];
  const deletedSessions = [];
  const identity = {
    async recordTenantAudit(...values) { audits.push(values); },
    async sessionDeleteTenantUser(...values) { deletedSessions.push(values); }
  };
  const dbm = {
    HARI_LABEL: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'],
    HARI_LABEL: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'],
    DEFAULT_HARI: [1, 2, 3, 4, 5, 6],
    DEFAULT_SESI: [
      { label: 'Jam ke-1', mulai: '07:00', selesai: '07:45', istirahat: 0 },
      { label: 'Jam ke-2', mulai: '07:45', selesai: '08:30', istirahat: 0 }
    ],
    normSesi: rows => rows.map(row => ({
      label: row.label || 'Jam', mulai: row.mulai, selesai: row.selesai,
      istirahat: row.istirahat ? 1 : 0
    })),
    sesiBernomor: rows => {
      let number = 0;
      return rows.map((row, index) => ({
        ...row, idx: index, no: row.istirahat ? null : ++number
      }));
    },
    jamMenit: value => {
      const match = /^(\d{2}):(\d{2})$/.exec(String(value));
      if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
      return Number(match[1]) * 60 + Number(match[2]);
    },
    SETTINGS_DEFAULT: {
      ta_aktif: '', status_rules: '', sanksi_rules: '', lokasi_list: '',
      jenjang_pendidikan: 'SMK', tingkat_mode: 'jenjang', tingkat_custom: '',
      form_config: '', jurnal_config: ''
    },
    DEFAULT_STATUS: [
      { key: 'aman', label: 'Aman', min: 0, max: 9 },
      { key: 'kritis', label: 'Kritis', min: 10, max: null }
    ],
    SANKSI_DEFAULT: [{ id: 'sp1', min: 10, label: 'SP 1', surat: 'sp1', catatan: 'Teguran' }],
    TINGKAT_PER_JENJANG: { SMK: ['X', 'XI', 'XII'] },
    JENJANG: ['SMK', 'SMA', 'SMP', 'SD'],
    JENJANG_LABEL: { SMK: 'SMK' },
    TINGKAT_MODE: [{ key: 'jenjang', label: 'Jenjang' }, { key: 'angka', label: 'Angka' }],
    angkaTingkat: value => ({ X: 10, XI: 11, XII: 12 })[String(value).toUpperCase()] || Number(value) || 0,
    formatTingkat: (value, mode) => mode === 'angka' ? String(value) : String(value),
    gantiTingkatNama: (name, oldLevel, newLevel) =>
      String(name).replace(new RegExp(`(^|[^A-Za-z0-9])${oldLevel}(?=$|[^A-Za-z0-9])`), `$1${newLevel}`),
    LOKASI_DEFAULT: ['Kelas', 'Lainnya'],
    TL_JENIS: ['Konseling'],
    TL_STATUS: [{ key: 'selesai', label: 'Selesai' }],
    FEATURES: [
      { key: 'dashboard', label: 'Dashboard', grup: 'Utama' },
      { key: 'siswa', label: 'Siswa', grup: 'Data' },
      { key: 'kelas', label: 'Kelas', grup: 'Data' },
      { key: 'kategori', label: 'Kategori', grup: 'Data' }
    ],
    ROLES: ['admin', 'guru', 'wali_kelas'],
    ROLE_LABEL: { admin: 'Administrator', guru: 'Guru', wali_kelas: 'Wali Kelas' },
    RESET_SCOPE: [
      { key: 'kejadian', label: 'Riwayat kejadian' },
      { key: 'jurnal', label: 'Jurnal' },
      { key: 'tindak_lanjut', label: 'Tindak lanjut' },
      { key: 'surat_log', label: 'Surat' },
      { key: 'wa_log', label: 'WhatsApp' }
    ],
    ACTIONS: ['view', 'write', 'delete'],
    TRASH_DAYS: 30,
    TRASH_TABEL: ['siswa', 'kelas', 'kejadian', 'kategori', 'tindak_lanjut', 'jurnal', 'bk_layanan'],
    ORPHAN_CHECKS: [{
      key: 'siswa_tanpa_kelas', tabel: 'siswa', label: 'Siswa tanpa kelas',
      sql: 'SELECT s.id,s.nama FROM siswa s WHERE s.kelas_id IS NULL'
    }],
    JENJANG: ['SMK', 'SMA'],
    DEFAULT_NAV: [{ key: 'dashboard', label: 'Dashboard', icon: 'LayoutDashboard' }],
    BOTTOM_NAV_DEFAULT: { admin: ['dashboard'], guru: ['kejadian', 'absensi_guru', 'jurnal'] },
    BOTTOM_NAV_MAX: 5,
    ACTIONS: ['view', 'write', 'delete'],
    BACKUP_TABLES: [
      'settings', 'users', 'permissions', 'tahun_ajaran', 'kelas', 'siswa', 'kategori',
      'kejadian', 'tindak_lanjut', 'jurnal', 'wa_log', 'surat_log', 'audit', 'trash',
      'demo_rows', 'uploads', 'feedback', 'bk_jenis', 'bk_layanan', 'aduan',
      'asesmen_instrumen', 'asesmen_soal', 'asesmen_hasil'
    ],
    userRoleList: account => [account.role],
    roleLabelOf: account => account.role,
    sanksiOf: points => points >= 10 ? { label: 'SP 1' } : null
  };
  const tenantData = tenantDataModule.createPostgresTenantData(
    postgres, identity, dbm, {
      now: () => '2027-01-01 08:00:00',
      hashPassword: value => `hashed:${value}`,
      verifyPassword: async (value, hash) => value === 'oldpass' && hash === 'hash',
      normalizePhone: value => String(value).replace(/\D/g, ''),
      settingKeys: () => [
        'sekolah_nama', 'sekolah_npsn', 'sekolah_email', 'sekolah_website',
        'upload_max_kb', 'storage_quota_mb', 'form_config', 'lokasi_list',
        'jurnal_config', 'nav_ui', 'ta_aktif'
      ],
      globalAppName: () => 'EduPoin',
      isWebsite: value => !value || /^[\w.-]+\.[a-z]{2,}/i.test(value),
      normalizeWebsite: value => value && !/^https?:\/\//i.test(value) ? `https://${value}` : value
    }
  );
  const tenantId = 711;
  const user = { id: 8, nama: 'Admin', role: 'admin' };

  try {
    const schema = await postgres.createTenantSchema(tenantId);
    await postgres.withSchema(schema, async () => {
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES
         ('ta_aktif','1','0711'),('lokasi_list','[\"Kelas\"]','0711'),
         ('jurnal_config','{\"auto_poin\":true}','0711'),('portal_aktif','1','0711'),
         ('sekolah_nama','Sekolah Uji PostgreSQL','0711'),('sekolah_alamat','Alamat Uji','0711')`
      );
      await postgres.query(
        `INSERT INTO tahun_ajaran(id,nama,tanggal_mulai,tanggal_selesai,aktif,created_at)
         VALUES(1,'2026/2027','2026-07-01','2027-06-30',1,'2027-01-01')`
      );
      await postgres.query(
        `INSERT INTO users(id,nama,username,pass_hash,role,aktif)
         VALUES(8,'Admin','admin','hash','admin',1),(9,'Wali A','wali-a','hash','wali_kelas',1),
               (10,'Wali B','wali-b','hash','wali_kelas',1)`
      );
      await postgres.query(
        `INSERT INTO kelas(id,nama,tingkat,wali_id,urut,tahun_ajaran_id)
         VALUES(11,'X RPL','X',9,1,1),(12,'X DKV','X',10,2,1)`
      );
      await postgres.query(
        `INSERT INTO kategori(id,nama,jenis,poin,aktif,urut)
         VALUES(21,'Terlambat','pelanggaran',10,1,1)`
      );
      await postgres.query(
        `INSERT INTO siswa(id,nama,nis,nisn,kelas_id,gender,status,tahun_ajaran_id,tanggal_lahir)
         VALUES(31,'Siswa Satu','NIS-31','NISN-31',11,'L','aktif',1,'2011-03-04'),
               (32,'Siswa Dua','NIS-32','NISN-32',12,'P','aktif',1,'2011-05-06')`
      );
      await postgres.query(
        `INSERT INTO kejadian(siswa_id,kategori_id,judul,jenis,poin,tanggal,ta_id,semester)
         VALUES(31,21,'Terlambat','pelanggaran',10,'2026-08-01',1,'ganjil')`
      );
    });

    const master = await tenantData.master(tenantId);
    assert.equal(master.kelas.length, 2);
    assert.equal(master.kategori[0].nama, 'Terlambat');
    assert.equal(master.tahun[0].nama, '2026/2027');
    assert.deepEqual(master.lokasi, ['Kelas', 'Lainnya']);
    const boot = await tenantData.bootstrap(tenantId, user);
    assert.equal(boot.permissions.siswa.write, 1);
    assert.equal(boot.bottom_nav[0].key, 'dashboard');
    assert.equal(boot.tahun[0].id, 1);

    const list = await tenantData.students(tenantId, { ta: '1', statusSiswa: 'aktif' }, user);
    assert.equal(list.rows.length, 2);
    assert.equal(list.rows[0].pel, 10);
    assert.equal(list.rows[0].status.label, 'Kritis');
    const dashboard = await tenantData.dashboard(tenantId, { ta: '1', semester: 'ganjil' }, user);
    assert.equal(dashboard.kpi.siswa, 2);
    assert.equal(dashboard.kpi.pelanggaran, 1);
    assert.equal(dashboard.kpi.totalPel, 10);
    assert.equal(dashboard.distribusi.find(row => row.label === 'Kritis').jumlah, 1);
    assert.equal(dashboard.pola.total, 1);
    const pointReport = await tenantData.reportRows(
      tenantId, { ta: '1', semester: 'ganjil', kelas: '11' }, user
    );
    assert.equal(pointReport.filters.taId, 1);
    assert.equal(pointReport.rows.length, 1);
    assert.equal(pointReport.rows[0].nama, 'Siswa Satu');
    assert.match(pointReport.rows[0].keterangan, /Pelanggaran: Terlambat/);
    const publicCheck = await tenantData.publicStudentCheck(tenantId, 'siswa satu', '2011-03-04');
    assert.equal(publicCheck.ok, true, JSON.stringify(publicCheck));
    assert.equal(publicCheck.sekolah.nama, 'Sekolah Uji PostgreSQL');
    assert.equal(publicCheck.siswa.kelas, 'X RPL');
    assert.equal(publicCheck.siswa.pel, 10);
    assert.equal(publicCheck.siswa.status, 'aktif');
    assert.equal(publicCheck.peringkat[0].nama, 'Terlambat');
    assert.equal(publicCheck.riwayat[0].ta_nama, '2026/2027');
    assert.equal(
      (await tenantData.publicStudentCheck(tenantId, 'Siswa Satu', '2011-03-05')).status,
      404
    );
    await tenantData.saveSettingValues(tenantId, user, { portal_aktif: '0' });
    assert.equal(
      (await tenantData.publicStudentCheck(tenantId, 'Siswa Satu', '2011-03-04')).status,
      403
    );
    await tenantData.saveSettingValues(tenantId, user, { portal_aktif: '1' });
    const options = await tenantData.studentOptions(tenantId, { q: 'Siswa' }, user);
    assert.equal(options.total, 2);
    assert.equal(options.rows[0].kelas_nama, 'X RPL');
    const detection = await tenantData.detection(tenantId, 1, user);
    assert.equal(detection.list[0].id, 31);
    assert.equal(detection.list[0].level, 'kritis');
    assert.equal(detection.riwayat.length, 1);
    const activity = await tenantData.activityHistory(tenantId, { ta: 1 }, user);
    assert.equal(activity.length, 1);
    assert.equal(activity[0].sumber, 'kejadian');
    const analytics = await tenantData.analytics(tenantId, { ta: 1 }, user);
    assert.equal(analytics.total, 1);
    assert.equal(analytics.byDay[6].jml, 1);
    assert.equal(analytics.perKategori[0].label, 'Terlambat');
    const calendar = await tenantData.disciplineCalendar(
      tenantId, { ta: 1, bulan: '2026-08', kelas: 11 }, user
    );
    assert.equal(calendar.ringkas.pelanggaran, 1);
    assert.equal(calendar.days['2026-08-01'].items[0].siswa_nama, 'Siswa Satu');
    assert.equal(calendar.kelas[0].nama, 'X RPL');
    const checklist = await tenantData.setupChecklist(tenantId);
    assert.equal(checklist.total, 7);
    assert.equal(checklist.stages.students.complete, true);
    assert.deepEqual(await tenantData.orphanData(tenantId), []);
    await postgres.withSchema(schema, () => postgres.query(
      "INSERT INTO siswa(id,nama,status) VALUES(33,'Siswa Orphan','aktif')"
    ));
    const orphanChecks = await tenantData.orphanData(tenantId);
    assert.equal(orphanChecks[0].rows[0].id, 33);
    assert.equal(await tenantData.deleteOrphans(tenantId, user, [{
      tabel: 'siswa', ids: [33, 31]
    }]), 1);
    assert.deepEqual(await tenantData.orphanData(tenantId), []);
    const letter = await tenantData.issueStudentLetter(
      tenantId, user, 31, 'sp1', 'A4', '127.0.0.1'
    );
    assert.equal(letter.jenis, 'sp1');
    assert.match(letter.nomor, /^001\/SP-I\//);
    assert.equal(letter.riwayat.length, 1);
    assert.equal(await tenantData.issueStudentLetter(tenantId, user, 9999, 'sp1'), null);
    const settingsView = await tenantData.settingsView(tenantId);
    assert.equal(settingsView.ok, true);
    assert.equal(settingsView.settings.app_nama_global, 'EduPoin');
    const savedSettings = await tenantData.saveSettings(tenantId, user, {
      sekolah_nama: 'SMK PostgreSQL',
      sekolah_npsn: '12345678',
      sekolah_website: 'sekolah.example.test',
      lokasi_list: 'Kelas\nLapangan',
      form_config: { wajib_keterangan: 1 },
      jurnal_config: { auto_poin: 1 },
      upload_max_kb: 4096,
      storage_quota_mb: 1024
    }, '127.0.0.1');
    assert.equal(savedSettings.settings.sekolah_nama, 'SMK PostgreSQL');
    assert.equal(savedSettings.settings.sekolah_website, 'https://sekolah.example.test');
    assert.deepEqual(savedSettings.settings.lokasi, ['Kelas', 'Lapangan']);
    const settingCode = await postgres.withSchema(schema, () =>
      postgres.query("SELECT tenant_kode FROM settings WHERE key='sekolah_nama'")
    );
    assert.equal(settingCode.rows[0].tenant_kode, '0711');
    await assert.rejects(
      () => tenantData.saveSettings(tenantId, user, { sekolah_npsn: '123' }),
      /NPSN harus terdiri dari 8 digit/
    );
    const navigation = await tenantData.saveNavigation(
      tenantId, user, { dashboard: { label: 'Beranda', hidden: true, order: 4 } }, '127.0.0.1'
    );
    assert.equal(navigation.nav[0].label, 'Beranda');
    assert.equal(navigation.nav[0].hidden, true);
    assert.deepEqual(await tenantData.setActiveYear(tenantId, user, 1, '127.0.0.1'), { ok: true });
    await assert.rejects(() => tenantData.setActiveYear(tenantId, user, 999), /Tahun pelajaran tidak ditemukan/);
    const incidentList = await tenantData.incidents(
      tenantId, { ta: '1', semester: 'ganjil', classId: 11 }, user
    );
    assert.equal(incidentList.rows.length, 1);
    const incidentSaved = await tenantData.saveIncident(tenantId, user, {
      siswa_id: 31, kategori_id: 21, tanggal: '2026-09-01', semester: 'ganjil',
      keterangan: 'Catatan uji PostgreSQL'
    });
    assert.equal(incidentSaved.baris, 1);
    assert.equal(incidentSaved.hasil[0].siswa_id, 31);
    await assert.rejects(
      () => tenantData.saveIncident(tenantId, user, {
        siswa_id: 31, kategori_id: 999, tanggal: '2026-09-02', keterangan: 'uji validasi'
      }),
      /kategori poin tidak ditemukan/
    );
    const journalSaved = await tenantData.saveJournal(tenantId, user, {
      siswa_id: 31, kategori_id: 21, tanggal: '2026-09-03', jam: '10:15',
      lokasi: 'Kelas', keterangan: 'Catatan jurnal PostgreSQL'
    });
    assert.equal(journalSaved.baris, 1);
    assert.ok(journalSaved.kejadian_id > 0);
    const journals = await tenantData.journals(
      tenantId, { ta: '1', date: '2026-09-03' }, user
    );
    assert.equal(journals.rows.length, 1);
    assert.equal(journals.rows[0].siswa_nama, 'Siswa Satu');
    assert.equal(journals.lokasi[0], 'Kelas');
    const journalId = Number((await postgres.withSchema(schema, () =>
      postgres.query('SELECT id FROM jurnal LIMIT 1')
    )).rows[0].id);
    await assert.rejects(
      () => tenantData.deleteActivityHistory(
        tenantId, user, [{ sumber: 'jurnal', id: journalId }], { jurnal: false }
      ),
      error => error.statusCode === 403
    );
    const removedHistory = await tenantData.deleteActivityHistory(
      tenantId, user, [{ sumber: 'jurnal', id: journalId }], { jurnal: true }, '127.0.0.1'
    );
    assert.equal(removedHistory.jumlah, 1);
    assert.equal(removedHistory.ditolak, 0);
    const followUpSaved = await tenantData.saveFollowUp(tenantId, user, {
      siswa_id: 31, jenis: 'Konseling', hasil: 'Tindak lanjut uji PostgreSQL',
      tanggal: '2026-09-04 09:30', status: 'pemantauan'
    });
    assert.equal(followUpSaved.jumlah, 1);
    const followUps = await tenantData.followUps(tenantId, { status: 'pemantauan' }, user);
    assert.equal(followUps.rows.length, 1);
    assert.equal(followUps.stats.total, 1);
    assert.deepEqual(await tenantData.deleteFollowUp(
      tenantId, user, followUpSaved.id, '127.0.0.1'
    ), { ok: true });
    assert.equal((await tenantData.followUps(tenantId, {}, user)).stats.total, 0);
    const waliList = await tenantData.students(tenantId, { ta: '1' }, { id: 9, role: 'wali_kelas' });
    assert.deepEqual(waliList.rows.map(row => row.id), [31]);
    assert.equal((await tenantData.categories(tenantId))[0].dipakai, 3);
    const catalogs = await tenantData.importCatalogs(tenantId);
    assert.deepEqual(catalogs.kelas.map(row => row.id), [11, 12]);
    assert.ok(catalogs.wali.some(row => Number(row.id) === 9));
    assert.ok(catalogs.kategori.some(row => row.nama === 'Terlambat'));
    assert.ok(catalogs.siswa.some(row => Number(row.id) === 31));
    const importedStudents = await tenantData.importStudents(tenantId, user, [
      {
        nama: 'Siswa Impor', nis: 'NIS-IMPOR', nisn: 'NISN-IMPOR', kelas_id: 12,
        gender: 'P', tanggal_lahir: '2010-02-03', parent_phone: '0812-3456-7890'
      },
      { nama: 'Duplikat NISN', nis: 'NIS-OTHER', nisn: 'NISN-IMPOR', kelas_id: 12 },
      { nama: 'Tanggal Tidak Valid', nis: 'NIS-BAD-DATE', kelas_id: 12, tanggal_lahir: '2010-02-30' }
    ], '127.0.0.1');
    assert.equal(importedStudents.masuk, 1);
    assert.equal(importedStudents.dilewati, 2);
    const importedStudent = await postgres.withSchema(schema, () =>
      postgres.query("SELECT nisn,parent_phone,tahun_ajaran_id FROM siswa WHERE nama='Siswa Impor'")
    );
    assert.deepEqual(importedStudent.rows[0], {
      nisn: 'NISN-IMPOR', parent_phone: '081234567890', tahun_ajaran_id: 1
    });
    await assert.rejects(
      () => tenantData.importStudents(tenantId, user, [
        { nama: 'Rollback Import', nis: 'NIS-ROLLBACK', kelas_id: 12 },
        { nama: 'Kelas Hilang', nis: 'NIS-MISSING', kelas_id: 999 }
      ]),
      /Kelas tujuan siswa .* tidak ditemukan/
    );
    const rollbackStudent = await postgres.withSchema(schema, () =>
      postgres.query("SELECT id FROM siswa WHERE nama='Rollback Import'")
    );
    assert.equal(rollbackStudent.rows.length, 0);
    const importedClasses = await tenantData.importClasses(tenantId, user, [
      { nama: 'XI RPL', tingkat: 'XI', jurusan: 'RPL', wali_id: 9 },
      { nama: 'XI RPL', tingkat: 'XI', jurusan: 'RPL', wali_id: 9 },
      { nama: 'XI DKV', tingkat: 'XI', wali_id: 999 }
    ], '127.0.0.1');
    assert.equal(importedClasses.masuk, 1);
    assert.equal(importedClasses.dilewati, 2);
    const importedCategories = await tenantData.importCategories(tenantId, user, [
      { nama: 'Kerapian', jenis: 'pelanggaran', poin: 3, keterangan: 'Seragam rapi' },
      { nama: 'Terlambat', jenis: 'pelanggaran', poin: 5 }
    ], '127.0.0.1');
    assert.equal(importedCategories.masuk, 1);
    assert.equal(importedCategories.dilewati, 1);
    const importedCategory = await postgres.withSchema(schema, () =>
      postgres.query("SELECT poin FROM kategori WHERE nama='Kerapian'")
    );
    assert.equal(Number(importedCategory.rows[0].poin), 3);
    const uploadId = await tenantData.addUpload(tenantId, user, {
      filename: 'bukti-uji.jpg', url: 'https://media.example.test/bukti-uji.jpg',
      mime: 'image/jpeg', ukuran: 2048, jenis: 'bukti',
      ref_tabel: 'kejadian', ref_id: 1
    });
    assert.ok(uploadId > 0);
    await postgres.withSchema(schema, () => postgres.query(
      "UPDATE kejadian SET bukti_url='https://media.example.test/bukti-uji.jpg' WHERE id=1"
    ));
    assert.equal((await tenantData.uploadList(tenantId, { q: 'BUKTI-UJI' })).length, 1);
    assert.equal((await tenantData.settingsView(tenantId)).storage.file_count, 1);
    const removedUpload = await tenantData.deleteUploads(
      tenantId, user, [uploadId, uploadId, 99999], '127.0.0.1'
    );
    assert.deepEqual(removedUpload, { dihapus: 1, dibebaskan: 2048 });
    const clearedUploadReference = await postgres.withSchema(schema, () =>
      postgres.query('SELECT bukti_url FROM kejadian WHERE id=1')
    );
    assert.equal(clearedUploadReference.rows[0].bukti_url, '');
    assert.equal((await tenantData.uploadList(tenantId)).length, 0);
    const userList = await tenantData.users(tenantId);
    assert.equal(userList.rows.length, 3);
    assert.equal(userList.perms.admin.dashboard.write, 1);
    const createdUser = await tenantData.saveUser(tenantId, user, {
      nama: 'Guru Baru', username: 'guru-baru', password: 'rahasia123',
      role: 'guru', roles: ['wali_kelas'], phone: '08123456789'
    }, '127.0.0.1');
    assert.ok(createdUser.id > 0);
    const persistedUser = await postgres.withSchema(schema, () =>
      postgres.query('SELECT pass_hash,roles,phone FROM users WHERE id=$1', [createdUser.id])
    );
    assert.equal(persistedUser.rows[0].pass_hash, 'hashed:rahasia123');
    assert.equal(JSON.parse(persistedUser.rows[0].roles)[0], 'wali_kelas');
    assert.equal(persistedUser.rows[0].phone, '08123456789');
    const imported = await tenantData.importUsers(tenantId, user, [{
      nama: 'Guru Impor', username: 'guru-impor', role: 'guru', password: ''
    }], '127.0.0.1');
    assert.equal(imported.masuk, 1);
    const importedUser = await postgres.withSchema(schema, () =>
      postgres.query("SELECT pass_hash FROM users WHERE username='guru-impor'")
    );
    assert.equal(importedUser.rows[0].pass_hash, 'hashed:sekolah123');
    await assert.rejects(
      () => tenantData.saveUser(tenantId, user, {
        nama: 'Duplikat', username: 'ADMIN', password: 'rahasia123', role: 'guru'
      }),
      /Username sudah digunakan/
    );
    await assert.rejects(
      () => tenantData.saveUser(tenantId, user, {
        id: 8, nama: 'Demote Admin', username: 'admin', role: 'guru'
      }),
      /Administrator terakhir/
    );
    const permissionUpdate = await tenantData.savePermission(
      tenantId, user, 'guru', { siswa: { view: 1, write: 1 } }, '127.0.0.1'
    );
    assert.equal(permissionUpdate.perms.siswa.write, 1);
    const profile = await tenantData.saveProfile(tenantId, {
      ...user, pass_hash: 'hash', phone: '628111111111'
    }, {
      nama: 'Admin PG Update', username: 'admin-update', phone: '08122223333',
      password_lama: 'oldpass', password: 'newpass', password_ulang: 'newpass'
    }, '127.0.0.1');
    assert.equal(profile.user.nama, 'Admin PG Update');
    assert.equal(profile.user.role_label, 'Administrator');
    const profileRow = await postgres.withSchema(schema, () =>
      postgres.query('SELECT pass_hash FROM users WHERE id=8')
    );
    assert.equal(profileRow.rows[0].pass_hash, 'hashed:newpass');
    assert.equal((await tenantData.deleteUsers(
      tenantId, user, [createdUser.id], '127.0.0.1'
    )).jumlah, 1);
    assert.deepEqual(deletedSessions, [[tenantId, createdUser.id]]);

    const created = await tenantData.saveStudent(tenantId, user, {
      nama: 'Siswa Baru', nis: 'NIS-33', nisn: 'NISN-33', kelas_id: 11,
      gender: 'P', tanggal_lahir: '2010-05-10', parent_phone: '628123456789'
    });
    assert.ok(created.id > 0);
    const updated = await tenantData.saveStudent(tenantId, user, {
      id: created.id, nama: 'Siswa Baru Update', nis: 'NIS-33', nisn: 'NISN-33',
      kelas_id: 12, gender: 'L', status: 'nonaktif'
    });
    assert.equal(updated.id, created.id);
    const detail = await tenantData.studentDetail(tenantId, created.id);
    assert.equal(detail.siswa.nama, 'Siswa Baru Update');
    assert.equal(detail.siswa.status_siswa, 'nonaktif');
    assert.equal(detail.siswa.riwayat_kelas[0].kelas_nama, 'X DKV');
    await assert.rejects(
      () => tenantData.saveStudent(tenantId, user, {
        nama: 'Duplikat', nis: 'NIS-31', kelas_id: 11
      }),
      /NIS NIS-31 sudah dipakai/
    );

    const newClass = await tenantData.saveClass(
      tenantId, user, { nama: 'XI RPL', tingkat: 'XI', wali_id: 9 }, value => value
    );
    assert.ok(newClass.id > 0);
    const newCategory = await tenantData.saveCategory(tenantId, user, {
      nama: 'Prestasi Baru', jenis: 'prestasi', poin: 5, keterangan: 'Lomba'
    });
    assert.ok(newCategory.id > 0);
    await assert.rejects(
      () => tenantData.deleteClass(tenantId, user, 11),
      /Kelas masih memiliki 1 siswa aktif/
    );
    assert.deepEqual(await tenantData.deleteClass(
      tenantId, user, newClass.id, '127.0.0.1'
    ), { ok: true });
    const deletedClassA = await tenantData.saveClass(
      tenantId, user, { nama: 'X Uji A', tingkat: 'X' }, value => value
    );
    const deletedClassB = await tenantData.saveClass(
      tenantId, user, { nama: 'X Uji B', tingkat: 'X' }, value => value
    );
    const bulkClasses = await tenantData.deleteClasses(
      tenantId, user, [deletedClassA.id, deletedClassB.id], '127.0.0.1'
    );
    assert.equal(bulkClasses.dihapus, 2);
    assert.ok((await tenantData.trashList(tenantId)).some(row =>
      row.tabel === 'kelas' && row.data.nama === 'X Uji A'
    ));
    assert.ok(audits.some(row => row[3] === 'siswa' && row[4].includes('Siswa Baru')));
    assert.ok(audits.some(row => row[3] === 'kelas' && row[4].includes('XI RPL')));
    assert.ok(audits.some(row => row[3] === 'kategori' && row[4].includes('Prestasi Baru')));

    const backup = await tenantData.dumpAll(tenantId, (table, rows) =>
      table === 'settings' ? rows.map(row => ({ ...row, value: row.key === 'wa_api_token' ? '' : row.value })) : rows
    );
    assert.equal(backup.app, 'tata-tertib-sekolah');
    assert.equal(backup.jumlah.siswa, 4);
    await postgres.withSchema(schema, () => postgres.query(
      "UPDATE siswa SET nama='Data Berubah' WHERE id=$1", [created.id]
    ));
    const restored = await tenantData.restoreAll(tenantId, backup, user, '127.0.0.1');
    assert.equal(restored.total, Object.values(backup.jumlah).reduce((sum, count) => sum + count, 0));
    assert.equal((await tenantData.studentDetail(tenantId, created.id)).siswa.nama, 'Siswa Baru Update');
    await postgres.withSchema(schema, async () => {
      await postgres.query(
        `INSERT INTO kejadian(siswa_id,kategori_id,judul,jenis,poin,tanggal,ta_id,semester)
         VALUES($1,21,'Kejadian siswa hapus','pelanggaran',5,'2026-10-01',1,'ganjil')`,
        [created.id]
      );
      await postgres.query(
        `INSERT INTO tindak_lanjut(siswa_id,tanggal,jenis,hasil,ta_id)
         VALUES($1,'2026-10-02','Konseling','Tindak lanjut siswa hapus',1)`,
        [created.id]
      );
      await postgres.query(
        `INSERT INTO jurnal(tanggal,siswa_id,kategori_id,jenis,poin,keterangan,ta_id)
         VALUES('2026-10-03',$1,21,'pelanggaran',5,'Jurnal siswa hapus',1)`,
        [created.id]
      );
    });
    const removedStudent = await tenantData.deleteStudent(
      tenantId, user, created.id, '127.0.0.1'
    );
    assert.equal(removedStudent.ke_sampah, 4);
    assert.equal(await tenantData.studentDetail(tenantId, created.id), null);
    const removedStudentTrash = (await tenantData.trashList(tenantId)).filter(row =>
      (row.tabel === 'siswa' && Number(row.ref_id) === created.id)
      || Number(row.data.siswa_id) === created.id
    );
    assert.equal(removedStudentTrash.length, 4);
    const snapshotCount = await postgres.withSchema(schema, () => postgres.query(
      'SELECT COUNT(*) AS count FROM tenant_backup_snapshot'
    ));
    assert.equal(Number(snapshotCount.rows[0].count), 1);
    const latestIncident = await postgres.withSchema(schema, () => postgres.query(
      'SELECT id FROM kejadian WHERE siswa_id=31 ORDER BY id DESC LIMIT 1'
    ));
    const deletedIncident = await tenantData.deleteIncident(
      tenantId, user, latestIncident.rows[0].id, '127.0.0.1'
    );
    assert.equal(deletedIncident.ke_sampah, 1);
    const remaining = await tenantData.incidents(tenantId, { ta: '1' }, user);
    const bulkDeleted = await tenantData.deleteIncidents(
      tenantId, user, remaining.rows.map(row => row.id), '127.0.0.1'
    );
    assert.equal(bulkDeleted.jumlah, remaining.rows.length);
    const trashed = await postgres.withSchema(schema, () => postgres.query(
      "SELECT COUNT(*) AS count FROM trash WHERE tabel='kejadian'"
    ));
    assert.equal(Number(trashed.rows[0].count), remaining.rows.length + 2);
    const trashRows = await tenantData.trashList(tenantId);
    assert.equal(trashRows.filter(row => row.tabel === 'kejadian').length, remaining.rows.length + 2);
    assert.ok(trashRows.every(row => row.data && row.sisa_hari >= 0));
    const restoreTarget = trashRows.find(row => row.tabel === 'kejadian');
    assert.ok(restoreTarget);
    assert.deepEqual(await tenantData.restoreTrash(
      tenantId, user, restoreTarget.id, '127.0.0.1'
    ), {
      tabel: 'kejadian', ref_id: restoreTarget.ref_id, label: restoreTarget.label
    });
    const restoredEvent = await postgres.withSchema(schema, () =>
      postgres.query('SELECT id FROM kejadian WHERE id=$1', [restoreTarget.ref_id])
    );
    assert.equal(restoredEvent.rows.length, 1);
    const trashAfterRestore = await tenantData.trashList(tenantId);
    assert.equal(trashAfterRestore.length, trashRows.length - 1);
    const purgeTarget = trashAfterRestore[0];
    assert.ok(purgeTarget);
    assert.equal(await tenantData.purgeTrash(tenantId, user, purgeTarget.id, '127.0.0.1'), true);
    assert.equal(await tenantData.purgeTrash(tenantId, user, purgeTarget.id, '127.0.0.1'), false);
    const yearList = await tenantData.yearList(tenantId);
    assert.equal(yearList.rows.length, 1);
    const addedYear = await tenantData.saveYear(tenantId, user, {
      nama: '2027/2028', tanggal_mulai: '2027-07-01',
      tanggal_selesai: '2028-06-30', aktif: 0
    }, '127.0.0.1');
    assert.equal(addedYear.rows.length, 2);
    await tenantData.saveYear(tenantId, user, {
      id: addedYear.id, nama: '2027/2028', tanggal_mulai: '2027-07-01',
      tanggal_selesai: '2028-06-30', aktif: 1
    }, '127.0.0.1');
    assert.equal(Number((await tenantData.resolveYear(tenantId)).selected.id), addedYear.id);
    await assert.rejects(
      () => tenantData.saveYear(tenantId, user, {
        nama: 'Tahun Tumpang Tindih', tanggal_mulai: '2027-01-01',
        tanggal_selesai: '2027-12-31'
      }),
      /bertumpang tindih/
    );
    const copiedYear = await tenantData.saveYear(tenantId, user, {
      nama: '2028/2029', salin_periodik: 1
    }, '127.0.0.1');
    assert.equal(copiedYear.kenaikan.belum_aktif, true);
    assert.equal(copiedYear.kenaikan.snapshot, 'tersimpan');
    await postgres.withSchema(schema, () => postgres.query(
      `INSERT INTO kategori(id,nama,jenis,poin,auto_key,aktif,urut)
       VALUES(99,'Absensi Alfa','pelanggaran',5,'absensi_alfa',1,99)`
    ));
    await assert.rejects(
      () => tenantData.deleteCategories(tenantId, user, [newCategory.id, 99]),
      /Kategori otomatis tidak dapat dihapus/
    );
    const categoryAfterRejectedBulk = await postgres.withSchema(schema, () =>
      postgres.query('SELECT id FROM kategori WHERE id=$1', [newCategory.id])
    );
    assert.equal(categoryAfterRejectedBulk.rows.length, 1);
    assert.deepEqual(await tenantData.deleteCategory(
      tenantId, user, newCategory.id, '127.0.0.1'
    ), { ok: true });
    await assert.rejects(
      () => tenantData.deleteCategory(tenantId, user, 99),
      /Kategori otomatis dari absensi tidak dapat dihapus/
    );
    await postgres.withSchema(schema, async () => {
      const inserts = [
        `INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id) VALUES(501,1,1,1,21,8)`,
        `INSERT INTO absensi_sesi(id,jadwal_id,tanggal,token,ta_id,mapel_id,guru_id) VALUES(502,501,'2026-08-01','test-year-token',1,21,8)`,
        `INSERT INTO absensi_siswa(id,sesi_id,jadwal_id,tanggal,siswa_id,status) VALUES(503,502,501,'2026-08-01',31,'A')`,
        `INSERT INTO absensi_pencatat(id,sesi_id,jadwal_id,tanggal,siswa_id,nama) VALUES(504,502,501,'2026-08-01',31,'Ketua Kelas')`,
        `INSERT INTO absensi_guru_abaikan(jadwal_id,tanggal) VALUES(501,'2026-08-01')`,
        `INSERT INTO absensi_guru_izin(id,jadwal_id,tanggal,ta_id,guru_id) VALUES(505,501,'2026-08-01',1,8)`,
        `INSERT INTO absensi_guru(id,jadwal_id,tanggal,guru_id,ta_id,status) VALUES(506,501,'2026-08-01',8,1,'izin')`,
        `INSERT INTO jadwal_tukar(id,jadwal_id,tanggal,ta_id,dari_guru,ke_guru,status) VALUES(507,501,'2026-08-01',1,8,9,'pending')`,
        `INSERT INTO jadwal_kbm_nonaktif(jadwal_id,tanggal,alasan) VALUES(501,'2026-08-01','Uji hapus tahun')`,
        `INSERT INTO jadwal_mapel_histori(id,jadwal_id,berlaku_mulai) VALUES(508,501,'2026-08-01')`,
        `INSERT INTO jadwal_publik(id,ta_id,token) VALUES(509,1,'test-public-year-token')`,
        `INSERT INTO jadwal_beban(id,ta_id,kelas_id,mapel_id) VALUES(510,1,11,21)`
      ];
      for (const sql of inserts) await postgres.query(sql);
    });
    const yearImpact = await tenantData.yearImpact(tenantId, 1);
    assert.equal(yearImpact.bisa_hapus, true);
    assert.ok(yearImpact.total > 0);
    assert.equal(yearImpact.dampak.jadwal, 1);
    await assert.rejects(
      () => tenantData.deleteYear(tenantId, user, 1, { paksa: false }),
      error => error.statusCode === 409 && error.dampak.siswa > 0
    );
    const deletedYear = await tenantData.deleteYear(
      tenantId, user, 1, { paksa: true }, '127.0.0.1'
    );
    assert.equal(deletedYear.nama, '2026/2027');
    assert.ok(deletedYear.snapshot);
    assert.equal((await tenantData.yearList(tenantId)).rows.length, 2);
    assert.equal(await tenantData.studentDetail(tenantId, 31), null);
    const activeYearSetting = await postgres.withSchema(schema, () =>
      postgres.query("SELECT value FROM settings WHERE key='ta_aktif'")
    );
    assert.equal(activeYearSetting.rows[0].value, String(addedYear.id));
    const scheduleChildren = await postgres.withSchema(schema, async () => {
      const tables = [
        'jadwal', 'absensi_sesi', 'absensi_siswa', 'absensi_pencatat',
        'absensi_guru', 'absensi_guru_izin', 'absensi_guru_abaikan',
        'jadwal_tukar', 'jadwal_kbm_nonaktif', 'jadwal_mapel_histori',
        'jadwal_publik', 'jadwal_beban'
      ];
      const counts = {};
      for (const table of tables) {
        const result = await postgres.query(`SELECT COUNT(*) AS count FROM "${table}"`);
        counts[table] = Number(result.rows[0].count);
      }
      return counts;
    });
    assert.ok(Object.values(scheduleChildren).every(count => count === 0));
    const yearSnapshots = await postgres.withSchema(schema, () => postgres.query(
      'SELECT COUNT(*) AS count FROM tenant_backup_snapshot'
    ));
    assert.equal(Number(yearSnapshots.rows[0].count), 3);
    const levelClass = await tenantData.saveClass(
      tenantId, user, { nama: 'X Teknik 1', tingkat: 'X', tahun_ajaran_id: addedYear.id }, value => value
    );
    const levelView = await tenantData.levelSettings(tenantId);
    assert.equal(levelView.config.jenjang, 'SMK');
    assert.ok(levelView.jumlah_kelas >= 1);
    const savedLevels = await tenantData.saveLevelSettings(
      tenantId, user, { jenjang: 'SMK', mode: 'angka' }, true, '127.0.0.1'
    );
    assert.deepEqual(savedLevels.config.list, ['10', '11', '12']);
    assert.equal(savedLevels.hasil.diubah, 1);
    const remapped = await postgres.withSchema(schema, () =>
      postgres.query('SELECT nama,tingkat FROM kelas WHERE id=$1', [levelClass.id])
    );
    assert.deepEqual(remapped.rows[0], { nama: '10 Teknik 1', tingkat: '10' });
    await assert.rejects(
      () => tenantData.saveLevelSettings(
        tenantId, user, { jenjang: 'SMK', mode: 'custom', custom: '' }
      ),
      /Mode kustom membutuhkan minimal satu nama tingkat/
    );
    const appliedLevels = await tenantData.applyLevelSettings(tenantId, user, '127.0.0.1');
    assert.equal(appliedLevels.config.list[0], '10');
    assert.equal(appliedLevels.hasil.diubah, 0);

    const scheduleDefaults = await tenantData.scheduleSettings(tenantId);
    assert.equal(scheduleDefaults.config.hari[0], 1);
    assert.equal(scheduleDefaults.config.sesi.length, 2);
    const scheduleConfig = await tenantData.saveScheduleSettings(tenantId, user, {
      hari: [1, 5], max_jam: 4,
      sesi: [
        { label: 'Upacara', mulai: '07:00', selesai: '07:30' },
        { label: 'Jam ke-1', mulai: '07:30', selesai: '08:15' },
        { label: 'Istirahat', mulai: '08:15', selesai: '08:30', istirahat: 1 }
      ],
      sesi_hari: {
        5: [{ label: 'Pembiasaan', mulai: '07:00', selesai: '07:20' }]
      },
      max_mapel_jam: 3, max_guru_jam: 7,
      absensi: {
        buka_menit: 20, toleransi_tutup: 10, jurnal_min: 12,
        foto_wajib: true, foto_hari: 60, siswa_aktif: true,
        siswa_tutup_menit: 30, auto_alpha: false
      },
      wa: { aktif: true, jam: '14:30', kepsek: '0812-222-333', wakasek: '' },
      target_jam: { aktif: true, minggu: 38 }
    }, '127.0.0.1');
    assert.deepEqual(scheduleConfig.config.hari, [1, 5]);
    assert.equal(scheduleConfig.config.sesiHari[5][0].label, 'Pembiasaan');
    assert.equal(scheduleConfig.config.toleransiTutup, 10);
    assert.equal(scheduleConfig.config.autoAlpha, false);
    assert.equal(scheduleConfig.target.minggu, 38);
    assert.equal(scheduleConfig.wa.kepsek, '0812222333');
    await assert.rejects(
      () => tenantData.saveScheduleSettings(tenantId, user, {
        hari: [1], max_jam: 4, max_mapel_jam: 2, max_guru_jam: 8,
        sesi: [
          { label: 'Jam 1', mulai: '07:00', selesai: '08:00' },
          { label: 'Jam 2', mulai: '07:30', selesai: '08:30' }
        ]
      }),
      error => error.statusCode === 400 && /bertumpang tindih/.test(error.message)
    );
    await assert.rejects(
      () => tenantData.saveScheduleSettings(tenantId, user, {
        hari: [1], max_jam: 4, max_mapel_jam: 2, max_guru_jam: 8,
        sesi: [{ label: 'Jam 1', mulai: '07:00', selesai: '08:00' }],
        sesi_hari: { 5: [{ label: 'Pembiasaan', mulai: '07:00', selesai: '07:20' }] }
      }),
      error => error.statusCode === 400 && /bukan hari pembelajaran aktif/.test(error.message)
    );

    const subject = await tenantData.saveSubject(tenantId, user, {
      kode: 'SCI', nama: 'Ilmu Pengetahuan', kelompok: 'Umum',
      max_jam_hari: 4, guru_ids: [9]
    }, '127.0.0.1');
    assert.ok(subject.id > 0);
    let subjectList = await tenantData.subjectRows(tenantId, addedYear.id);
    assert.equal(subjectList.rows.find(row => row.id === subject.id).guru[0].id, 9);
    assert.equal(subjectList.rows.find(row => row.id === subject.id).dipakai, 0);
    const importedSubjects = await tenantData.importSubjects(tenantId, user, [
      {
        baris: 4, kode: 'SCI', nama: 'Ilmu Pengetahuan Terpadu',
        kelompok: 'Sains', max_jam_hari: 5, guru: [{ id: 9, nama: 'Wali A' }]
      },
      {
        baris: 5, kode: 'ART', nama: 'Seni Budaya',
        kelompok: 'Umum', max_jam_hari: 2, guru: [{ id: 10, nama: 'Wali B' }]
      }
    ], '127.0.0.1');
    assert.equal(importedSubjects.masuk, 1);
    assert.equal(importedSubjects.diperbarui, 1);
    subjectList = await tenantData.subjectRows(tenantId, addedYear.id);
    assert.equal(subjectList.rows.find(row => row.id === subject.id).nama, 'Ilmu Pengetahuan Terpadu');

    await postgres.withSchema(schema, async () => {
      await postgres.query(
        `INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids)
         VALUES(901,$1,1,1,$2,9,'[11]')`, [addedYear.id, subject.id]
      );
      await postgres.query(
        `INSERT INTO absensi_sesi(id,jadwal_id,tanggal,token,ta_id,mapel_id,guru_id)
         VALUES(902,901,'2027-08-01','subject-session-token',$1,$2,9)`,
        [addedYear.id, subject.id]
      );
      await postgres.query(
        `INSERT INTO absensi_siswa(id,sesi_id,jadwal_id,tanggal,siswa_id,status)
         VALUES(903,902,901,'2027-08-01',999,'A')`
      );
      await postgres.query(
        `INSERT INTO absensi_pencatat(id,sesi_id,jadwal_id,tanggal,siswa_id,nama)
         VALUES(904,902,901,'2027-08-01',999,'Ketua Kelas')`
      );
      await postgres.query(
        `INSERT INTO kejadian(siswa_id,judul,jenis,poin,tanggal,sumber,ref_id)
         VALUES(999,'Alpha otomatis','pelanggaran',5,'2027-08-01','absensi',903)`
      );
      await postgres.query(
        `INSERT INTO absensi_guru(id,jadwal_id,tanggal,guru_id,ta_id,status)
         VALUES(905,901,'2027-08-01',9,$1,'hadir')`, [addedYear.id]
      );
      await postgres.query(
        `INSERT INTO absensi_guru_izin(id,jadwal_id,tanggal,ta_id,guru_id)
         VALUES(906,901,'2027-08-02',$1,9)`, [addedYear.id]
      );
      await postgres.query(
        `INSERT INTO jadwal_tukar(id,jadwal_id,tanggal,ta_id,dari_guru,ke_guru,status)
         VALUES(907,901,'2027-08-01',$1,9,10,'pending')`, [addedYear.id]
      );
      await postgres.query(
        `INSERT INTO jadwal_kbm_nonaktif(jadwal_id,tanggal,alasan)
         VALUES(901,'2027-08-01','Uji mapel')`
      );
      await postgres.query(
        `INSERT INTO jadwal_mapel_histori(id,jadwal_id,mapel_id,berlaku_mulai)
         VALUES(908,901,$1,'2027-08-01')`, [subject.id]
      );
      await postgres.query(
        `INSERT INTO jadwal_beban(id,ta_id,kelas_id,mapel_id,jam_minggu)
         VALUES(909,$1,11,$2,4)`, [addedYear.id, subject.id]
      );
    });
    subjectList = await tenantData.subjectRows(tenantId, addedYear.id);
    assert.equal(subjectList.rows.find(row => row.id === subject.id).dipakai, 1);
    await assert.rejects(
      () => tenantData.saveSubject(tenantId, user, {
        id: subject.id, kode: 'SCI', nama: 'Ilmu Pengetahuan Terpadu',
        guru_ids: [10]
      }),
      error => error.statusCode === 409 && /jadwal yang sudah tersusun/.test(error.message)
    );
    await assert.rejects(
      () => tenantData.importSubjects(tenantId, user, [{
        baris: 4, kode: 'SCI', nama: 'Ilmu Pengetahuan Terpadu',
        guru: [{ id: 10 }]
      }]),
      error => error.statusCode === 409 && /jadwal yang sudah tersusun/.test(error.message)
    );
    const subjectDryRun = await tenantData.deleteSubject(
      tenantId, user, subject.id, true, '127.0.0.1'
    );
    assert.equal(subjectDryRun.slot, 1);
    assert.equal(subjectDryRun.sesi, 1);
    assert.equal(subjectDryRun.absensi_siswa, 1);
    assert.equal(subjectDryRun.poin_otomatis, 1);
    const deletedSubject = await tenantData.deleteSubject(
      tenantId, user, subject.id, false, '127.0.0.1'
    );
    assert.equal(deletedSubject.slot, 1);
    const deletedSubjectRows = await postgres.withSchema(schema, async () => {
      const checks = [
        ['mapel', 'SELECT COUNT(*) AS count FROM mapel WHERE id=$1', [subject.id]],
        ['guru_mapel', 'SELECT COUNT(*) AS count FROM guru_mapel WHERE mapel_id=$1', [subject.id]],
        ['jadwal', 'SELECT COUNT(*) AS count FROM jadwal WHERE id=901', []],
        ['absensi_sesi', 'SELECT COUNT(*) AS count FROM absensi_sesi WHERE id=902', []],
        ['absensi_siswa', 'SELECT COUNT(*) AS count FROM absensi_siswa WHERE id=903', []],
        ['absensi_pencatat', 'SELECT COUNT(*) AS count FROM absensi_pencatat WHERE id=904', []],
        ['absensi_guru', 'SELECT COUNT(*) AS count FROM absensi_guru WHERE id=905', []],
        ['absensi_guru_izin', 'SELECT COUNT(*) AS count FROM absensi_guru_izin WHERE id=906', []],
        ['jadwal_tukar', 'SELECT COUNT(*) AS count FROM jadwal_tukar WHERE id=907', []],
        ['jadwal_kbm_nonaktif', 'SELECT COUNT(*) AS count FROM jadwal_kbm_nonaktif WHERE jadwal_id=901', []],
        ['jadwal_mapel_histori', 'SELECT COUNT(*) AS count FROM jadwal_mapel_histori WHERE id=908', []],
        ['jadwal_beban', 'SELECT COUNT(*) AS count FROM jadwal_beban WHERE id=909', []]
      ];
      const counts = {};
      for (const [table, sql, values] of checks) {
        const result = await postgres.query(sql, values);
        counts[table] = Number(result.rows[0].count);
      }
      const points = await postgres.query(
        "SELECT COUNT(*) AS count FROM kejadian WHERE sumber='absensi' AND ref_id=903"
      );
      counts.poin = Number(points.rows[0].count);
      return counts;
    });
    assert.ok(Object.values(deletedSubjectRows).every(count => count === 0));
    const remainingSubject = subjectList.rows.find(row => row.kode === 'ART');
    await postgres.withSchema(schema, async () => {
      await postgres.query(
        `INSERT INTO jadwal(id,ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,ruang)
         VALUES(930,$1,1,1,$2,10,$3,'Ruang Uji')`,
        [addedYear.id, remainingSubject.id, JSON.stringify([levelClass.id])]
      );
      await postgres.query(
        `INSERT INTO kalender_akademik(ta_id,tanggal,kategori,judul,nonaktif)
         VALUES($1,'2027-08-03','ujian','Penilaian Uji',1)`, [addedYear.id]
      );
    });
    const matrix = await tenantData.scheduleMatrix(tenantId, addedYear.id);
    assert.equal(matrix.ta, addedYear.id);
    assert.equal(matrix.rows.length, 1);
    assert.deepEqual(matrix.rows[0].kelas_ids, [levelClass.id]);
    assert.equal(matrix.rows[0].kelas_nama, '10 Teknik 1');
    assert.equal(matrix.mapel[0].kode, 'ART');
    assert.equal(matrix.kelas.find(row => row.id === levelClass.id).terisi, 1);
    assert.equal(matrix.target.rows.find(row => row.id === levelClass.id).terisi, 1);
    assert.equal(matrix.kalender.total, 1);
    assert.equal(matrix.kalender.rows[0].judul, 'Penilaian Uji');

    await postgres.withSchema(schema, async () => {
      await postgres.query(
        `INSERT INTO kejadian(siswa_id,kategori_id,judul,jenis,poin,tanggal,ta_id,semester)
         VALUES(31,21,'Catatan reset','pelanggaran',5,'2027-08-04',$1,'ganjil')`,
        [addedYear.id]
      );
    });
    const resetPreview = await tenantData.resetPreview(tenantId, addedYear.id);
    assert.equal(resetPreview.jumlah.kejadian, 1);
    const reset = await tenantData.resetYear(tenantId, user, addedYear.id, ['kejadian'], '127.0.0.1');
    assert.deepEqual(reset.scopes, ['kejadian']);
    assert.equal(reset.total, 1);
    const resetSnapshot = await postgres.withSchema(schema, async () => {
      const result = await postgres.query(
        'SELECT payload FROM tenant_backup_snapshot ORDER BY id DESC LIMIT 1'
      );
      return result.rows[0].payload;
    });
    assert.ok(resetSnapshot.tabel.kejadian.some(row => row.judul === 'Catatan reset'));

    const navBefore = await tenantData.mobileNavigation(tenantId);
    assert.deepEqual(navBefore.config.admin, ['dashboard']);
    const navSaved = await tenantData.setMobileNavigation(
      tenantId, user, 'guru', ['dashboard', 'siswa'], '127.0.0.1'
    );
    assert.deepEqual(navSaved.config.guru, ['dashboard', 'siswa']);
    const navReset = await tenantData.resetMobileNavigation(
      tenantId, user, 'guru', '127.0.0.1'
    );
    assert.deepEqual(navReset.config.guru, ['kejadian', 'absensi_guru', 'jurnal']);
    assert.ok(audits.some(row => row[2] === 'RESET'));
    assert.ok(audits.some(row => row[3] === 'nav_mobile'));
  } finally {
    await postgres.close();
  }
});
