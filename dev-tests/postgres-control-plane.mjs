import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import identityModule from '../postgres-identity.js';
import controlPlaneModule from '../postgres-control-plane.js';
import payment from '../payment.js';
import crypto from 'node:crypto';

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

test('PostgreSQL control plane serves imported dashboard, tenant list, stats, and branding', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const identity = identityModule.createPostgresIdentityStore(postgres, {
    now: () => '2026-12-31 10:00:00'
  });

  test('PostgreSQL control-plane backup redacts secrets and restore snapshots state and clears sessions', async () => {
    const engine = new PGlite();
    await engine.exec(schemaSql);
    const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
    const identity = identityModule.createPostgresIdentityStore(postgres, {
      now: () => '2026-12-31 10:00:00'
    });
    const controlPlane = controlPlaneModule.createPostgresControlPlane(postgres, identity, {
      today: () => '2026-12-31',
      now: () => '2026-12-31 10:00:00',
      isOn: value => String(value) === '1'
    });
    try {
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES
         ('app_nama','EduPoin Backup'),('wa_api_token','private-token')`
      );
      await identity.sessionSave('backup-session', {
        scope: 'super', userId: 1, tenantId: null, ua: 'test-agent'
      });
      const backup = await controlPlane.dumpControlPlane((_table, rows) => rows.map(row =>
        row.key === 'wa_api_token' ? { ...row, value: '' } : row
      ));
      assert.equal(backup.app, 'tata-tertib-platform');
      assert.equal(backup.tabel.saas_settings.find(row => row.key === 'wa_api_token').value, '');
      await postgres.query("UPDATE saas_settings SET value='Changed' WHERE key='app_nama'");
      const restored = await controlPlane.restoreControlPlane(backup, 'Admin Test', '127.0.0.1');
      assert.equal(restored.snapshot, 'tersimpan');
      assert.equal((await identity.settings()).app_nama, 'EduPoin Backup');
      assert.equal(await identity.sessionGet('backup-session'), null);
      const snapshots = await postgres.query('SELECT COUNT(*) AS count FROM saas_backup_snapshot');
      assert.equal(Number(snapshots.rows[0].count), 1);
    } finally {
      await postgres.close();
    }
  });

  test('PostgreSQL tenant provisioning seeds one admin and permanent deletion is atomic', async () => {
    const engine = new PGlite();
    await engine.exec(schemaSql);
    const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
    const identity = identityModule.createPostgresIdentityStore(postgres, {
      now: () => '2026-12-31 10:00:00'
    });
    const seedData = {
      JENJANG: ['SMK', 'SMA'],
      ROLES: ['admin', 'guru'],
      FEATURES: [{ key: 'dashboard' }, { key: 'langganan' }],
      ACTIONS: ['view', 'write', 'delete'],
      DEFAULT_PERMS: { guru: { view: ['dashboard'] } },
      ACCOUNT_FEATURES: ['langganan'],
      OPEN_WRITE_FEATURES: [],
      DEFAULT_NAV: [
        { key: 'dashboard', label: 'Dashboard', icon: 'LayoutDashboard' },
        { key: 'siswa', label: 'Data Siswa', icon: 'Users' }
      ],
      SETTINGS_DEFAULT: {
        sekolah_npsn: 'seed-npsn', sekolah_nama: 'Sekolah Seed',
        sekolah_bentuk: 'SMK', nav_ui: '', absensi_poin_alfa: '5',
        absensi_poin_bolos: '10'
      },
      DEFAULT_KATEGORI: [['Terlambat', 'pelanggaran', 5, 'Datang terlambat']],
      DEFAULT_ABSENSI_KATEGORI: [
        { key: 'absensi_alfa', nama: 'Alpha', jenis: 'pelanggaran', poin: 5, keterangan: 'Alpha' },
        { key: 'absensi_bolos', nama: 'Bolos', jenis: 'pelanggaran', poin: 10, keterangan: 'Bolos' }
      ],
      BK_JENIS_DEFAULT: [{ nama: 'Konseling', kategori: 'individual', sasaran: 'siswa' }],
      ASESMEN_DEFAULT: [{
        kode: 'akpd', nama: 'AKPD', deskripsi: 'Uji', petunjuk: 'Isi',
        tipe: 'likert4', soal: [['pribadi', 'indikator', 'Pertanyaan']]
      }],
      kelasDefaultForJenjang: () => [
        { nama: 'Kelas X', tingkat: 'X', jurusan: '', urut: 1 },
        { nama: 'Kelas XI', tingkat: 'XI', jurusan: '', urut: 2 }
      ]
    };
    const controlPlane = controlPlaneModule.createPostgresControlPlane(postgres, identity, {
      today: () => '2026-12-31',
      now: () => '2026-12-31 10:00:00',
      isOn: value => String(value) === '1',
      settingsDefaults: () => ({
        paket_default: 'basic', trial_hari: '7', domain_info: 'platform.example.test'
      }),
      resolveCname: async () => ['platform.example.test'],
      resolve4: async () => [],
      dbm: seedData,
      hashPassword: value => `hashed:${value}`,
      randomPassword: () => 'Generated-Password-42',
      slugIsReserved: value => value === 'api'
    });

    try {
      await postgres.query(
        `INSERT INTO saas_paket(kode,nama,harga_bulanan,harga_tahunan,fitur,aktif,urutan,trial_hari)
         VALUES('basic','Basic',100,1000,'[]',1,1,7)`
      );
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES('app_nama','EduPoin')`
      );
      const created = await controlPlane.createTenant({
        nama: 'SMA Baru', jenjang: 'SMA', telp: '08123456789'
      }, 'Platform Test');
      assert.match(created.tenant.kode, /^\d{4}$/);
      assert.equal(created.tenant.status, 'trial');
      assert.equal(created.admin_username, 'admin');
      assert.equal(created.admin_password, 'Generated-Password-42');
      const schema = postgres.schemaForTenantId(created.tenant.id);
      const seeded = await postgres.withSchema(schema, async () => {
        const [users, categories, permissions, classes, settings, instruments, questions, bkTypes] =
          await Promise.all([
            postgres.query('SELECT id,username,pass_hash,role FROM users'),
            postgres.query('SELECT count(*)::int AS count FROM kategori'),
            postgres.query('SELECT count(*)::int AS count FROM permissions'),
            postgres.query('SELECT count(*)::int AS count FROM kelas'),
            postgres.query(`SELECT key,value FROM settings WHERE key IN ('sekolah_nama','sekolah_npsn','tenant_kode','ta_aktif','app_nama')`),
            postgres.query('SELECT count(*)::int AS count FROM asesmen_instrumen'),
            postgres.query('SELECT count(*)::int AS count FROM asesmen_soal'),
            postgres.query('SELECT count(*)::int AS count FROM bk_jenis')
          ]);
        return {
          users: users.rows, categories: Number(categories.rows[0].count),
          permissions: Number(permissions.rows[0].count), classes: Number(classes.rows[0].count),
          settings: Object.fromEntries(settings.rows.map(row => [row.key, row.value])),
          instruments: Number(instruments.rows[0].count),
          questions: Number(questions.rows[0].count), bkTypes: Number(bkTypes.rows[0].count)
        };
      });
      assert.equal(seeded.users.length, 1);
      assert.equal(seeded.users[0].username, 'admin');
      assert.equal(seeded.users[0].pass_hash, 'hashed:Generated-Password-42');
      assert.equal(seeded.categories, 3);
      assert.equal(seeded.permissions, 12);
      assert.equal(seeded.classes, 2);
      assert.equal(seeded.instruments, 1);
      assert.equal(seeded.questions, 1);
      assert.equal(seeded.bkTypes, 1);
      assert.equal(seeded.settings.sekolah_nama, 'SMA Baru');
      assert.equal(seeded.settings.sekolah_npsn, '');
      assert.equal(seeded.settings.tenant_kode, created.tenant.kode);
      assert.ok(seeded.settings.ta_aktif);
      assert.equal(seeded.settings.app_nama, 'EduPoin');

      assert.equal(await controlPlane.tenantNameExists('sma baru'), true);
      assert.equal(await controlPlane.tenantNameExists('Nama lain'), false);
      const signupDetails = await controlPlane.tenantSignupDetails(
        created.tenant.id, created.admin_username
      );
      assert.equal(signupDetails.admin.username, created.admin_username);
      assert.equal(signupDetails.admin.pass_hash, undefined);
      assert.equal(signupDetails.kelas.length, 2);
      assert.equal(signupDetails.jumlah_kategori, 3);
      assert.equal(signupDetails.tahun_ajaran, '2026/2027');

      const extended = await controlPlane.extendTenant(
        created.tenant.id, 1, 'Platform Test', 'Uji perpanjangan'
      );
      assert.equal(extended.aktif_sampai, '2027-02-07');
      const domainTenant = await controlPlane.setTenantDomain(
        created.tenant.id, 'https://www.sekolah.example.sch.id/portal', 'Platform Test'
      );
      assert.equal(domainTenant.custom_domain, 'sekolah.example.sch.id');
      const duplicateTenant = await controlPlane.createTenant({
        nama: 'SMA Kedua', jenjang: 'SMA', telp: '08123456780'
      }, 'Platform Test');
      assert.deepEqual(await controlPlane.menuDefault(), [
        { key: 'dashboard', label: 'Dashboard', icon: 'LayoutDashboard', hidden: 0, urutan: 1 },
        { key: 'siswa', label: 'Data Siswa', icon: 'Users', hidden: 0, urutan: 2 }
      ]);
      const menuSaved = await controlPlane.saveMenuDefault([
        { key: 'dashboard', label: 'Ringkasan', hidden: 0, urutan: 1 },
        { key: 'siswa', label: 'Siswa', icon: 'Users', hidden: 1, urutan: 2 }
      ], { terapkan: true, oleh: 'Platform Test' });
      assert.equal(menuSaved.terpasang, 2);
      assert.deepEqual(menuSaved.rows.map(row => row.label), ['Ringkasan', 'Siswa']);
      const tenantMenu = await postgres.withSchema(schema, () =>
        postgres.query("SELECT value FROM settings WHERE key='nav_ui'")
      );
      assert.deepEqual(JSON.parse(tenantMenu.rows[0].value), {
        dashboard: { label: 'Ringkasan', hidden: 0, order: 1 },
        siswa: { label: 'Siswa', hidden: 1, order: 2 }
      });
      await assert.rejects(
        () => controlPlane.setTenantDomain(
          duplicateTenant.tenant.id, 'sekolah.example.sch.id', 'Platform Test'
        ),
        /Domain sudah dipakai/
      );
      const domainCheck = await controlPlane.checkTenantDomain(
        created.tenant.id, 'fallback.example.test'
      );
      assert.equal(domainCheck.cocok, true);
      assert.equal(domainCheck.target, 'platform.example.test');
      assert.equal(domainCheck.domain, 'sekolah.example.sch.id');
      const domainLog = await postgres.query(
        'SELECT count(*)::int AS count FROM saas_domain_log WHERE tenant_id=$1',
        [created.tenant.id]
      );
      assert.equal(Number(domainLog.rows[0].count), 1);

      await postgres.query(
        `INSERT INTO saas_tagihan(tenant_id,periode,total,status)
         VALUES($1,'2027-01',100,'menunggu')`,
        [created.tenant.id]
      );
      await identity.sessionSave('tenant-permanent-delete', {
        scope: 'tenant', userId: 1, tenantId: created.tenant.id, ua: 'test-agent'
      });
      await controlPlane.deleteTenantPermanent(
        duplicateTenant.tenant.id, 'HAPUS', 'Platform Test'
      );
      await assert.rejects(
        () => controlPlane.deleteTenantPermanent(created.tenant.id, 'tidak'),
        /Ketik kata HAPUS/
      );
      const deleted = await controlPlane.deleteTenantPermanent(
        created.tenant.id, 'HAPUS', 'Platform Test'
      );
      assert.equal(deleted.schema, schema);
      assert.equal(await identity.tenantById(created.tenant.id), null);
      assert.equal(await identity.sessionGet('tenant-permanent-delete'), null);
      const schemaExists = await postgres.query(
        'SELECT schema_name FROM information_schema.schemata WHERE schema_name=$1', [schema]
      );
      assert.equal(schemaExists.rowCount, 0);
      const remainingInvoices = await postgres.query(
        'SELECT count(*)::int AS count FROM saas_tagihan WHERE tenant_id=$1',
        [created.tenant.id]
      );
      assert.equal(Number(remainingInvoices.rows[0].count), 0);
      const audits = await controlPlane.auditList({ q: 'dihapus permanen', limit: 10 });
      assert.ok(audits.rows.some(row => row.aksi === 'HAPUS PERMANEN'));
    } finally {
      await postgres.close();
    }
  });

  test('PostgreSQL WhatsApp gateway sends Fonnte requests and stores redacted outcomes', async () => {
    const engine = new PGlite();
    await engine.exec(schemaSql);
    const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
    const identity = identityModule.createPostgresIdentityStore(postgres, {
      now: () => '2026-12-31 10:00:00'
    });
    const requests = [];
    let responseText = '{"status":true}';
    const controlPlane = controlPlaneModule.createPostgresControlPlane(postgres, identity, {
      today: () => '2026-12-31',
      now: () => '2026-12-31 10:00:00',
      isOn: value => String(value) === '1',
      settingsDefaults: () => ({
        wa_aktif: '0', wa_api_url: '', wa_api_token: '',
        wa_payload: '{"target":"{phone}","message":"{pesan}"}'
      }),
      env: {},
      normalizePhone: value => String(value || '').replace(/\D/g, ''),
      fetch: async (url, init) => {
        requests.push({ url, init });
        return {
          ok: true, status: 200,
          async text() { return responseText; }
        };
      }
    });

    try {
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES
         ('wa_aktif','1'),('wa_api_url','https://api.fonnte.com/send'),
         ('wa_api_token','Bearer test-token')`
      );
      const sent = await controlPlane.waSend(
        '08123456789', 'OTP 123456',
        { tenantId: 12, jenis: 'otp-pendaftaran', logMessage: 'OTP pendaftaran tersamarkan', hideError: true }
      );
      assert.equal(sent.ok, true);
      assert.equal(requests[0].url, 'https://api.fonnte.com/send');
      assert.equal(requests[0].init.headers.Authorization, 'test-token');
      assert.equal(requests[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
      assert.deepEqual(Object.fromEntries(new URLSearchParams(requests[0].init.body)), {
        target: '08123456789', message: 'OTP 123456'
      });

      responseText = '{"status":false,"reason":"provider rejected"}';
      const failed = await controlPlane.waSend(
        '08123456789', 'OTP 654321',
        { tenantId: 12, jenis: 'otp-pendaftaran', logMessage: 'OTP pendaftaran tersamarkan', hideError: true }
      );
      assert.equal(failed.ok, false);
      assert.equal(failed.error, 'Gateway WhatsApp gagal mengirim pesan.');
      const logs = await controlPlane.waLogList({ limit: 10 });
      assert.deepEqual(logs.map(row => row.status), ['gagal', 'terkirim']);
      assert.ok(logs.every(row => row.pesan === 'OTP pendaftaran tersamarkan'));
      assert.ok(logs.every(row => !row.pesan.includes('123456')));
    } finally {
      await postgres.close();
    }
  });

  test('PostgreSQL gateway checkout, sandbox settlement, and signed Kasera webhook are idempotent', async () => {
    const engine = new PGlite();
    await engine.exec(schemaSql);
    const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
    const identity = identityModule.createPostgresIdentityStore(postgres, {
      now: () => '2026-12-31 10:00:00'
    });

    test('PostgreSQL billing check creates one renewal invoice and suspends expired tenants once', async () => {
      const engine = new PGlite();
      await engine.exec(schemaSql);
      const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
      const identity = identityModule.createPostgresIdentityStore(postgres, {
        now: () => '2026-12-31 10:00:00'
      });
      let rejectWa = false;
      const controlPlane = controlPlaneModule.createPostgresControlPlane(postgres, identity, {
        today: () => '2026-12-31',
        now: () => '2026-12-31 10:00:00',
        isOn: value => String(value) === '1',
        settingsDefaults: () => ({
          harga_bulanan: '100', wa_aktif: '0', wa_api_url: '', wa_api_token: ''
        }),
        env: {},
        normalizePhone: value => String(value || ''),
        fetch: async () => ({
          ok: true, status: 200,
          async text() {
            return rejectWa ? '{"status":false,"reason":"rejected"}' : '{"status":true}';
          }
        })
      });

      try {
        await postgres.query(
          `INSERT INTO saas_paket(kode,nama,harga_bulanan,harga_tahunan,fitur,aktif,urutan)
           VALUES('basic','Basic',100,1000,'[]',1,1)`
        );
        await postgres.query(
           `INSERT INTO tenants(id,kode,nama,slug,jenjang,paket,status,lifetime,aktif_sampai,telp,
           portal_aktif,db_file,created_at) VALUES
           (601,'6010','Segera Habis','segera-habis','SMK','basic','aktif',0,'2027-01-05','08123456789',1,'6010.sqlite','2026-01-01'),
           (602,'6020','Sudah Habis','sudah-habis','SMK','basic','trial',0,'2026-12-30','08123456780',1,'6020.sqlite','2026-01-01'),
           (603,'6030','Lifetime','lifetime','SMK','basic','aktif',1,'2026-12-01','',1,'6030.sqlite','2026-01-01')`
        );
        await identity.sessionSave('expired-tenant-session', {
          scope: 'tenant', userId: 1, tenantId: 602, ua: 'test-agent'
        });

        const first = await controlPlane.runBillingCheck({ oleh: 'Cron Test' });
        assert.equal(first.dibuat, 1);
        assert.equal(first.ditangguhkan, 1);
        assert.equal(first.notifikasi_wa_belum_dikirim, 2);
        assert.equal(await identity.sessionGet('expired-tenant-session'), null);
        const invoices = await postgres.query(
          `SELECT tenant_id,periode,status,notif_h7 FROM saas_tagihan WHERE tenant_id=601`
        );
        assert.equal(invoices.rows.length, 1);
        assert.equal(invoices.rows[0].periode, '2027-01-05');
        assert.equal(invoices.rows[0].status, 'menunggu');
        assert.equal(invoices.rows[0].notif_h7, '');

        await controlPlane.setSettings({
          wa_aktif: '1', wa_api_url: 'https://api.fonnte.com/send', wa_api_token: 'token'
        });
        rejectWa = true;
        const second = await controlPlane.runBillingCheck({ oleh: 'Cron Test' });
        assert.equal(second.dibuat, 0);
        assert.equal(second.ditangguhkan, 0);
        assert.equal(second.notif, 0);
        assert.equal(second.notifikasi_wa_belum_dikirim, 1);
        const failedInvoice = await postgres.query(
          'SELECT notif_h7 FROM saas_tagihan WHERE tenant_id=601'
        );
        assert.equal(failedInvoice.rows[0].notif_h7, '');

        rejectWa = false;
        const third = await controlPlane.runBillingCheck({ oleh: 'Cron Test' });
        assert.equal(third.notif, 1);
        assert.equal(third.notifikasi_wa_belum_dikirim, 0);
        const sentInvoice = await postgres.query(
          'SELECT notif_h7 FROM saas_tagihan WHERE tenant_id=601'
        );
        assert.equal(sentInvoice.rows[0].notif_h7, '2026-12-31 10:00:00');
        assert.equal((await controlPlane.runBillingCheck({ oleh: 'Cron Test' })).notif, 0);

        const statuses = await postgres.query(
          'SELECT id,status FROM tenants WHERE id IN (601,602,603) ORDER BY id'
        );
        assert.deepEqual(statuses.rows.map(row => row.status), ['aktif', 'ditangguhkan', 'aktif']);
        const settings = await controlPlane.settings();
        assert.equal(settings.cron_terakhir, '2026-12-31 10:00:00');
        assert.match(settings.cron_hasil, /notifikasi_wa_belum_dikirim/);
        const deliveryLog = await controlPlane.waLogList({ limit: 10 });
        assert.equal(deliveryLog.filter(row => row.status === 'terkirim').length, 1);
      } finally {
        await postgres.close();
      }
    });
    const gatewayPayment = {
      ...payment,
      async createCharge(cfg, request) {
        return {
          ok: true, provider: cfg.provider, order_id: request.order_id,
          qr_string: `QR:${request.order_id}`, raw: { id: `TX-${request.order_id}` }
        };
      }
    };
    const controlPlane = controlPlaneModule.createPostgresControlPlane(postgres, identity, {
      today: () => '2026-12-31',
      now: () => '2026-12-31 10:00:00',
      isOn: value => ['1', 'true', 'on', 'ya', 'yes'].includes(String(value || '').toLowerCase()),
      settingsDefaults: () => ({
        ...payment.DEF, harga_bulanan: '100', harga_tahunan: '1000',
        pay_gateway_aktif: '1', pay_manual_aktif: '1'
      }),
      payment: gatewayPayment
    });

    try {
      await postgres.query(
        `INSERT INTO saas_paket(kode,nama,harga_bulanan,harga_tahunan,fitur,aktif,urutan)
         VALUES('basic','Basic',100,1000,'[]',1,1)`
      );
      await postgres.query(
        `INSERT INTO tenants(id,kode,nama,slug,jenjang,paket,status,lifetime,aktif_sampai,
         portal_aktif,db_file,created_at) VALUES(501,'5010','Sekolah Gateway','sekolah-gateway',
         'SMK','basic','aktif',0,'2027-01-31',1,'5010.sqlite','2026-01-01')`
      );
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES
         ('pay_gateway_aktif','1'),('pay_gateway_provider','sandbox'),
         ('pay_gateway_mode','sandbox'),('pay_manual_aktif','1')`
      );

      const sandboxPayment = await controlPlane.createGatewayPayment(501, {
        paket: 'basic', bulan: 1
      }, { olehNama: 'Admin Sekolah', baseUrl: 'https://app.example.test' });
      assert.equal(sandboxPayment.channel, 'gateway');
      assert.equal(sandboxPayment.qr_string, `QR:${sandboxPayment.order_id}`);
      assert.equal(sandboxPayment.gateway_status, 'PENDING');
      const settled = await controlPlane.simulateGatewayPayment(501, sandboxPayment.order_id);
      assert.equal(settled.pembayaran.status, 'disetujui');
      const settledAgain = await controlPlane.simulateGatewayPayment(501, sandboxPayment.order_id);
      assert.equal(settledAgain.pembayaran.status, 'disetujui');

      await controlPlane.setSettings({
        pay_gateway_provider: 'kasera', pay_gateway_callback: 'test-kasera-secret'
      }, { oleh: 'Platform Test', aksi: 'UBAH QRIS', modul: 'qris' });
      const kaseraPayment = await controlPlane.createGatewayPayment(501, {
        paket: 'basic', bulan: 1
      }, { olehNama: 'Admin Sekolah', baseUrl: 'https://app.example.test' });
      const raw = JSON.stringify({
        id: 'event-501', event: 'payment.paid',
        data: {
          id: 'kasera-transaction-501', external_id: kaseraPayment.order_id,
          amount: Number(kaseraPayment.total), status: 'PAID'
        }
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = crypto.createHmac('sha256', 'test-kasera-secret')
        .update(`${timestamp}.`).update(raw).digest('hex');
      const headers = { 'kasera-signature-v1': `t=${timestamp},v1=${signature}` };

      const webhook = await controlPlane.kaseraHandleWebhook({
        raw, body: JSON.parse(raw), headers
      });
      assert.equal(webhook.code, 200);
      assert.equal(webhook.out.paid, true);
      const duplicate = await controlPlane.kaseraHandleWebhook({
        raw, body: JSON.parse(raw), headers
      });
      assert.equal(duplicate.code, 200);
      assert.equal(duplicate.out.duplicate, true);
      const saved = await postgres.query(
        `SELECT p.status,e.hasil FROM saas_pembayaran p
         JOIN kasera_event e ON e.order_id=p.order_id WHERE p.order_id=$1`,
        [kaseraPayment.order_id]
      );
      assert.equal(saved.rows[0].status, 'disetujui');
      assert.equal(saved.rows[0].hasil, 'ok');

      const invalid = await controlPlane.kaseraHandleWebhook({
        raw, body: JSON.parse(raw), headers: { 'kasera-signature-v1': `t=${timestamp},v1=${'0'.repeat(64)}` }
      });
      assert.equal(invalid.code, 401);
    } finally {
      await postgres.close();
    }
  });
  const controlPlane = controlPlaneModule.createPostgresControlPlane(postgres, identity, {
    today: () => '2026-12-31',
    now: () => '2026-12-31 10:00:00',
    isOn: value => ['1', 'true', 'on', 'ya', 'yes'].includes(String(value || '').toLowerCase())
  });

  try {
    await postgres.query(
      `INSERT INTO saas_paket(kode,nama,harga_bulanan,harga_tahunan,fitur,aktif,urutan)
       VALUES('basic','Basic',100,1000,'["kejadian"]',1,1)`
    );
    await postgres.query(
      `INSERT INTO saas_admins(id,nama,username,email,phone,pass_hash,aktif,created_at)
       VALUES(1,'Admin Platform','platform','admin@example.test','08123456789','old-hash',1,'2026-01-01'),
             (2,'Admin Kedua','admin-kedua','other@example.test','','other-hash',1,'2026-01-02')`
    );
    await postgres.query(
      `INSERT INTO tenants(id,kode,nama,slug,jenjang,paket,status,lifetime,aktif_sampai,
        portal_aktif,portal_slug,db_file,created_at,harga_bulanan,harga_tahunan)
       VALUES
        (401,'1525','SMK Contoh','smk-contoh','SMK','basic','aktif',0,'2027-01-31',1,'portal-contoh','1525.sqlite','2026-01-01',0,0),
        (402,'2290','SMA Uji','sma-uji','SMA','basic','trial',0,'2027-01-15',1,NULL,'2290.sqlite','2026-02-01',0,0)`
    );
    await postgres.createTenantSchema(401);
    await postgres.createTenantSchema(402);
    await postgres.withSchema('tenant_401', () => postgres.query(
      `INSERT INTO siswa(id,nama,nis,kelas_id,status)
       VALUES(1,'Siswa Satu','NIS-1',NULL,'aktif'),(2,'Siswa Dua','NIS-2',NULL,'aktif')`
    ));
    await postgres.withSchema('tenant_401', () => postgres.query(
      `INSERT INTO users(id,nama,jabatan,username,pass_hash,role,aktif,created_at)
       VALUES(1,'Admin Sekolah','Administrator','admin','old-hash','admin',1,'2026-01-01')`
    ));
    await postgres.withSchema('tenant_402', () => postgres.query(
      `INSERT INTO siswa(id,nama,nis,kelas_id,status) VALUES(1,'Siswa Tiga','NIS-3',NULL,'aktif')`
    ));
    await postgres.withSchema('tenant_402', () => postgres.query(
      `INSERT INTO permissions(role,feature,action,allowed) VALUES('guru','langganan','view',1)`
    ));
    await postgres.query(
      `INSERT INTO saas_settings(key,value) VALUES
       ('app_nama','EduPoin Import'),('maintenance_aktif','1'),('branding_version','v7')`
    );
    await postgres.query(
      `INSERT INTO saas_tagihan(tenant_id,periode,total,status) VALUES(401,'2026-12',2500,'menunggu')`
    );
    await postgres.query(
      `INSERT INTO saas_pembayaran(tenant_id,tagihan_id,paket,bulan,nominal,total,status,created_at)
       VALUES(401,1,'basic',1,2500,2500,'menunggu','2026-12-30'),
             (402,NULL,'basic',1,100,100,'menunggu','2026-12-31')`
    );
    await postgres.query(
      `INSERT INTO saas_tiket(tenant_id,judul,status,dibuat) VALUES(402,'Perlu ditinjau','baru','2026-12-30')`
    );
    await postgres.query(
      `INSERT INTO saas_pengumuman(judul,isi,aktif,mulai,selesai,created_at)
       VALUES('Info aktif','Isi',1,'2026-12-01','2027-01-01','2026-12-01')`
    );
    await postgres.query(
      `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
       VALUES('Admin','LOGIN','auth','Login uji','2026-12-31 09:00:00')`
    );

    const listed = await controlPlane.tenantList({ q: 'contoh', status: 'aktif' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].kode, '1525');
    assert.equal(listed[0].paket_nama, 'Basic');
    assert.deepEqual(listed[0].fitur, ['kejadian']);
    assert.equal(listed[0].portal_path, '/portal-contoh/portal-siswa');

    const stats = await controlPlane.tenantStats();
    assert.equal(stats.total, 2);
    assert.equal(stats.aktif, 1);
    assert.equal(stats.trial, 1);
    assert.equal(stats.menunggu_verifikasi, 2);
    assert.equal(stats.tiket_baru, 1);
    assert.equal(stats.tagihan_terbuka, 1);
    assert.equal(stats.nilai_tagihan, 2500);

    const dashboard = await controlPlane.dashboard();
    assert.equal(dashboard.stats.siswa, 3);
    assert.equal(dashboard.terbaru[0].kode, '2290');
    assert.equal(dashboard.pembayaran.length, 2);
    assert.equal(dashboard.pembayaran[0].sekolah, 'SMA Uji');
    assert.equal(dashboard.tiket.length, 1);
    assert.equal(dashboard.tiket[0].sekolah, 'SMA Uji');
    assert.equal(dashboard.audit.length, 1);
    assert.equal(dashboard.pengumuman[0].judul, 'Info aktif');
    assert.deepEqual(dashboard.paket.map(item => item.kode), ['basic']);

    const brand = await controlPlane.branding();
    assert.equal(brand.app_nama, 'EduPoin Import');
    assert.equal(brand.maintenance, true);
    assert.equal(brand.version, 'v7');
    assert.equal((await controlPlane.settings()).app_nama, 'EduPoin Import');
    await controlPlane.setSettings({ app_nama: 'Brand PG Baru', pendaftaran_aktif: '0' }, {
      oleh: 'Platform Test', aksi: 'UBAH BRANDING', modul: 'branding'
    });
    assert.equal((await controlPlane.branding()).app_nama, 'Brand PG Baru');
    assert.equal((await controlPlane.settings()).pendaftaran_aktif, '0');
    assert.deepEqual(await controlPlane.adminProfile(1), {
      user: {
        id: 1, nama: 'Admin Platform', username: 'platform', email: 'admin@example.test',
        phone: '08123456789', terakhir_masuk: ''
      },
      admins: 2
    });
    const passwordHelpers = {
      verifyPassword: (password, hash) => hash === `test-hash:${password}`,
      hashPassword: password => `test-hash:${password}`,
      normalizePhone: value => String(value).replace(/\D/g, '')
    };
    await assert.rejects(() => controlPlane.updateAdminSelf(1, {
      nama: 'Admin Platform', username: 'admin-kedua', email: 'admin@example.test'
    }, passwordHelpers), /Username sudah dipakai/);
    await assert.rejects(() => controlPlane.updateAdminSelf(1, {
      nama: 'Admin Platform', username: 'platform', email: 'new@example.test',
      password_lama: 'wrong', password_baru: 'new-password'
    }, passwordHelpers), /Kata sandi lama tidak sesuai/);
    const profileUpdate = await controlPlane.updateAdminSelf(1, {
      nama: 'Platform Baru', username: 'platform-baru', email: 'new@example.test',
      phone: '0812 3456', password_lama: 'current', password_baru: 'new-password'
    }, {
      ...passwordHelpers,
      verifyPassword: (password, hash) => hash === 'old-hash' && password === 'current'
    });
    assert.equal(profileUpdate.password_diubah, true);
    assert.equal(profileUpdate.phone, '08123456');
    assert.equal((await identity.adminById(1)).pass_hash, 'test-hash:new-password');

    const detail = await controlPlane.tenantDetail(401, [{ key: 'kejadian', label: 'Kejadian', grup: 'Data' }]);
    assert.equal(detail.tenant.kode, '1525');
    assert.equal(detail.admins[0].username, 'admin');
    assert.equal(detail.jumlah.siswa, 2);
    assert.equal(detail.harga_bulanan, 100);
    assert.equal(detail.tagihan[0].total, 2500);
    assert.equal(detail.fitur_all[0].key, 'kejadian');

    const pendingPayments = await controlPlane.pembayaranList({ status: 'menunggu' });
    assert.equal(pendingPayments.length, 2);
    const approvedPayment = await controlPlane.verifikasiPembayaran(
      pendingPayments.find(row => Number(row.tenant_id) === 401).id, 'setuju', 'Platform Test', ''
    );
    assert.equal(approvedPayment.status, 'disetujui');
    await assert.rejects(
      () => controlPlane.verifikasiPembayaran(approvedPayment.id, 'setuju', 'Platform Test', ''),
      /sudah diproses/
    );
    const paidInvoice = await postgres.query('SELECT status,pembayaran_id FROM saas_tagihan WHERE id=1');
    assert.equal(paidInvoice.rows[0].status, 'lunas');
    assert.equal(Number(paidInvoice.rows[0].pembayaran_id), Number(approvedPayment.id));
    const renewedTenant = await identity.tenantById(401);
    assert.equal(renewedTenant.status, 'aktif');
    assert.equal(renewedTenant.aktif_sampai, '2027-03-03');
    const rejectedPayment = await controlPlane.verifikasiPembayaran(
      pendingPayments.find(row => Number(row.tenant_id) === 402).id, 'tolak', 'Platform Test', 'Bukti tidak valid'
    );
    assert.equal(rejectedPayment.status, 'ditolak');
    assert.equal(rejectedPayment.catatan, 'Bukti tidak valid');
    const generatedInvoice = await controlPlane.ensureTagihan(402, {
      periode: '2027-02-15', bulan: 1, jatuh_tempo: '2027-02-10'
    });
    const duplicateInvoice = await controlPlane.ensureTagihan(402, {
      periode: '2027-02-15', bulan: 12, jatuh_tempo: '2027-02-10'
    });
    assert.equal(Number(generatedInvoice.nominal), 100);
    assert.equal(Number(duplicateInvoice.id), Number(generatedInvoice.id));
    assert.equal(await controlPlane.tenantCan(402, ['guru'], 'langganan', 'view'), true);
    assert.equal(await controlPlane.tenantCan(402, ['guru'], 'langganan', 'write'), false);
    const overview = await controlPlane.subscriptionOverview(402, 'https://example.test/app');
    assert.equal(overview.tenant.kode, '2290');
    assert.equal(overview.pay.callback_url, 'https://example.test/app/api/pay/callback');
    assert.ok(overview.tagihan_list.some(row => row.periode === '2027-02-15'));
    const manualPayment = await controlPlane.submitManualPayment(402, {
      paket: 'basic', bulan: 1, metode: 'qris', bukti_url: '/uploads/bukti.png', catatan: 'Transfer'
    }, 'Admin Sekolah');
    assert.equal(manualPayment.status, 'menunggu');
    assert.equal(manualPayment.channel, 'manual');
    assert.equal(Number(manualPayment.total), 100);
    await assert.rejects(
      () => controlPlane.submitManualPayment(402, { metode: 'gateway' }, 'Admin Sekolah'),
      /gateway tenant belum dialihkan/
    );

    const changed = await controlPlane.updateTenant(401, {
      nama: 'SMK Contoh Diperbarui',
      alamat: 'Alamat baru',
      portal_slug: 'smk-baru',
      fitur_override: ['kejadian', 'rekap_absensi_siswa'],
      harga_bulanan: '175000'
    }, 'Platform Test');
    assert.equal(changed.nama, 'SMK Contoh Diperbarui');
    assert.equal(changed.portal_path, '/smk-baru/portal-siswa');
    assert.deepEqual(changed.fitur, ['kejadian', 'rekap_absensi_siswa']);
    assert.equal(changed.harga_bulanan_efektif, 175000);
    const tenantSettings = await postgres.withSchema('tenant_401', async () => {
      const result = await postgres.query("SELECT key,value FROM settings WHERE key IN ('sekolah_nama','sekolah_alamat')");
      return Object.fromEntries(result.rows.map(row => [row.key, row.value]));
    });
    assert.deepEqual(tenantSettings, { sekolah_nama: 'SMK Contoh Diperbarui', sekolah_alamat: 'Alamat baru' });

    const portalSlug = await controlPlane.setPortalSlug(401, 'smk-portal-baru', 'Admin Sekolah');
    assert.equal(portalSlug.path, '/smk-portal-baru/portal-siswa');
    assert.equal(portalSlug.oldPath, '/smk-baru/portal-siswa');
    await assert.rejects(
      () => controlPlane.setPortalSlug(401, 'sma-uji', 'Admin Sekolah'),
      /sudah dipakai sekolah lain/
    );

    await identity.sessionSave('tenant-session-to-clear', {
      scope: 'tenant', userId: 1, tenantId: 401, ua: 'test-agent'
    });
    const suspended = await controlPlane.setTenantStatus(401, 'ditangguhkan', 'Platform Test');
    assert.equal(suspended.status, 'ditangguhkan');
    assert.equal(await identity.sessionGet('tenant-session-to-clear'), null);

    const reset = await controlPlane.setTenantPassword(401, 'new-secret', 'Platform Test',
      password => `test-hash:${password}`);
    assert.equal(reset.username, 'admin');
    assert.equal(reset.password, 'new-secret');
    const savedHash = await postgres.withSchema('tenant_401', async () => {
      const result = await postgres.query('SELECT pass_hash,aktif FROM users WHERE id=1');
      return result.rows[0];
    });
    assert.equal(savedHash.pass_hash, 'test-hash:new-secret');
    assert.equal(Number(savedHash.aktif), 1);

    const ticketRows = await controlPlane.tiketList({ status: 'baru' });
    assert.equal(ticketRows.length, 1);
    assert.equal(ticketRows[0].sekolah, 'SMA Uji');
    const ticket = await controlPlane.tiketDetail(ticketRows[0].id);
    assert.equal(ticket.pesan.length, 0);
    const replied = await controlPlane.tiketBalas(ticket.id, {
      dari: 'super', oleh: 'Platform Test', pesan: 'Tindak lanjut', status: 'diproses'
    });
    assert.equal(replied.status, 'diproses');
    assert.equal(replied.pesan[0].pesan, 'Tindak lanjut');

    const tenantTicket = await controlPlane.tiketBuat({
      tenant_id: 401, judul: 'Permintaan bantuan', kategori: 'teknis',
      prioritas: 'tinggi', pesan: 'Mohon bantu cek akses.', oleh: 'Admin SMK'
    });
    assert.equal(tenantTicket.tenant_id, 401);
    assert.equal(tenantTicket.status, 'baru');
    assert.equal(tenantTicket.pesan[0].dari, 'tenant');
    await assert.rejects(
      () => controlPlane.tiketBalas(tenantTicket.id, {
        dari: 'tenant', tenant_id: 402, oleh: 'Admin SMA', pesan: 'Balasan lintas sekolah'
      }),
      /Tiket tidak ditemukan/
    );
    const tenantReply = await controlPlane.tiketBalas(tenantTicket.id, {
      dari: 'tenant', tenant_id: 401, oleh: 'Admin SMK', pesan: 'Data tambahan'
    });
    assert.equal(tenantReply.pesan.length, 2);
    assert.equal(tenantReply.pesan[1].dari, 'tenant');

    const newAnnouncement = await controlPlane.pengumumanSave({
      judul: 'Pengumuman Baru', isi: 'Isi', tipe: 'info', aktif: 1
    });
    assert.equal(newAnnouncement.created, true);
    assert.equal((await controlPlane.pengumumanList({})).length, 2);
    assert.equal(await controlPlane.pengumumanDelete(newAnnouncement.id), 1);

    const guide = await controlPlane.panduanSave({
      untuk: 'super', judul: 'Panduan Platform', tipe: 'tautan',
      url: 'https://example.test/panduan', aktif: 1
    });
    assert.equal((await controlPlane.panduanList('super'))[0].id, guide.id);
    assert.equal(await controlPlane.panduanDelete(guide.id), 1);
    const schoolGuide = await controlPlane.panduanSave({
      untuk: 'sekolah', judul: 'Panduan Sekolah', tipe: 'youtube',
      url: 'https://youtu.be/abcdef12345', aktif: 1
    });
    assert.equal((await controlPlane.panduanList('sekolah'))[0].id, schoolGuide.id);

    await controlPlane.setSettings({
      maintenance_aktif: '0', maintenance_pesan: 'Pemeliharaan selesai',
      tos_judul: 'Syarat Uji', rek_nama: 'Kontak Uji'
    }, {
      oleh: 'Platform Test', aksi: 'UBAH MAINTENANCE', modul: 'maintenance', detail: 'Tes'
    });
    assert.equal((await controlPlane.settings()).maintenance_pesan, 'Pemeliharaan selesai');
    const legal = await controlPlane.legal();
    assert.equal(legal.tos_judul, 'Syarat Uji');
    assert.equal(legal.kontak, 'Kontak Uji');
    const audit = await controlPlane.auditList({ q: 'Platform Test', limit: 20 });
    assert.ok(audit.rows.some(row => row.aksi === 'BALAS TIKET'));
    assert.ok(audit.modul.includes('maintenance'));

    const savedPlan = await controlPlane.savePaket({
      kode: 'test-plan', nama: 'Paket Uji', harga_bulanan: 2000,
      harga_tahunan: 20000, trial_hari: 14, fitur: ['kejadian'], aktif: 1
    }, 'Platform Test');
    assert.equal(savedPlan.created, true);
    assert.deepEqual(savedPlan.fitur, ['kejadian']);
    assert.equal((await controlPlane.togglePaket('test-plan', 'Platform Test')).aktif, 0);
    assert.equal((await controlPlane.togglePaket('test-plan', 'Platform Test')).aktif, 1);
    await controlPlane.updateTenant(402, { paket: 'test-plan' });
    await assert.rejects(() => controlPlane.deletePaket('test-plan'), /masih dipakai 1 sekolah/);
    await controlPlane.updateTenant(402, { paket: 'basic' });
    assert.equal(await controlPlane.deletePaket('test-plan', 'Platform Test'), true);

    await controlPlane.setSettings({
      tos_judul: 'Syarat Uji', tos_isi: 'Isi syarat',
      sla_judul: 'SLA Uji', sla_isi: 'Isi SLA', legal_updated: '2026-12-31'
    }, { oleh: 'Platform Test', aksi: 'UBAH LEGAL', modul: 'legal', detail: 'Legal uji' });
    assert.deepEqual(await controlPlane.legal(), {
      tos_judul: 'Syarat Uji', tos_isi: 'Isi syarat',
      sla_judul: 'SLA Uji', sla_isi: 'Isi SLA',
      diperbarui: '2026-12-31', kontak: 'Kontak Uji'
    });
  } finally {
    await postgres.close();
  }
});
