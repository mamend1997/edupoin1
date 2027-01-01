import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mountSaasRoutes from '../saas-routes.js';

test('PostgreSQL self-registration requires sent OTP and creates an authenticated tenant', async () => {
  const routes = new Map();
  const sentMessages = [];
  const audit = [];
  let provisionInput;
  let sessionCreated = false;
  const tenant = {
    id: 88, kode: '5088', nama: 'SMK Contoh Baru', jenjang: 'SMK',
    alamat: 'Alamat Sekolah', kepala: 'Kepala Sekolah', telp: '628123456789',
    email_admin: 'admin@example.test', paket: 'basic', paket_nama: 'Basic',
    aktif_sampai: '2027-01-08', status_label: 'Uji Coba',
    created_at: '2027-01-01', portal_slug: 'smk-contoh-baru',
    portal_path: '/smk-contoh-baru/portal-siswa', fitur: ['dashboard', 'langganan']
  };
  const postgresControlPlane = {
    async branding() {
      return {
        pendaftaran_aktif: true, maintenance: false, daftar_otp_aktif: true,
        daftar_min_detik: 0, daftar_limit_jam: 5, daftar_limit_hari: 20,
        trial_hari: 7, recaptcha_site: ''
      };
    },
    async settings() { return { paket_default: 'basic', recaptcha_secret: '' }; },
    async waConfig() { return { aktif: true, url: 'https://api.fonnte.com/send' }; },
    async waSend(phone, message, options) {
      sentMessages.push({ phone, message, options });
      return { ok: true };
    },
    async recordAudit(...entry) { audit.push(entry); },
    async tenantNameExists() { return false; },
    async paketList() { return [{ kode: 'basic' }]; },
    async createTenant(input) {
      provisionInput = input;
      return { tenant, admin_username: 'admin', admin_password: 'unused' };
    },
    async tenantSignupDetails(id, username) {
      assert.equal(id, tenant.id);
      assert.equal(username, 'admin');
      return {
        tenant, admin: { id: 1, nama: 'Admin Baru', username: 'admin', role: 'admin' },
        kelas: ['X RPL', 'XI RPL'], jumlah_kategori: 19, jumlah_siswa: 0,
        tahun_ajaran: '2026/2027'
      };
    }
  };

  const register = (method, route, handler) => routes.set(`${method} ${route}`, handler);
  const apiCtx = {
    get: (route, handler) => register('GET', route, handler),
    post: (route, handler) => register('POST', route, handler),
    del: (route, handler) => register('DELETE', route, handler),
    json: (res, status, body) => { res.statusCode = status; res.body = body; },
    fail: (res, status, error) => { res.statusCode = status; res.body = { ok: false, error }; },
    readBody: async req => req.body,
    readRaw: async req => req.rawBody,
    guardSuper: () => true,
    guardTenant: () => null,
    ipOf: () => '127.0.0.1',
    lib: {
      normPhone(value) {
        const digits = String(value || '').replace(/\D/g, '');
        return digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
      }
    },
    saas: {
      TIKET_STATUS: [], TIKET_KATEGORI: [], settingsDefaults: () => ({}),
      isOn: value => String(value) === '1', youtubeId: () => ''
    },
    dbm: {
      db: {}, JENJANG: ['SMK'], JENJANG_LABEL: { SMK: 'SMK' },
      FEATURES: [{ key: 'dashboard', label: 'Dashboard' }, { key: 'langganan', label: 'Langganan' }]
    },
    path, fs, appBaseUrl: () => 'https://app.example.test',
    postgresAuthStage: true, postgresControlPlane,
    createPostgresTenantSession: async (res, user, req, sessionTenant) => {
      assert.equal(user.username, 'admin');
      assert.equal(sessionTenant.id, tenant.id);
      sessionCreated = true;
    }
  };
  mountSaasRoutes(apiCtx);

  const invoke = async (route, body) => {
    const res = {};
    await routes.get(`POST ${route}`)({
      body, headers: { 'user-agent': 'test-agent' }, socket: { remoteAddress: '127.0.0.1' }
    }, res);
    return res;
  };

  const otpSent = await invoke('/api/daftar/otp', { telp: '08123456789' });
  assert.equal(otpSent.statusCode, 200);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].options.logMessage, 'OTP pendaftaran sekolah (kode disamarkan)');
  const otp = /Anda: (\d{6})\./.exec(sentMessages[0].message);
  assert.ok(otp);

  const form = {
    nama_sekolah: 'SMK Contoh Baru', jenjang: 'SMK', alamat: 'Alamat Sekolah',
    admin_nama: 'Admin Baru', email: 'admin@example.test', telp: '08123456789',
    password: 'StrongPass1!', otp: otp[1], t0: Date.now() - 5000
  };
  const wrongOtp = await invoke('/api/daftar', { ...form, otp: '000000' });
  assert.equal(wrongOtp.statusCode, 400);
  assert.match(wrongOtp.body.error, /OTP salah/);

  const registered = await invoke('/api/daftar', form);
  assert.equal(registered.statusCode, 200);
  assert.equal(registered.body.auto_login, true);
  assert.equal(registered.body.kode, tenant.kode);
  assert.equal(registered.body.tahun_ajaran, '2026/2027');
  assert.deepEqual(registered.body.ringkasan.kelas, ['X RPL', 'XI RPL']);
  assert.equal(sessionCreated, true);
  assert.equal(provisionInput.admin_password, form.password);
  assert.equal(provisionInput.trial_hari, 7);
  assert.equal(sentMessages.length, 2);
  assert.ok(audit.some(row => row[1] === 'DAFTAR MANDIRI'));
});

test('Super Admin default-menu routes read and save PostgreSQL settings', async () => {
  const routes = new Map();
  let saved;
  const postgresControlPlane = {
    async menuDefault() {
      return [{ key: 'dashboard', label: 'Ringkasan', icon: 'LayoutDashboard', hidden: 0, urutan: 1 }];
    },
    async saveMenuDefault(rows, options) {
      saved = { rows, options };
      return { rows, terpasang: options.terapkan ? 2 : 0 };
    }
  };
  const register = (method, route, handler) => routes.set(`${method} ${route}`, handler);
  const apiCtx = {
    get: (route, handler) => register('GET', route, handler),
    post: (route, handler) => register('POST', route, handler),
    del: (route, handler) => register('DELETE', route, handler),
    json: (res, status, body) => { res.statusCode = status; res.body = body; },
    fail: (res, status, error) => { res.statusCode = status; res.body = { ok: false, error }; },
    readBody: async req => req.body,
    guardSuper: () => true,
    contextOf: () => ({ user: { nama: 'Admin PG' } }),
    adminName: () => 'Admin PG',
    saas: { TIKET_STATUS: [], TIKET_KATEGORI: [], settingsDefaults: () => ({}), isOn: () => false, youtubeId: () => '' },
    dbm: {
      db: {}, JENJANG: [], JENJANG_LABEL: {}, FEATURES: [{ key: 'dashboard', label: 'Dashboard', grup: 'Umum' }],
      DEFAULT_NAV: [{ key: 'dashboard', label: 'Dashboard', icon: 'LayoutDashboard' }]
    },
    path, fs, appBaseUrl: () => 'https://app.example.test',
    postgresAuthStage: true, postgresControlPlane
  };
  mountSaasRoutes(apiCtx);

  const read = {};
  await routes.get('GET /api/super/menu-default')({}, read);
  assert.equal(read.statusCode, 200);
  assert.equal(read.body.rows[0].label, 'Ringkasan');
  assert.equal(read.body.fitur_all[0].key, 'dashboard');

  const write = {};
  const rows = [{ key: 'dashboard', label: 'Ringkasan', hidden: 0, urutan: 1 }];
  await routes.get('POST /api/super/menu-default')({ body: { rows, terapkan: true } }, write);
  assert.equal(write.statusCode, 200);
  assert.deepEqual(saved, { rows, options: { terapkan: true, oleh: 'Admin PG' } });
  assert.match(write.body.pesan, /diterapkan ke 2 sekolah/);
});
