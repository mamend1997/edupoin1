import assert from 'node:assert/strict';
import test from 'node:test';
import mountTenantRoutes from '../postgres-tenant-routes.js';

test('PostgreSQL tenant routes authorize and use tenant-scoped data services', async () => {
  const routes = new Map();
  const calls = [];
  const tenant = { id: 44, status: 'aktif', lifetime: 1, slug: 'school-pg', portal_slug: 'school-pg', portal_aktif: 1 };
  const user = { id: 7, nama: 'Admin PG', role: 'admin' };
  const tenantData = {
    async master(id) {
      calls.push(['master', id]);
      return {
        kelas: [{ id: 3, nama: 'X RPL' }], kategori: [{ id: 8, nama: 'Terlambat' }],
        wali: [], tahun: [], lokasi: ['Kelas', 'Lainnya'], sanksi: [],
        tingkat: { list: ['X', 'XI'] }, tl_jenis: [], tl_status: [],
        form_config: {}, jurnal_config: {}
      };
    },
    async dashboard(id, filters, account) {
      calls.push(['dashboard', id, filters, account.id]);
      return { kpi: { siswa: 1 } };
    },
    async resetPreview(id, yearId) {
      calls.push(['resetPreview', id, yearId]);
      return { ta: { id: yearId, nama: '2026/2027' }, jumlah: { kejadian: 2 } };
    },
    async resetYear(id, account, yearId, scopes, ip) {
      calls.push(['resetYear', id, account.id, yearId, scopes, ip]);
      return { total: 2, snapshot: 'tersimpan', scopes };
    },
    async mobileNavigation(id) {
      calls.push(['mobileNavigation', id]);
      return { roles: [], features: [], nav: [], config: { admin: ['dashboard'] }, defaults: {}, max: 5 };
    },
    async setMobileNavigation(id, account, role, keys, ip) {
      calls.push(['setMobileNavigation', id, account.id, role, keys, ip]);
      return { config: { [role]: keys } };
    },
    async resetMobileNavigation(id, account, role, ip) {
      calls.push(['resetMobileNavigation', id, account.id, role, ip]);
      return { config: { [role]: ['dashboard'] } };
    },
    async studentOptions(id, filters, account) {
      calls.push(['studentOptions', id, filters.all, account.id]);
      return { rows: [{ id: 12, nama: 'Siswa PG' }], total: 1, q: filters.q || '' };
    },
    async waStudents(id, ids) {
      calls.push(['waStudents', id, ids]);
      return [{ id: 12, nama: 'Siswa PG', kelas_nama: 'X RPL', parent_phone: '628123456789',
        tahun_ajaran_id: 2, pel: 5, pres: 0, bersih: -5, status: { label: 'Aman' }, sanksi: null }];
    },
    async detection(id, year, account) {
      calls.push(['detection', id, year, account.id]);
      return { dini: {}, list: [{ id: 12 }], riwayat: [], total: 1 };
    },
    async activityHistory(id, filters, account) {
      calls.push(['activityHistory', id, filters.ta, account.id]);
      return [{ id: 12, sumber: 'kejadian' }];
    },
    async deleteActivityHistory(id, account, items, permissions, ip) {
      calls.push(['deleteActivityHistory', id, account.id, items.length, permissions.kejadian, ip]);
      return { ok: true, jumlah: 1, ditolak: 0 };
    },
    async analytics(id, filters, account) {
      calls.push(['analytics', id, filters.ta, account.id]);
      return { selectedYear: { id: 2 }, semester: '', total: 0 };
    },
    async disciplineCalendar(id, filters, account) {
      calls.push(['disciplineCalendar', id, filters.ta, account.id]);
      return { selectedYear: { id: 2 }, bulan: '2027-01', days: {}, kelas: [] };
    },
    async setupChecklist(id) {
      calls.push(['setupChecklist', id]);
      return { stages: {}, completed: 0, total: 0, percent: 0 };
    },
    async orphanData(id) {
      calls.push(['orphanData', id]);
      return [];
    },
    async deleteOrphans(id, account, items, ip) {
      calls.push(['deleteOrphans', id, account.id, items.length, ip]);
      return 0;
    },
    async reportRows(id, filters, account) {
      calls.push(['reportRows', id, filters.ta, account.id]);
      return {
        filters: { taId: 2, semester: 'ganjil' },
        rows: [{
          id: 12, nama: 'Siswa PG', keterangan: 'Pelanggaran: Terlambat',
          nisn: '0071', kelas_nama: 'X RPL', no: 1, pel: 5, pres: 0, bersih: -5,
          status: { label: 'Aman' }
        }],
        rules: []
      };
    },
    async issueStudentLetter(id, account, studentId, kind, paper, ip) {
      calls.push(['issueStudentLetter', id, account.id, studentId, kind, paper, ip]);
      return {
        jenis: kind, nomor: '001/SP-I/2027', paper,
        settings: {}, siswa: { nama: 'Siswa PG' }, riwayat: [], rules: []
      };
    },
    async incidents(id, filters, account) {
      calls.push(['incidents', id, filters, account.id]);
      return { rows: [{ id: 19, siswa_nama: 'Siswa PG' }], selectedYear: { id: 2 } };
    },
    async saveIncident(id, account, data, ip) {
      calls.push(['saveIncident', id, account.id, data.siswa_id, ip]);
      return { jumlah: 1, baris: 1, id: 19, hasil: [{ siswa_id: data.siswa_id }] };
    },
    async deleteIncident(id, account, rowId, ip) {
      calls.push(['deleteIncident', id, account.id, rowId, ip]);
      return { ok: true, ke_sampah: 1 };
    },
    async deleteIncidents(id, account, ids, ip) {
      calls.push(['deleteIncidents', id, account.id, ids, ip]);
      return { ok: true, jumlah: ids.length };
    },
    async followUps(id, filters, account) {
      calls.push(['followUps', id, filters, account.id]);
      return { rows: [{ id: 20 }], stats: { total: 1 }, jenis: [], status_list: [] };
    },
    async saveFollowUp(id, account, data, ip) {
      calls.push(['saveFollowUp', id, account.id, data.siswa_id, ip]);
      return { jumlah: 1, id: 21, hasil: [{ siswa: 'Siswa PG' }] };
    },
    async deleteFollowUp(id, account, rowId, ip) {
      calls.push(['deleteFollowUp', id, account.id, rowId, ip]);
      return { ok: true };
    },
    async journals(id, filters, account) {
      calls.push(['journals', id, filters, account.id]);
      return {
        rows: [{ id: 22 }], hari_ini: [], tanggal: '2027-01-01',
        lokasi: [], config: {}, selectedYear: { id: 2 }, ringkas: { total: 1 }
      };
    },
    async saveJournal(id, account, data, ip) {
      calls.push(['saveJournal', id, account.id, data.siswa_id, ip]);
      return { jumlah: 1, baris: 1 };
    },
    async settingsView(id) {
      calls.push(['settingsView', id]);
      return { ok: true, settings: { sekolah_nama: 'SMK PostgreSQL' }, storage: { file_count: 2 } };
    },
    async saveSettings(id, account, data, ip) {
      calls.push(['saveSettings', id, account.id, data.sekolah_nama, ip]);
      return { ok: true, settings: { sekolah_nama: data.sekolah_nama } };
    },
    async uploadList(id, filters) {
      calls.push(['uploadList', id, filters.jenis, filters.q]);
      return [{ id: 71, filename: 'bukti.jpg', url: 'data:image/jpeg;base64,AA==' }];
    },
    async deleteUploads(id, account, ids, ip) {
      calls.push(['deleteUploads', id, account.id, ids, ip]);
      return { dihapus: ids.length, dibebaskan: 2048 };
    },
    async saveNavigation(id, account, nav, ip) {
      calls.push(['saveNavigation', id, account.id, nav.dashboard.label, ip]);
      return { ok: true, nav: [] };
    },
    async setActiveYear(id, account, year, ip) {
      calls.push(['setActiveYear', id, account.id, year, ip]);
      return { ok: true };
    },
    async yearList(id) {
      calls.push(['yearList', id]);
      return { rows: [{ id: 2, nama: '2026/2027' }], tingkat: { jenjang: 'SMK' } };
    },
    async levelSettings(id) {
      calls.push(['levelSettings', id]);
      return {
        config: { jenjang: 'SMK', mode: 'jenjang', list: ['X', 'XI', 'XII'] },
        jenjang: [{ key: 'SMK', label: 'SMK' }], modes: [], per_jenjang: {},
        per_tingkat: { X: 1 }, jumlah_kelas: 1
      };
    },
    async saveLevelSettings(id, account, data, apply, ip) {
      calls.push(['saveLevelSettings', id, account.id, data.mode, apply, ip]);
      return {
        config: { jenjang: 'SMK', mode: data.mode, list: ['10', '11', '12'] },
        hasil: { diubah: apply ? 1 : 0, dilewati: 0, detail: [] }
      };
    },
    async applyLevelSettings(id, account, ip) {
      calls.push(['applyLevelSettings', id, account.id, ip]);
      return { config: { list: ['X', 'XI', 'XII'] }, hasil: { diubah: 1 } };
    },
    async yearImpact(id, yearId) {
      calls.push(['yearImpact', id, yearId]);
      return { ta: { id: Number(yearId) }, dampak: { siswa: 1 }, total: 1, bisa_hapus: true };
    },
    async deleteYear(id, account, yearId, options, ip) {
      calls.push(['deleteYear', id, account.id, yearId, options.paksa, ip]);
      if (!options.paksa) {
        const error = new Error('Tahun memiliki data terkait.');
        error.statusCode = 409;
        error.dampak = { siswa: 1 };
        throw error;
      }
      return { nama: '2026/2027', hapus: 1, dampak: { siswa: 1 }, snapshot: 'tersimpan', totalData: 1 };
    },
    async saveYear(id, account, data, ip) {
      calls.push(['saveYear', id, account.id, data.nama, ip]);
      return { ok: true, rows: [{ id: 3, nama: data.nama }] };
    },
    async scheduleSettings(id) {
      calls.push(['scheduleSettings', id]);
      return {
        config: { hari: [1, 5], sesi: [{ label: 'Jam ke-1', mulai: '07:00', selesai: '07:45' }] },
        hari_label: ['Minggu', 'Senin'], mapel: [], kelas: [], guru: [], ruang: [],
        absensi: { toleransi_tutup: 0 }, wa: { jam: '14:00' }, target: { minggu: 40 },
        gateway_aktif: false, ta: 2
      };
    },
    async scheduleMatrix(id, year) {
      calls.push(['scheduleMatrix', id, year]);
      return {
        ta: Number(year), ta_nama: '2026/2027', rows: [{ id: 501, kelas_ids: [3] }],
        kelas: [{ id: 3, nama: 'X RPL' }], guru: [], mapel: [], ruang: [],
        target: { rows: [] }, kalender: { total: 0, nonaktif: 0, rows: [] },
        ringkas: { slot: 1, kelas: 1, mapel: 0, bentrok: 0 }
      };
    },
    async saveScheduleSettings(id, account, data, ip) {
      calls.push(['saveScheduleSettings', id, account.id, data.max_jam, ip]);
      return { config: { hari: data.hari, sesi: data.sesi } };
    },
    async users(id) {
      calls.push(['users', id]);
      return { rows: [{ id: 7, nama: 'Admin PG' }], perms: {}, roles: [] };
    },
    async usernames(id) {
      calls.push(['usernames', id]);
      return [{ id: 7, username: 'admin-pg' }];
    },
    async importUsers(id, account, rows, ip) {
      calls.push(['importUsers', id, account.id, rows.length, ip]);
      return { ok: true, masuk: rows.length };
    },
    async saveUser(id, account, data, ip) {
      calls.push(['saveUser', id, account.id, data.username, ip]);
      return { ok: true, id: 90 };
    },
    async saveProfile(id, account, data, ip) {
      calls.push(['saveProfile', id, account.id, data.username, ip]);
      return { ok: true, user: { id: account.id, username: data.username } };
    },
    async deleteUsers(id, account, ids, ip) {
      calls.push(['deleteUsers', id, account.id, ids, ip]);
      return { ok: true, jumlah: ids.length, pesan: 'Akun dihapus.' };
    },
    async savePermission(id, account, role, perms, ip) {
      calls.push(['savePermission', id, account.id, role, perms, ip]);
      return { ok: true, perms: { siswa: { view: 1, write: 0, delete: 0 } } };
    },
    async resolveYear(id, requested) {
      calls.push(['year', id, requested]);
      return { active: { id: 2 }, selected: { id: Number(requested) || 2 }, rows: [{ id: 2, nama: '2026/2027' }] };
    },
    async classesFor(id) { calls.push(['classes', id]); return [{ id: 3, nama: 'X RPL' }]; },
    async students(id, filters, account) {
      calls.push(['students', id, filters, account.id]);
      return { rows: [{ id: 12, nama: 'Siswa PG' }], selectedYear: { id: 2 } };
    },
    async studentDetail(id, studentId) {
      calls.push(['studentDetail', id, studentId]);
      return { siswa: { id: studentId, nama: 'Siswa PG' } };
    },
    async categories(id) { calls.push(['categories', id]); return [{ id: 8, nama: 'Terlambat' }]; },
    async importCatalogs(id) {
      calls.push(['importCatalogs', id]);
      return {
        kelas: [{ id: 3, nama: 'X RPL' }], wali: [{ id: 9, nama: 'Wali A' }],
        kategori: [{ id: 8, nama: 'Terlambat' }], tingkat: ['X', 'XI'],
        siswa: [{ id: 12, nama: 'Siswa PG' }]
      };
    },
    async importStudents(id, account, rows, ip) {
      calls.push(['importStudents', id, account.id, rows.length, ip]);
      return { ok: true, masuk: rows.length };
    },
    async importClasses(id, account, rows, ip) {
      calls.push(['importClasses', id, account.id, rows.length, ip]);
      return { ok: true, masuk: rows.length };
    },
    async importCategories(id, account, rows, ip) {
      calls.push(['importCategories', id, account.id, rows.length, ip]);
      return { ok: true, masuk: rows.length };
    },
    async subjectRows(id, year) {
      calls.push(['subjectRows', id, year]);
      return {
        rows: [{ id: 33, kode: 'SCI', nama: 'IPA', guru: [], guru_ids: [], dipakai: 0 }],
        guru: [{ id: 9, nama: 'Wali A' }], ruang: []
      };
    },
    async saveSubject(id, account, data, ip) {
      calls.push(['saveSubject', id, account.id, data.kode, ip]);
      return { ok: true, id: 33 };
    },
    async deleteSubject(id, account, subjectId, dry, ip) {
      calls.push(['deleteSubject', id, account.id, subjectId, dry, ip]);
      return { ok: true, mapel: 'SCI — IPA', slot: 2, ta: 1, sesi: 1,
        absensi_siswa: 1, absensi_guru: 1, poin_otomatis: 1, guru_pengampu: 1 };
    },
    async subjectImportCatalogs(id) {
      calls.push(['subjectImportCatalogs', id]);
      return { users: [{ id: 9, nama: 'Wali A', username: 'wali-a' }], mapel: [] };
    },
    async importSubjects(id, account, rows, ip) {
      calls.push(['importSubjects', id, account.id, rows.length, ip]);
      return { ok: true, masuk: 1, diperbarui: 0 };
    },
    async saveStudent(id, account, data) {
      calls.push(['saveStudent', id, account.id, data.nama]);
      return { id: 90 };
    },
    async bulkStudents(id, account, ids, action, classId, ip) {
      calls.push(['bulkStudents', id, account.id, ids, action, classId, ip]);
      return { ok: true, jumlah: ids.length };
    },
    async deleteStudent(id, account, studentId, ip) {
      calls.push(['deleteStudent', id, account.id, studentId, ip]);
      return { ok: true, ke_sampah: 1 };
    },
    async saveClass(id, account, data) {
      calls.push(['saveClass', id, account.id, data.nama]);
      return { id: 91 };
    },
    async saveCategory(id, account, data) {
      calls.push(['saveCategory', id, account.id, data.nama]);
      return { id: 92 };
    },
    async deleteCategory(id, account, categoryId, ip) {
      calls.push(['deleteCategory', id, account.id, categoryId, ip]);
      return { ok: true };
    },
    async deleteCategories(id, account, ids, ip) {
      calls.push(['deleteCategories', id, account.id, ids, ip]);
      return { ok: true, jumlah: ids.length, pesan: `${ids.length} kategori dihapus.` };
    },
    async deleteClass(id, account, classId, ip) {
      calls.push(['deleteClass', id, account.id, classId, ip]);
      return { ok: true };
    },
    async deleteClasses(id, account, ids, ip) {
      calls.push(['deleteClasses', id, account.id, ids, ip]);
      return { ok: true, dihapus: ids.length, pesan: `${ids.length} kelas dipindahkan ke Kotak Sampah.` };
    },
    async dumpAll(id) { calls.push(['backup', id]); return { app: 'tata-tertib-sekolah', jumlah: { siswa: 1 }, tabel: { siswa: [{ id: 1, nama: 'Siswa PG' }] } }; },
    async restoreAll(id, payload, account) { calls.push(['restore', id, account.id, payload.app]); return { total: 1, snapshot: 'tersimpan' }; },
    async settings(id) { calls.push(['settings', id]); return { sekolah_nama: 'Sekolah PG', backup_telegram_jam: '06:00, 15:00' }; },
    async saveSettingValues(id, account, values) { calls.push(['saveSettingValues', id, account && account.id, values.backup_telegram_auto]); },
    async trashList(id) {
      calls.push(['trashList', id]);
      return [{ id: 33, tabel: 'kejadian' }];
    },
    async restoreTrash(id, account, trashId, ip) {
      calls.push(['restoreTrash', id, account.id, trashId, ip]);
      if (trashId === 35) throw new Error('Data sampah tidak ditemukan.');
      return { tabel: 'kejadian', ref_id: 90, label: 'Siswa — Catatan' };
    },
    async purgeTrash(id, account, trashId, ip) {
      calls.push(['purgeTrash', id, account.id, trashId, ip]);
      return trashId === 33;
    }
  };
  const register = (method, route, handler) => routes.set(`${method} ${route}`, handler);
  const api = {
    get: (route, handler) => register('GET', route, handler),
    post: (route, handler) => register('POST', route, handler),
    del: (route, handler) => register('DELETE', route, handler),
    json: (res, status, body) => { res.statusCode = status; res.body = body; },
    fail: (res, status, error, extra) => {
      res.statusCode = status; res.body = { ok: false, error, ...(extra || {}) };
    },
    readBody: async req => req.body,
    contextOf: () => ({ scope: 'tenant', user, tenant }),
    tenantData,
    controlPlane: {
      async settings() { return { maintenance_aktif: '0' }; },
      async tenantFeatureAllowed() { return true; },
      async tenantCan() { return true; },
      async revokeTenantSessions(id) { calls.push(['revoke', id]); },
      async setPortalSlug(id, slug, by) {
        calls.push(['setPortalSlug', id, slug, by]);
        return { slug, path: `/${slug}/portal-siswa`, oldPath: '/old/portal-siswa' };
      }
    },
    whatsapp: {
      async config(id) {
        calls.push(['waConfig', id]);
        return {
          values: { sekolah_nama: 'SMK PostgreSQL' },
          gateway: { aktif: true, url: 'https://api.fonnte.com/send', token: 'test-token', cooldownJam: 24, template: 'Pesan {nama}' }
        };
      },
      async settingsView(id) {
        calls.push(['waSettingsView', id]);
        return { ok: true, config: { aktif: true, alfa_aktif: 1 } };
      },
      async saveSettings(id, account, body, ip) {
        calls.push(['waSaveSettings', id, account.id, body.aktif, ip]);
        return { ok: true, pesan: 'Pengaturan disimpan.' };
      },
      async lastMap(id) { calls.push(['waLastMap', id]); return new Map(); },
      lockOf() { return null; },
      studentMessage(student, school, name, template) {
        calls.push(['waMessage', tenant.id, student.id, school, name, template]);
        return `Pesan ${student.nama}`;
      },
      async send(phone, message, config, id) {
        calls.push(['waSend', phone, message, config.aktif, id]);
        return { status: 'terkirim', error: '' };
      },
      async addLog(id, row) { calls.push(['waAddLog', id, row.jenis, row.siswaId]); return 12; },
      async logs(id, limit) { calls.push(['waLogs', id, limit]); return [{ id: 12 }]; }
    },
    postgresFeedback: {
      async list(options) { calls.push(['feedbackList', options.schema, options.userId]); return [{ id: 91 }]; },
      async stats(schema) { calls.push(['feedbackStats', schema]); return { total: 1, baru: 1 }; },
      async add(options) { calls.push(['feedbackAdd', options.schema, options.taId, options.data.pesan]); return 91; },
      async update(options) { calls.push(['feedbackUpdate', options.schema, options.id, options.status]); return true; },
      async remove(options) { calls.push(['feedbackRemove', options.schema, options.ids]); return options.ids.length; }
    },
    feedbackSchema: id => `tenant_${id}`,
    dbm: {
      TRASH_DAYS: 30,
      ORPHAN_CHECKS: [{ key: 'siswa_kelas', tabel: 'siswa', label: 'Siswa tanpa kelas' }],
      RESET_SCOPE: [
        { key: 'kejadian', label: 'Riwayat kejadian' },
        { key: 'jurnal', label: 'Jurnal' }
      ],
      ROLES: ['admin', 'guru'],
      ROLE_LABEL: { admin: 'Administrator', guru: 'Guru' },
      FEATURES: [{ key: 'dashboard', label: 'Dashboard', grup: 'Utama' }],
      BOTTOM_NAV_DEFAULT: { admin: ['dashboard'] },
      BOTTOM_NAV_MAX: 5,
      FEEDBACK_JENIS: [{ key: 'masukan', label: 'Masukan' }],
      FEEDBACK_STATUS: [
        { key: 'baru', label: 'Baru' }, { key: 'dibaca', label: 'Dibaca' },
        { key: 'diproses', label: 'Diproses' }, { key: 'selesai', label: 'Selesai' }
      ],
      now: () => '2027-01-01 08:00:00',
      userRoleList: account => [account.role],
      romanOf: value => String(value)
    },
    parseDOB: value => value,
    normalizePhone: value => value,
    ipOf: () => '127.0.0.1',
    identity: { async recordTenantAudit(...values) { calls.push(['audit', ...values]); } },
    parseBackupPayload: () => ({ app: 'tata-tertib-sekolah', tabel: { siswa: [] } }),
    importUsersPreview: (_buffer, _filename, existing) => {
      calls.push(['importUsersPreview', existing[0].username]);
      return [{ nama: 'Guru PG', username: 'guru-pg', role: 'guru', roles: [] }];
    },
    importStudentPreview: (_buffer, _filename, catalogs) => {
      calls.push(['importStudentPreview', catalogs.siswa[0].nama]);
      return [{ nama: 'Siswa Impor', kelas_id: 3, error: '', skip: false }];
    },
    importClassPreview: (_buffer, _filename, catalogs) => {
      calls.push(['importClassPreview', catalogs.wali[0].nama]);
      return [{ nama: 'XI RPL', tingkat: 'XI', error: '', skip: false }];
    },
    importCategoryPreview: (_buffer, _filename, catalogs) => {
      calls.push(['importCategoryPreview', catalogs.kategori[0].nama]);
      return [{ nama: 'Disiplin', jenis: 'pelanggaran', poin: 5, error: '', skip: false }];
    },
    importSubjectPreview: (_buffer, _filename, catalogs) => {
      calls.push(['importSubjectPreview', catalogs.users[0].username]);
      return [{ kode: 'SCI', nama: 'IPA', guru: [{ id: 9 }], error: '' }];
    },
    sendFile: (res, buffer, mime, filename) => {
      res.statusCode = 200; res.file = { buffer, mime, filename };
    },
    sendHtml: (res, html) => { res.statusCode = 200; res.html = html; },
    doc: {
      rekapHTML: options => `<html>print:${options.rows.length}:${options.kelas.nama}</html>`,
      rekapWord: options => `<html>word:${options.rows.length}:${options.ta}</html>`,
      suratHTML: options => `<html>surat:${options.siswa.nama}:${options.nomor}</html>`
    },
    telegramBackup: {
      DEFAULT_SCHEDULE: '06:00, 15:00',
      redactSettingRows: (_table, rows) => rows,
      maskSecret: () => '',
      safeSchedule: value => value,
      parseSchedule: value => [value],
      isValidToken: () => true,
      partsAt: () => ({ date: '2027-01-01', stamp: '20270101-0800' }),
      testConnection: async () => {},
      sendDocument: async () => {}
    },
    lib: {
      zip: () => Buffer.from('zip'), xlsxBuffer: () => Buffer.from('xlsx'),
      stampID: () => '01 Januari 2027'
    }
  };
  mountTenantRoutes(api);

  const invoke = async (method, route, req = {}, params = {}) => {
    const res = {};
    await routes.get(`${method} ${route}`)(req, res, req.query || {}, params);
    return res;
  };
  const master = await invoke('GET', '/api/master');
  assert.equal(master.statusCode, 200);
  assert.equal(master.body.kelas[0].nama, 'X RPL');
  const dashboard = await invoke('GET', '/api/dashboard', { query: { ta: '2', semester: 'ganjil' } });
  assert.equal(dashboard.statusCode, 200);
  assert.equal(dashboard.body.kpi.siswa, 1);
  const resetPreview = await invoke('GET', '/api/reset-ta/preview', { query: { ta: '2' } });
  assert.equal(resetPreview.statusCode, 200);
  assert.equal(resetPreview.body.jumlah.kejadian, 2);
  const resetConfirmation = await invoke('POST', '/api/reset-ta', {
    body: { konfirmasi: 'no', ta_id: 2, scope: ['kejadian'] }
  });
  assert.equal(resetConfirmation.statusCode, 400);
  const reset = await invoke('POST', '/api/reset-ta', {
    body: { konfirmasi: 'RESET', ta_id: 2, scope: ['kejadian', 'jurnal'] }
  });
  assert.equal(reset.statusCode, 200);
  assert.equal(reset.body.snapshot, 'tersimpan');
  assert.ok(calls.some(call => call[0] === 'resetYear' && call[2] === user.id && call[3] === 2));

  const portalSlug = await invoke('GET', '/api/portal-slug');
  assert.equal(portalSlug.statusCode, 200);
  assert.equal(portalSlug.body.path, '/school-pg/portal-siswa');
  const savedPortalSlug = await invoke('POST', '/api/portal-slug', { body: { slug: 'school-new' } });
  assert.equal(savedPortalSlug.statusCode, 200);
  assert.equal(savedPortalSlug.body.path, '/school-new/portal-siswa');

  const mobileNav = await invoke('GET', '/api/nav-mobile');
  assert.equal(mobileNav.statusCode, 200);
  assert.deepEqual(mobileNav.body.config.admin, ['dashboard']);
  const savedMobileNav = await invoke('POST', '/api/nav-mobile', {
    body: { role: 'guru', keys: ['dashboard'] }
  });
  assert.equal(savedMobileNav.statusCode, 200);
  assert.deepEqual(savedMobileNav.body.config.guru, ['dashboard']);
  const resetMobileNav = await invoke('POST', '/api/nav-mobile/reset', {
    body: { role: 'admin' }
  });
  assert.equal(resetMobileNav.statusCode, 200);
  assert.deepEqual(resetMobileNav.body.config.admin, ['dashboard']);
  user.role = 'guru';
  const deniedMobileNav = await invoke('GET', '/api/nav-mobile');
  assert.equal(deniedMobileNav.statusCode, 403);
  user.role = 'admin';

  const waSettings = await invoke('GET', '/api/wa/pengaturan');
  assert.equal(waSettings.statusCode, 200);
  const savedWaSettings = await invoke('POST', '/api/wa/pengaturan', { body: { aktif: true } });
  assert.equal(savedWaSettings.statusCode, 200);
  const waSend = await invoke('POST', '/api/wa/siswa/:id', {}, { id: '12' });
  assert.equal(waSend.statusCode, 200);
  assert.equal(waSend.body.status, 'terkirim');
  const waStatus = await invoke('GET', '/api/wa/status', { query: { ids: '12' } });
  assert.equal(waStatus.statusCode, 200);
  const waMassal = await invoke('POST', '/api/wa/massal', { body: { ids: [12] } });
  assert.equal(waMassal.statusCode, 200);
  assert.deepEqual(waMassal.body.terkirim, ['Siswa PG']);
  const waLogs = await invoke('GET', '/api/wa/log', { query: { limit: '20' } });
  assert.equal(waLogs.statusCode, 200);
  assert.equal(waLogs.body.rows.length, 1);
  const waTest = await invoke('POST', '/api/wa/uji', {
    body: { phone: '08123456789', pesan: 'uji' }
  });
  assert.equal(waTest.statusCode, 200);

  const feedbackRows = await invoke('GET', '/api/feedback', {
    query: { status: 'baru', q: 'bantuan' }
  });
  assert.equal(feedbackRows.statusCode, 200);
  assert.equal(feedbackRows.body.semua, true);
  assert.equal(feedbackRows.body.rows[0].id, 91);
  const feedbackAdded = await invoke('POST', '/api/feedback', {
    body: { jenis: 'masukan', pesan: 'Masukan dari PostgreSQL' }
  });
  assert.equal(feedbackAdded.statusCode, 200);
  assert.equal(feedbackAdded.body.id, 91);
  const feedbackStatus = await invoke('POST', '/api/feedback/status', {
    body: { id: 91, status: 'selesai', balasan: 'Sudah ditangani.' }
  });
  assert.equal(feedbackStatus.statusCode, 200);
  const feedbackDeleted = await invoke('POST', '/api/feedback/delete', { body: { ids: [91] } });
  assert.equal(feedbackDeleted.statusCode, 200);
  assert.equal(feedbackDeleted.body.jumlah, 1);

  const options = await invoke('GET', '/api/siswa-options', { query: { all: '1', q: 'Siswa' } });
  assert.equal(options.statusCode, 200);
  assert.equal(options.body.rows[0].nama, 'Siswa PG');
  const detection = await invoke('GET', '/api/deteksi', { query: { ta: '2' } });
  assert.equal(detection.statusCode, 200);
  assert.equal(detection.body.list.length, 1);
  const history = await invoke('GET', '/api/riwayat', { query: { ta: '2' } });
  assert.equal(history.statusCode, 200);
  assert.equal(history.body.rows[0].sumber, 'kejadian');
  const deletedHistory = await invoke('POST', '/api/riwayat/hapus-massal', {
    body: { items: [{ sumber: 'kejadian', id: 19 }] }
  });
  assert.equal(deletedHistory.statusCode, 200);
  assert.equal(calls.some(call => call[0] === 'deleteActivityHistory' && call[3] === 1), true);
  const analytics = await invoke('GET', '/api/analitik', { query: { ta: '2' } });
  assert.equal(analytics.statusCode, 200);
  assert.equal(analytics.body.filters.taId, 2);
  const calendar = await invoke('GET', '/api/kalender', { query: { ta: '2', bulan: '2027-01' } });
  assert.equal(calendar.statusCode, 200);
  assert.equal(calendar.body.filters.taId, 2);
  const checklist = await invoke('GET', '/api/setup-checklist');
  assert.equal(checklist.statusCode, 200);
  const orphanAudit = await invoke('GET', '/api/audit-data');
  assert.equal(orphanAudit.statusCode, 200);
  assert.equal(orphanAudit.body.tabel[0].key, 'siswa_kelas');
  const orphanDelete = await invoke('POST', '/api/audit-data/delete', {
    body: { items: [{ tabel: 'siswa', ids: [17] }] }
  });
  assert.equal(orphanDelete.statusCode, 200);
  const pointReport = await invoke('GET', '/api/laporan/rekap', {
    query: { ta: '2', semester: 'ganjil', kelas: '3', status: 'all' }
  });
  assert.equal(pointReport.statusCode, 200);
  assert.equal(pointReport.body.rows[0].keterangan, 'Pelanggaran: Terlambat');
  const printedReport = await invoke('GET', '/api/rekap/print', {
    query: { ta: '2', kelas: '3' }
  });
  assert.equal(printedReport.statusCode, 200);
  assert.match(printedReport.html, /print:1:X RPL/);
  const excelReport = await invoke('GET', '/api/export/rekap.xlsx', { query: { ta: '2' } });
  assert.equal(excelReport.statusCode, 200);
  assert.equal(excelReport.file.filename, 'rekap-poin-2026-2027.xlsx');
  const wordReport = await invoke('GET', '/api/export/rekap.doc', { query: { ta: '2' } });
  assert.equal(wordReport.statusCode, 200);
  assert.match(wordReport.file.buffer.toString(), /word:1:2026\/2027/);
  const letter = await invoke('GET', '/api/surat/:id', {
    query: { jenis: 'sp1', paper: 'A4' }
  }, { id: '12' });
  assert.equal(letter.statusCode, 200);
  assert.match(letter.html, /surat:Siswa PG:001\/SP-I\/2027/);
  const incidents = await invoke('GET', '/api/kejadian', {
    query: { ta: '2', semester: 'ganjil', siswa: '12', kelas: '3', jenis: 'pelanggaran', q: 'Siswa' }
  });
  assert.equal(incidents.statusCode, 200);
  assert.equal(incidents.body.rows[0].id, 19);
  assert.equal(incidents.body.filters.taId, 2);
  const savedIncident = await invoke('POST', '/api/kejadian/save', {
    body: { siswa_id: 12, kategori_id: 8 }
  });
  assert.equal(savedIncident.statusCode, 200);
  assert.equal(savedIncident.body.baris, 1);
  const deletedIncident = await invoke('DELETE', '/api/kejadian/:id', {}, { id: '19' });
  assert.equal(deletedIncident.statusCode, 200);
  assert.equal(deletedIncident.body.ke_sampah, 1);
  const deletedIncidents = await invoke('POST', '/api/kejadian/bulk-delete', {
    body: { ids: [19, 20] }
  });
  assert.equal(deletedIncidents.statusCode, 200);
  assert.equal(deletedIncidents.body.jumlah, 2);
  const followUps = await invoke('GET', '/api/tindak-lanjut', { query: { status: 'pemantauan' } });
  assert.equal(followUps.statusCode, 200);
  assert.equal(followUps.body.stats.total, 1);
  const savedFollowUp = await invoke('POST', '/api/tindak-lanjut/save', {
    body: { siswa_id: 12, jenis: 'Konseling' }
  });
  assert.equal(savedFollowUp.statusCode, 200);
  const deletedFollowUp = await invoke('DELETE', '/api/tindak-lanjut/:id', {}, { id: '21' });
  assert.equal(deletedFollowUp.statusCode, 200);
  const journals = await invoke('GET', '/api/jurnal', { query: { ta: '2', tanggal: '2027-01-01' } });
  assert.equal(journals.statusCode, 200);
  assert.equal(journals.body.rows[0].id, 22);
  const savedJournal = await invoke('POST', '/api/jurnal/save', {
    body: { siswa_id: 12, kategori_id: 8 }
  });
  assert.equal(savedJournal.statusCode, 200);
  const users = await invoke('GET', '/api/users');
  assert.equal(users.statusCode, 200);
  assert.equal(users.body.rows[0].nama, 'Admin PG');
  const userTemplate = await invoke('GET', '/api/users-template.xlsx');
  assert.equal(userTemplate.statusCode, 200);
  assert.equal(userTemplate.file.filename, 'template-import-akun-guru.xlsx');
  const importPreview = await invoke('POST', '/api/users/import/preview', {
    body: { base64: Buffer.from('xlsx').toString('base64'), filename: 'users.xlsx' }
  });
  assert.equal(importPreview.statusCode, 200);
  assert.equal(importPreview.body.siap, 1);
  const importCommit = await invoke('POST', '/api/users/import/commit', {
    body: { rows: importPreview.body.rows }
  });
  assert.equal(importCommit.statusCode, 200);
  assert.equal(importCommit.body.masuk, 1);
  for (const [feature, template, preview, commit, fileName] of [
    ['siswa', '/api/siswa-template.xlsx', '/api/siswa/import/preview', '/api/siswa/import/commit', 'template-import-siswa.xlsx'],
    ['kelas', '/api/kelas-template.xlsx', '/api/kelas/import/preview', '/api/kelas/import/commit', 'template-import-kelas.xlsx'],
    ['kategori', '/api/kategori-template.xlsx', '/api/kategori/import/preview', '/api/kategori/import/commit', 'template-import-kategori-poin.xlsx']
  ]) {
    const templateResponse = await invoke('GET', template);
    assert.equal(templateResponse.statusCode, 200);
    assert.equal(templateResponse.file.filename, fileName);
    const previewResponse = await invoke('POST', preview, {
      body: { base64: Buffer.from('xlsx').toString('base64'), filename: 'import.xlsx' }
    });
    assert.equal(previewResponse.statusCode, 200);
    assert.equal(previewResponse.body.siap, 1);
    const commitResponse = await invoke('POST', commit, {
      body: { rows: previewResponse.body.rows }
    });
    assert.equal(commitResponse.statusCode, 200);
    assert.equal(commitResponse.body.masuk, 1);
    const parserCall = {
      siswa: 'importStudentPreview', kelas: 'importClassPreview', kategori: 'importCategoryPreview'
    }[feature];
    assert.ok(calls.some(call => call[0] === parserCall));
  }
  const subjects = await invoke('GET', '/api/mapel', { query: { ta: '2' } });
  assert.equal(subjects.statusCode, 200);
  assert.equal(subjects.body.rows[0].kode, 'SCI');
  const savedSubject = await invoke('POST', '/api/mapel/save', {
    body: { kode: 'SCI', nama: 'IPA', guru_ids: [9] }
  });
  assert.equal(savedSubject.statusCode, 200);
  const subjectTemplate = await invoke('GET', '/api/mapel/template.xlsx');
  assert.equal(subjectTemplate.statusCode, 200);
  assert.equal(subjectTemplate.file.filename, 'template-mata-pelajaran.xlsx');
  const subjectPreview = await invoke('POST', '/api/mapel/import/preview', {
    body: { base64: Buffer.from('xlsx').toString('base64'), filename: 'mapel.xlsx' }
  });
  assert.equal(subjectPreview.statusCode, 200);
  assert.equal(subjectPreview.body.siap, 1);
  const subjectCommit = await invoke('POST', '/api/mapel/import/commit', {
    body: { rows: subjectPreview.body.rows }
  });
  assert.equal(subjectCommit.statusCode, 200);
  assert.equal(subjectCommit.body.masuk, 1);
  const subjectDryRun = await invoke('DELETE', '/api/mapel/:id', {
    query: { dry: '1' }
  }, { id: '33' });
  assert.equal(subjectDryRun.statusCode, 200);
  assert.equal(subjectDryRun.body.dampak.slot, 2);
  const subjectDelete = await invoke('DELETE', '/api/mapel/:id', {}, { id: '33' });
  assert.equal(subjectDelete.statusCode, 200);
  assert.equal(subjectDelete.body.dampak.mapel, 'SCI — IPA');
  assert.ok(calls.some(call => call[0] === 'subjectImportCatalogs'));
  assert.ok(calls.some(call => call[0] === 'importSubjects'));
  const savedUser = await invoke('POST', '/api/users/save', {
    body: { nama: 'Guru PG', username: 'guru-pg', password: 'rahasia123' }
  });
  assert.equal(savedUser.statusCode, 200);
  assert.equal(savedUser.body.id, 90);
  const savedProfile = await invoke('POST', '/api/profile/save', {
    body: { nama: 'Admin Update', username: 'admin-update' }
  });
  assert.equal(savedProfile.statusCode, 200);
  assert.equal(savedProfile.body.user.username, 'admin-update');
  const settingsView = await invoke('GET', '/api/settings');
  assert.equal(settingsView.statusCode, 200);
  const storage = await invoke('GET', '/api/storage');
  assert.equal(storage.statusCode, 200);
  assert.equal(storage.body.storage.file_count, 2);
  const files = await invoke('GET', '/api/files', { query: { jenis: 'bukti', q: 'uji' } });
  assert.equal(files.statusCode, 200);
  assert.equal(files.body.rows[0].id, 71);
  const deletedFiles = await invoke('POST', '/api/files/delete', {
    body: { ids: [71] }
  });
  assert.equal(deletedFiles.statusCode, 200);
  assert.equal(deletedFiles.body.dihapus, 1);
  const savedSettings = await invoke('POST', '/api/settings/save', {
    body: { data: { sekolah_nama: 'SMK Update' } }
  });
  assert.equal(savedSettings.statusCode, 200);
  assert.equal(savedSettings.body.settings.sekolah_nama, 'SMK Update');
  const savedNav = await invoke('POST', '/api/settings/nav', {
    body: { nav: { dashboard: { label: 'Beranda' } } }
  });
  assert.equal(savedNav.statusCode, 200);
  const savedYear = await invoke('POST', '/api/settings/tahun', { body: { ta: 2 } });
  assert.equal(savedYear.statusCode, 200);
  const scheduleSettings = await invoke('GET', '/api/jadwal/pengaturan');
  assert.equal(scheduleSettings.statusCode, 200);
  assert.equal(scheduleSettings.body.ta, 2);
  const scheduleSettingsSaved = await invoke('POST', '/api/jadwal/pengaturan', {
    body: { hari: [1], max_jam: 4, sesi: [{ mulai: '07:00' }] }
  });
  assert.equal(scheduleSettingsSaved.statusCode, 200);
  assert.ok(calls.some(call => call[0] === 'saveScheduleSettings'));
  const scheduleMatrix = await invoke('GET', '/api/jadwal', { query: { ta: '2' } });
  assert.equal(scheduleMatrix.statusCode, 200);
  assert.equal(scheduleMatrix.body.rows[0].id, 501);
  assert.ok(calls.some(call => call[0] === 'scheduleMatrix' && call[2] === '2'));
  const levelSettings = await invoke('GET', '/api/tingkat');
  assert.equal(levelSettings.statusCode, 200);
  assert.equal(levelSettings.body.config.list[0], 'X');
  const savedLevels = await invoke('POST', '/api/tingkat', {
    body: { jenjang: 'SMK', mode: 'angka', terapkan: true }
  });
  assert.equal(savedLevels.statusCode, 200);
  assert.equal(savedLevels.body.config.list[0], '10');
  assert.equal(savedLevels.body.hasil.diubah, 1);
  const appliedLevels = await invoke('POST', '/api/tingkat/terapkan', { body: {} });
  assert.equal(appliedLevels.statusCode, 200);
  const trash = await invoke('GET', '/api/trash');
  assert.equal(trash.statusCode, 200);
  assert.equal(trash.body.ringkas.kejadian, 1);
  const trashRestore = await invoke('POST', '/api/trash/restore', {
    body: { ids: [34, 35] }
  });
  assert.equal(trashRestore.statusCode, 200);
  assert.equal(trashRestore.body.dipulihkan, 1);
  assert.deepEqual(trashRestore.body.gagal, ['Data sampah tidak ditemukan.']);
  const trashDelete = await invoke('POST', '/api/trash/delete', { body: { ids: [33, 34] } });
  assert.equal(trashDelete.statusCode, 200);
  assert.equal(trashDelete.body.jumlah, 1);
  const deletedCategory = await invoke('DELETE', '/api/kategori/:id', {}, { id: '92' });
  assert.equal(deletedCategory.statusCode, 200);
  const deletedCategories = await invoke('POST', '/api/kategori/bulk-delete', {
    body: { ids: [92, 93] }
  });
  assert.equal(deletedCategories.statusCode, 200);
  assert.equal(deletedCategories.body.jumlah, 2);
  const yearList = await invoke('GET', '/api/tahun');
  assert.equal(yearList.statusCode, 200);
  assert.equal(yearList.body.rows[0].nama, '2026/2027');
  const yearImpact = await invoke('GET', '/api/tahun/:id/dampak', {}, { id: '2' });
  assert.equal(yearImpact.statusCode, 200);
  assert.equal(yearImpact.body.dampak.siswa, 1);
  const refusedYearDelete = await invoke('POST', '/api/tahun/delete', { body: { id: 2 } });
  assert.equal(refusedYearDelete.statusCode, 409);
  assert.equal(refusedYearDelete.body.dampak.siswa, 1);
  const forcedYearDelete = await invoke('POST', '/api/tahun/delete', {
    body: { id: 2, paksa: true }
  });
  assert.equal(forcedYearDelete.statusCode, 200);
  assert.equal(forcedYearDelete.body.snapshot, 'tersimpan');
  const addedYear = await invoke('POST', '/api/tahun/save', {
    body: { nama: '2027/2028' }
  });
  assert.equal(addedYear.statusCode, 200);
  const deletedUser = await invoke('DELETE', '/api/users/:id', {}, { id: '90' });
  assert.equal(deletedUser.statusCode, 200);
  const updatedPermission = await invoke('POST', '/api/permissions', {
    body: { role: 'guru', perms: { siswa: { view: 1 } } }
  });
  assert.equal(updatedPermission.statusCode, 200);

  const students = await invoke('GET', '/api/siswa', {
    query: { ta: '2', kelas: '3', q: 'Siswa', status: 'all', status_siswa: 'aktif' }
  });
  assert.equal(students.statusCode, 200);
  assert.equal(students.body.rows[0].nama, 'Siswa PG');
  assert.equal(students.body.filters.taId, 2);

  const detail = await invoke('GET', '/api/siswa/:id', {}, { id: '12' });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.body.siswa.id, '12');

  const saved = await invoke('POST', '/api/siswa/save', {
    body: { nama: 'Siswa Baru', tanggal_lahir: '2010-01-02' }
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.id, 90);
  const bulkMovedStudents = await invoke('POST', '/api/siswa/bulk', {
    body: { ids: [12, 13], aksi: 'kelas', kelas_id: 3 }
  });
  assert.equal(bulkMovedStudents.statusCode, 200);
  const bulkDeletedStudents = await invoke('POST', '/api/siswa/bulk', {
    body: { ids: [12, 13], aksi: 'delete' }
  });
  assert.equal(bulkDeletedStudents.statusCode, 200);
  const deletedStudent = await invoke('DELETE', '/api/siswa/:id', {}, { id: '12' });
  assert.equal(deletedStudent.statusCode, 200);
  const deletedClass = await invoke('DELETE', '/api/kelas/:id', {}, { id: '91' });
  assert.equal(deletedClass.statusCode, 200);
  const deletedClasses = await invoke('POST', '/api/kelas/bulk-delete', {
    body: { ids: [91, 92] }
  });
  assert.equal(deletedClasses.statusCode, 200);
  assert.equal(deletedClasses.body.dihapus, 2);
  assert.ok(calls.filter(call => !call[0].endsWith('Preview')
      && !['waMessage', 'waSend', 'feedbackList', 'feedbackStats', 'feedbackAdd',
        'feedbackUpdate', 'feedbackRemove'].includes(call[0]))
    .every(call => call[1] === tenant.id));
  assert.ok(calls.some(call => call[0] === 'restoreTrash' && call[1] === tenant.id && call[4] === '127.0.0.1'));

  const backupInfo = await invoke('GET', '/api/backup/info');
  assert.equal(backupInfo.statusCode, 200);
  assert.equal(backupInfo.body.total, 1);
  const restore = await invoke('POST', '/api/backup/restore', { body: { base64: 'backup' } });
  assert.equal(restore.statusCode, 200);
  assert.equal(restore.body.total, 1);
  assert.ok(calls.some(call => call[0] === 'revoke' && call[1] === tenant.id));

  api.controlPlane.tenantFeatureAllowed = async () => false;
  const denied = await invoke('GET', '/api/kategori');
  assert.equal(denied.statusCode, 403);
});
