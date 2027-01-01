'use strict';
const crypto = require('crypto');
const dns = require('node:dns').promises;

function createPostgresControlPlane(postgres, identity, options = {}) {
  if (!postgres || typeof postgres.query !== 'function' || typeof postgres.withSchema !== 'function'
    || !identity || typeof identity.tenants !== 'function' || typeof identity.settings !== 'function') {
    throw new TypeError('Adapter PostgreSQL control plane tidak lengkap.');
  }
  if (typeof options.today !== 'function' || typeof options.isOn !== 'function') {
    throw new TypeError('Fungsi tanggal dan sakelar control plane wajib disediakan.');
  }

  const clean = value => String(value === null || value === undefined ? '' : value).trim();
  const parseList = value => {
    if (Array.isArray(value)) return value.map(String);
    try {
      const parsed = JSON.parse(String(value || '[]'));
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (error) {
      return [];
    }
  };
  const number = value => Number(value) || 0;
  const addDays = (iso, days) => {
    const date = new Date(`${String(iso || options.today())}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + Number(days || 0));
    return date.toISOString().slice(0, 10);
  };
  const addMonths = (iso, months) => {
    const date = new Date(`${String(iso || options.today())}T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + Number(months || 0));
    return date.toISOString().slice(0, 10);
  };

  function decorateTenant(tenant, packages, settings = {}) {
    const byCode = new Map(packages.map(item => [item.kode, item]));
    const plan = byCode.get(tenant.paket);
    const lifetime = number(tenant.lifetime) === 1;
    const override = parseList(tenant.fitur_override);
    const planFeatures = plan ? plan.fitur : [];
    const features = override.length
      ? (override.includes('*') ? null : override)
      : (lifetime || planFeatures.includes('*') ? null : planFeatures);
    const slug = clean(tenant.portal_slug || tenant.slug)
      || clean(tenant.nama).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    const expired = !lifetime && !!tenant.aktif_sampai && tenant.aktif_sampai < options.today();
    const statusLabel = lifetime ? 'Lifetime'
      : tenant.status === 'ditangguhkan' ? 'Ditangguhkan'
        : tenant.status === 'trial' ? 'Uji Coba'
          : expired ? 'Kedaluwarsa' : 'Aktif';
    const monthly = number(tenant.harga_bulanan);
    const yearly = number(tenant.harga_tahunan);
    const packageMonthly = number(plan && plan.harga_bulanan) || number(settings.harga_bulanan);
    const packageYearly = number(plan && plan.harga_tahunan) || number(settings.harga_tahunan);
    return {
      ...tenant,
      paket_nama: plan ? plan.nama : tenant.paket || '-',
      lifetime,
      expired,
      status_label: statusLabel,
      fitur: features,
      portal_slug: slug,
      portal_path: number(tenant.portal_aktif) === 1 && slug ? `/${slug}/portal-siswa` : '',
      harga_bulanan_efektif: monthly || packageMonthly,
      harga_tahunan_efektif: yearly || (monthly ? monthly * 12 : packageYearly)
    };
  }

  async function paketList({ aktifOnly } = {}) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_paket ORDER BY urutan,id'
    ));
    return result.rows
      .map(row => ({ ...row, fitur: parseList(row.fitur) }))
      .filter(row => !aktifOnly || number(row.aktif) === 1);
  }

  async function savePaket(data = {}, oleh = 'Super Admin') {
    const kode = clean(data.kode).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const nama = clean(data.nama);
    if (!kode || !nama) throw new Error('Kode & nama paket wajib diisi.');
    const fitur = Array.isArray(data.fitur) ? data.fitur.map(String) : parseList(data.fitur);
    const row = {
      kode, nama,
      harga_bulanan: Math.max(0, Number(data.harga_bulanan) || 0),
      harga_tahunan: Math.max(0, Number(data.harga_tahunan) || 0),
      deskripsi: clean(data.deskripsi),
      trial_hari: Math.max(0, Math.min(365, Number(data.trial_hari) || 0)),
      fitur: JSON.stringify(fitur),
      aktif: data.aktif === false || data.aktif === 0 || data.aktif === '0' ? 0 : 1,
      urutan: Math.max(1, Number(data.urutan) || 1)
    };
    const existing = await postgres.withSchema('public', () => postgres.query(
      'SELECT id FROM saas_paket WHERE kode=$1', [kode]
    ));
    const created = !existing.rows[0];
    const result = await postgres.withSchema('public', () => postgres.query(
      `INSERT INTO saas_paket(kode,nama,harga_bulanan,harga_tahunan,deskripsi,trial_hari,fitur,aktif,urutan,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT(kode) DO UPDATE SET nama=EXCLUDED.nama,harga_bulanan=EXCLUDED.harga_bulanan,
         harga_tahunan=EXCLUDED.harga_tahunan,deskripsi=EXCLUDED.deskripsi,trial_hari=EXCLUDED.trial_hari,
         fitur=EXCLUDED.fitur,aktif=EXCLUDED.aktif,urutan=EXCLUDED.urutan
       RETURNING id`,
      [row.kode, row.nama, row.harga_bulanan, row.harga_tahunan, row.deskripsi,
        row.trial_hari, row.fitur, row.aktif, row.urutan, options.now()]
    ));
    await recordAudit(oleh, created ? 'TAMBAH PAKET' : 'UBAH PAKET', 'paket', `${nama} (${kode})`);
    return { ...row, fitur, id: Number(result.rows[0].id), created };
  }

  async function deletePaket(kode, oleh = 'Super Admin') {
    const usage = await postgres.withSchema('public', () => postgres.query(
      'SELECT COUNT(*) AS count FROM tenants WHERE paket=$1', [clean(kode)]
    ));
    const count = number(usage.rows[0] && usage.rows[0].count);
    if (count) throw new Error(`Paket "${clean(kode)}" masih dipakai ${count} sekolah — nonaktifkan saja.`);
    const deleted = await postgres.withSchema('public', () => postgres.query(
      'DELETE FROM saas_paket WHERE kode=$1 RETURNING id', [clean(kode)]
    ));
    if (!deleted.rowCount) throw new Error('Paket tidak ditemukan.');
    await recordAudit(oleh, 'HAPUS PAKET', 'paket', clean(kode));
    return true;
  }

  async function togglePaket(kode, oleh = 'Super Admin') {
    const result = await postgres.withSchema('public', () => postgres.query(
      `UPDATE saas_paket SET aktif=CASE WHEN aktif=1 THEN 0 ELSE 1 END
       WHERE kode=$1 RETURNING *`,
      [clean(kode)]
    ));
    const plan = result.rows[0];
    if (!plan) return null;
    await recordAudit(oleh, 'UBAH STATUS PAKET', 'paket',
      `${plan.nama} (${plan.kode}) ${number(plan.aktif) ? 'diaktifkan' : 'dinonaktifkan'}`);
    return { ...plan, fitur: parseList(plan.fitur) };
  }

  async function tenantList(filters = {}) {
    const [rows, packages, settings] = await Promise.all([
      identity.tenants(filters),
      paketList(),
      identity.settings()
    ]);
    return rows.map(tenant => decorateTenant(tenant, packages, settings));
  }

  async function tenantPublicInfo(id) {
    const tenant = await identity.tenantById(id);
    if (!tenant) return null;
    const [packages, settings] = await Promise.all([paketList(), identity.settings()]);
    return decorateTenant(tenant, packages, settings);
  }

  async function tenantDetail(id, featureList = []) {
    const tenant = await identity.tenantById(id);
    if (!tenant) return null;
    const [packages, settings] = await Promise.all([paketList(), identity.settings()]);
    const tenantData = await postgres.withSchema(postgres.schemaForTenantId(tenant.id), async () => {
        const [admins, students, classes, incidents, users, size] = await Promise.all([
          postgres.query("SELECT id,nama,username,jabatan,aktif,created_at FROM users WHERE role='admin' ORDER BY id"),
          postgres.query('SELECT COUNT(*) AS count FROM siswa'),
          postgres.query('SELECT COUNT(*) AS count FROM kelas'),
          postgres.query('SELECT COUNT(*) AS count FROM kejadian'),
          postgres.query('SELECT COUNT(*) AS count FROM users'),
          postgres.query(
            `SELECT COALESCE(SUM(pg_total_relation_size(format('%I.%I',schemaname,tablename))),0) AS bytes
             FROM pg_catalog.pg_tables WHERE schemaname=$1`,
            [postgres.schemaForTenantId(tenant.id)]
          )
        ]);
        return {
          admins: admins.rows,
          jumlah: {
            siswa: number(students.rows[0] && students.rows[0].count),
            kelas: number(classes.rows[0] && classes.rows[0].count),
            kejadian: number(incidents.rows[0] && incidents.rows[0].count),
            pengguna: number(users.rows[0] && users.rows[0].count),
            db_size: number(size.rows[0] && size.rows[0].bytes)
          }
        };
      });
    const billing = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_tagihan WHERE tenant_id=$1 ORDER BY id DESC LIMIT 500', [tenant.id]
    ));
    const payments = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_pembayaran WHERE tenant_id=$1 ORDER BY id DESC LIMIT 10', [tenant.id]
    ));
    const tickets = await postgres.withSchema('public', () => postgres.query(
        `SELECT k.*,t.nama AS sekolah,t.kode,
          (SELECT COUNT(*) FROM saas_tiket_pesan m WHERE m.tiket_id=k.id) AS jumlah_pesan,
          (SELECT MAX(created_at) FROM saas_tiket_pesan m WHERE m.tiket_id=k.id) AS terakhir_pesan
         FROM saas_tiket k LEFT JOIN tenants t ON t.id=k.tenant_id
         WHERE k.tenant_id=$1 ORDER BY k.id DESC LIMIT 5`,
        [tenant.id]
      ));
    const domainLog = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_domain_log WHERE tenant_id=$1 ORDER BY id DESC LIMIT 10', [tenant.id]
    ));
    const wa = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_wa_log WHERE tenant_id=$1 ORDER BY id DESC LIMIT 8', [tenant.id]
    ));
    const plan = packages.find(row => row.kode === tenant.paket) || null;
    const monthly = number(tenant.harga_bulanan);
    const yearly = number(tenant.harga_tahunan);
    const planMonthly = number(plan && plan.harga_bulanan) || number(settings.harga_bulanan);
    const planYearly = number(plan && plan.harga_tahunan) || number(settings.harga_tahunan);
    const effectiveMonthly = monthly || planMonthly;
    const effectiveYearly = yearly || (monthly ? monthly * 12 : planYearly);
    return {
      tenant: { ...decorateTenant(tenant, packages, settings), db_size: tenantData.jumlah.db_size },
      admins: tenantData.admins,
      jumlah: tenantData.jumlah,
      paket: packages,
      paket_aktif: plan,
      harga_bulanan: effectiveMonthly,
      harga_tahunan: effectiveYearly,
      harga_paket_bulanan: planMonthly,
      harga_paket_tahunan: planYearly,
      tagihan: billing.rows,
      pembayaran: payments.rows,
      tiket: tickets.rows,
      fitur_all: featureList,
      domain_log: domainLog.rows,
      platform: await branding(),
      wa: wa.rows
    };
  }

  async function tenantNameExists(name) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'SELECT 1 FROM tenants WHERE lower(btrim(nama))=lower(btrim($1)) LIMIT 1',
      [clean(name)]
    ));
    return result.rowCount > 0;
  }

  async function tenantSignupDetails(id, username) {
    const tenant = await identity.tenantById(id);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    const schema = postgres.schemaForTenantId(tenant.id);
    const [admin, classes, categories, students, settings] = await Promise.all([
      identity.tenantUserByUsername(tenant.id, username),
      postgres.withSchema(schema, () => postgres.query('SELECT nama FROM kelas ORDER BY urut,id')),
      postgres.withSchema(schema, () => postgres.query('SELECT COUNT(*) AS count FROM kategori')),
      postgres.withSchema(schema, () => postgres.query('SELECT COUNT(*) AS count FROM siswa')),
      postgres.withSchema(schema, () => postgres.query(
        "SELECT key,value FROM settings WHERE key IN ('ta_aktif','nav_ui')"
      ))
    ]);
    if (!admin) throw new Error('Akun admin sekolah tidak ditemukan setelah provisioning.');
    const settingsMap = Object.fromEntries(settings.rows.map(row => [row.key, row.value]));
    let yearName = '';
    if (settingsMap.ta_aktif) {
      const year = await postgres.withSchema(schema, () => postgres.query(
        'SELECT nama FROM tahun_ajaran WHERE id::text=$1', [String(settingsMap.ta_aktif)]
      ));
      yearName = year.rows[0] && year.rows[0].nama || '';
    }
    const { pass_hash, ...safeAdmin } = admin;
    return {
      tenant,
      admin: safeAdmin,
      kelas: classes.rows.map(row => row.nama),
      jumlah_kategori: number(categories.rows[0] && categories.rows[0].count),
      jumlah_siswa: number(students.rows[0] && students.rows[0].count),
      tahun_ajaran: yearName
    };
  }

  async function updateTenant(id, patch = {}, oleh = 'Super Admin') {
    const current = await identity.tenantById(id);
    if (!current) throw new Error('Sekolah tidak ditemukan.');
    const [packages, settings] = await Promise.all([paketList(), identity.settings()]);
    const jenjang = ['SD', 'MI', 'SMP', 'MTs', 'SMA', 'MA', 'SMK', 'MAK'];
    const next = {
      nama: patch.nama !== undefined ? clean(patch.nama) : current.nama,
      jenjang: patch.jenjang !== undefined && jenjang.includes(clean(patch.jenjang).toUpperCase())
        ? clean(patch.jenjang).toUpperCase() : current.jenjang,
      alamat: patch.alamat !== undefined ? clean(patch.alamat) : current.alamat,
      kepala: patch.kepala !== undefined ? clean(patch.kepala) : current.kepala,
      kontak_nama: patch.kontak_nama !== undefined ? clean(patch.kontak_nama) : current.kontak_nama,
      telp: patch.telp !== undefined ? clean(patch.telp) : current.telp,
      email_admin: patch.email_admin !== undefined ? clean(patch.email_admin) : current.email_admin,
      paket: patch.paket !== undefined && packages.some(item => item.kode === clean(patch.paket))
        ? clean(patch.paket) : current.paket,
      status: patch.status !== undefined && ['aktif', 'trial', 'ditangguhkan', 'nonaktif'].includes(patch.status)
        ? patch.status : current.status,
      lifetime: patch.lifetime !== undefined ? (options.isOn(patch.lifetime) ? 1 : 0) : number(current.lifetime),
      aktif_sampai: patch.aktif_sampai !== undefined ? clean(patch.aktif_sampai) : current.aktif_sampai,
      portal_aktif: patch.portal_aktif !== undefined ? (options.isOn(patch.portal_aktif) ? 1 : 0) : number(current.portal_aktif),
      portal_slug: clean(current.portal_slug) || clean(current.slug),
      catatan: patch.catatan !== undefined ? clean(patch.catatan) : current.catatan,
      harga_bulanan: patch.harga_bulanan !== undefined
        ? Math.max(0, Math.round(Number(String(patch.harga_bulanan).replace(/[^\d]/g, '')) || 0))
        : number(current.harga_bulanan),
      harga_tahunan: patch.harga_tahunan !== undefined
        ? Math.max(0, Math.round(Number(String(patch.harga_tahunan).replace(/[^\d]/g, '')) || 0))
        : number(current.harga_tahunan),
      harga_catatan: patch.harga_catatan !== undefined ? clean(patch.harga_catatan) : (current.harga_catatan || ''),
      fitur_override: patch.fitur_override !== undefined
        ? (Array.isArray(patch.fitur_override) ? JSON.stringify(patch.fitur_override) : clean(patch.fitur_override))
        : current.fitur_override
    };
    if (next.nama.length < 3) throw new Error('Nama sekolah minimal 3 karakter.');
    if (patch.portal_slug !== undefined && clean(patch.portal_slug)) {
      const slug = clean(patch.portal_slug).toLowerCase();
      if (slug !== next.portal_slug) {
        if (slug.length < 3 || slug.length > 40 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])$/.test(slug) || /--/.test(slug)) {
          throw new Error('Slug portal hanya boleh huruf kecil, angka, dan tanda hubung; panjang 3–40 karakter.');
        }
        if (typeof options.slugIsReserved === 'function' && options.slugIsReserved(slug)) {
          throw new Error(`"${slug}" dipakai jalur aplikasi — pilih slug lain.`);
        }
        const duplicate = await identity.tenantByPortalSlug(slug);
        if (duplicate && Number(duplicate.id) !== Number(current.id)) {
          throw new Error(`Slug "${slug}" sudah dipakai sekolah lain (${duplicate.nama}).`);
        }
        next.portal_slug = slug;
      }
    }
    if (next.lifetime === 1) {
      next.aktif_sampai = '';
      if (next.status === 'trial') next.status = 'aktif';
    }
    const timestamp = options.now();
    const schema = postgres.schemaForTenantId(current.id);
    await postgres.transaction(async () => {
      await postgres.query(
        `UPDATE tenants SET nama=$1,jenjang=$2,alamat=$3,kepala=$4,kontak_nama=$5,telp=$6,email_admin=$7,
         paket=$8,status=$9,lifetime=$10,aktif_sampai=$11,portal_aktif=$12,portal_slug=$13,catatan=$14,
         fitur_override=$15,harga_bulanan=$16,harga_tahunan=$17,harga_catatan=$18,updated_at=$19 WHERE id=$20`,
        [
          next.nama, next.jenjang, next.alamat, next.kepala, next.kontak_nama, next.telp,
          next.email_admin, next.paket, next.status, next.lifetime, next.aktif_sampai,
          next.portal_aktif, next.portal_slug, next.catatan, next.fitur_override,
          next.harga_bulanan, next.harga_tahunan, next.harga_catatan, timestamp, current.id
        ]
      );
      await postgres.query(
        `INSERT INTO "${schema}".settings(key,value) VALUES('sekolah_nama',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [next.nama]
      );
      await postgres.query(
        `INSERT INTO "${schema}".settings(key,value) VALUES('sekolah_bentuk',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [next.jenjang]
      );
      await postgres.query(
        `INSERT INTO "${schema}".settings(key,value) VALUES('sekolah_alamat',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [next.alamat]
      );
      await postgres.query(
        `INSERT INTO "${schema}".settings(key,value) VALUES('portal_aktif',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [next.portal_aktif ? '1' : '0']
      );
      await postgres.query(
        'INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at) VALUES($1,$2,$3,$4,$5)',
        [clean(oleh) || 'Super Admin', 'UBAH', 'sekolah', `Memperbarui sekolah ${next.nama} (${current.kode})`, timestamp]
      );
    });
    if (next.status === 'ditangguhkan') await identity.sessionDeleteTenant(current.id);
    return decorateTenant(await identity.tenantById(current.id), packages, settings);
  }

  async function setPortalSlug(id, rawSlug, oleh = 'Sistem') {
    const tenant = await identity.tenantById(id);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    const slug = clean(rawSlug).toLowerCase();
    if (!slug) throw new Error('Slug portal wajib diisi.');
    if (slug.length < 3) throw new Error('Slug portal minimal 3 karakter.');
    if (slug.length > 40) throw new Error('Slug portal maksimal 40 karakter.');
    if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(slug)) {
      throw new Error('Slug portal hanya boleh huruf kecil, angka, dan tanda hubung (tanpa spasi).');
    }
    if (/--/.test(slug)) throw new Error('Slug portal tidak boleh memuat dua tanda hubung berturut-turut.');
    if (typeof options.slugIsReserved === 'function' && options.slugIsReserved(slug)) {
      throw new Error(`"${slug}" dipakai jalur aplikasi — pilih slug lain.`);
    }
    const duplicate = await identity.tenantByPortalSlug(slug);
    if (duplicate && Number(duplicate.id) !== Number(tenant.id)) {
      throw new Error(`Slug "${slug}" sudah dipakai sekolah lain (${duplicate.nama}).`);
    }
    const oldSlug = clean(tenant.portal_slug) || clean(tenant.slug);
    const timestamp = options.now();
    await postgres.transaction(async () => {
      await postgres.query(
        'UPDATE tenants SET portal_slug=$1,updated_at=$2 WHERE id=$3',
        [slug, timestamp, tenant.id]
      );
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,$2,$3,$4,$5)`,
        [clean(oleh) || 'Sistem', 'UBAH SLUG PORTAL', 'sekolah',
          `${tenant.nama} (${tenant.kode}) → /${slug}/${options.portalSuffix || 'portal-siswa'}`, timestamp]
      );
    });
    const suffix = clean(options.portalSuffix) || 'portal-siswa';
    return {
      slug, path: `/${slug}/${suffix}`,
      oldPath: oldSlug ? `/${oldSlug}/${suffix}` : ''
    };
  }

  async function createTenant(data = {}, oleh = 'Super Admin') {
    const dbm = options.dbm;
    if (!dbm || !Array.isArray(dbm.JENJANG) || !Array.isArray(dbm.ROLES)
      || !Array.isArray(dbm.FEATURES) || !Array.isArray(dbm.ASESMEN_DEFAULT)
      || !Array.isArray(dbm.DEFAULT_KATEGORI) || typeof options.hashPassword !== 'function') {
      throw new Error('Seed PostgreSQL tenant belum dikonfigurasi lengkap.');
    }
    const name = clean(data.nama);
    if (name.length < 3) throw new Error('Nama sekolah minimal 3 karakter.');
    const jenjang = dbm.JENJANG.includes(clean(data.jenjang).toUpperCase())
      ? clean(data.jenjang).toUpperCase() : 'SMK';
    const [packages, globalSettings] = await Promise.all([paketList(), identity.settings()]);
    const defaultPackage = clean(globalSettings.paket_default) || 'basic';
    const packageRow = packages.find(item => item.kode === clean(data.paket))
      || packages.find(item => item.kode === defaultPackage)
      || packages.find(item => item.kode === 'basic');
    if (!packageRow) throw new Error('Paket dasar belum tersedia di PostgreSQL.');
    const trialDays = data.trial_hari !== undefined
      ? Number(data.trial_hari)
      : Number(packageRow.trial_hari) || Number(globalSettings.trial_hari) || 7;
    const lifetime = data.lifetime === true || number(data.lifetime) === 1;
    const activeUntil = lifetime ? '' : clean(data.aktif_sampai)
      || addDays(options.today(), Math.max(1, trialDays || 30));
    let code = clean(data.kode);
    if (code && !/^\d{4}$/.test(code)) throw new Error('Kode sekolah harus terdiri dari 4 angka.');
    if (!code) {
      for (let attempt = 0; attempt < 500; attempt++) {
        const candidate = String(crypto.randomInt(1000, 10000));
        const exists = await postgres.query('SELECT 1 FROM tenants WHERE kode=$1', [candidate]);
        if (!exists.rowCount) {
          code = candidate;
          break;
        }
      }
      if (!code) throw new Error('Gagal membuat kode sekolah unik. Coba lagi.');
    }
    const duplicateCode = await postgres.query('SELECT id FROM tenants WHERE kode=$1', [code]);
    if (duplicateCode.rowCount) throw new Error('Kode sekolah sudah dipakai.');

    const slugify = value => clean(value).toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'sekolah';
    let portalSlug = slugify(name);
    if (options.slugIsReserved && options.slugIsReserved(portalSlug)) {
      portalSlug = `sekolah-${portalSlug}`.slice(0, 40);
    } else if (portalSlug.length < 3) {
      portalSlug = `${portalSlug.slice(0, 30)}-sekolah`;
    }
    let suffix = 1;
    while (await identity.tenantByPortalSlug(portalSlug)) {
      suffix++;
      portalSlug = `${slugify(name).slice(0, 34)}-${suffix}`;
      if (suffix > 500) throw new Error('Gagal membuat slug portal sekolah yang unik.');
    }
    if (options.slugIsReserved && options.slugIsReserved(portalSlug)) {
      throw new Error('Slug portal sekolah bertabrakan dengan jalur aplikasi.');
    }

    const adminUsername = clean(data.admin_username) || 'admin';
    const adminPassword = clean(data.admin_password) || options.randomPassword();
    const adminName = clean(data.admin_nama || data.kontak_nama) || 'Administrator Sekolah';
    const timestamp = options.now();
    let tenant;
    let schema;
    await postgres.transaction(async () => {
      const inserted = await postgres.query(
        `INSERT INTO tenants(
          kode,nama,slug,jenjang,alamat,kepala,kontak_nama,telp,email_admin,paket,status,lifetime,
          trial_berakhir,aktif_sampai,custom_domain,portal_aktif,portal_slug,db_file,catatan,created_at,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,1,$15,$16,$17,$18,$18)
        RETURNING *`,
        [
          code, name, slugify(name), jenjang, clean(data.alamat), clean(data.kepala),
          clean(data.kontak_nama), clean(data.telp), clean(data.email_admin), packageRow.kode,
          lifetime ? 'aktif' : (trialDays > 0 ? 'trial' : 'aktif'), lifetime ? 1 : 0,
          lifetime ? '' : activeUntil, activeUntil, portalSlug, 'postgres:pending',
          clean(data.catatan), timestamp
        ]
      );
      tenant = inserted.rows[0];
      schema = await postgres.createTenantSchema(tenant.id);
      await postgres.query('UPDATE tenants SET db_file=$1 WHERE id=$2', [`postgres:${schema}`, tenant.id]);

      const table = name => `"${schema}"."${name}"`;
      const defaults = { ...dbm.SETTINGS_DEFAULT };
      const cleared = [
        'sekolah_npsn', 'sekolah_website', 'sekolah_status', 'sekolah_kepemilikan',
        'bendahara_nama', 'bendahara_nip', 'wakasek_nama', 'wakasek_nip',
        'wakasek_jabatan', 'print_tempat', 'kop_baris', 'kop_baris_tambahan',
        'kop_logo', 'kop_format'
      ];
      for (const key of cleared) defaults[key] = '';
      Object.assign(defaults, {
        sekolah_nama: name, sekolah_bentuk: jenjang, jenjang_pendidikan: jenjang,
        sekolah_alamat: clean(data.alamat), kepala_nama: clean(data.kepala),
        sekolah_telp: clean(data.telp), sekolah_email: clean(data.email_admin),
        tenant_kode: code, app_nama: clean(globalSettings.app_nama) || defaults.app_nama,
        seed_version: '1'
      });
      if (globalSettings.logo) defaults.logo = globalSettings.logo;
      if (globalSettings.menu_default) {
        try {
          const menu = JSON.parse(String(globalSettings.menu_default));
          if (Array.isArray(menu)) {
            const nav = {};
            menu.forEach((item, index) => {
              if (item && clean(item.key)) {
                nav[clean(item.key)] = {
                  label: clean(item.label), hidden: item.hidden ? 1 : 0,
                  order: Number(item.urutan) || index + 1
                };
              }
            });
            defaults.nav_ui = JSON.stringify(nav);
          }
        } catch (error) {
          defaults.nav_ui = '';
        }
      }
      for (const [key, value] of Object.entries(defaults)) {
        await postgres.query(
          `INSERT INTO ${table('settings')}(key,value,tenant_kode) VALUES($1,$2,$3)`,
          [key, value === undefined || value === null ? '' : String(value), code]
        );
      }

      const year = Number(String(options.today()).slice(0, 4)) || new Date().getFullYear();
      const yearRows = await postgres.query(
        `INSERT INTO ${table('tahun_ajaran')}(nama,tanggal_mulai,tanggal_selesai,aktif,created_at)
         VALUES($1,$2,$3,1,$5),($4,$6,$7,0,$5) RETURNING id,aktif`,
        [`${year}/${year + 1}`, `${year}-07-01`, `${year + 1}-06-30`,
          `${year - 1}/${year}`, `${timestamp}`, `${year - 1}-07-01`, `${year}-06-30`]
      );
      const activeYear = yearRows.rows.find(row => number(row.aktif) === 1);
      await postgres.query(
        `INSERT INTO ${table('settings')}(key,value,tenant_kode) VALUES('ta_aktif',$1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(activeYear.id), code]
      );

      const admin = await postgres.query(
        `INSERT INTO ${table('users')}(
          nama,jabatan,username,pass_hash,role,nip,phone,aktif,created_at,roles
        ) VALUES($1,'Administrator',$2,$3,'admin','-',$4,1,$5,'["admin"]')
        RETURNING id,username`,
        [adminName, adminUsername, options.hashPassword(adminPassword), clean(data.telp), timestamp]
      );
      const adminId = admin.rows[0].id;
      await postgres.query(`DELETE FROM ${table('users')} WHERE id<>$1`, [adminId]);

      for (const role of dbm.ROLES) {
        for (const feature of dbm.FEATURES) {
          for (const action of dbm.ACTIONS) {
            const roleDefaults = dbm.DEFAULT_PERMS[role] || {};
            let allowed = action === 'view' && dbm.ACCOUNT_FEATURES.includes(feature.key);
            allowed = allowed || (dbm.OPEN_WRITE_FEATURES.includes(feature.key)
              && ['view', 'write'].includes(action));
            allowed = allowed || (action === 'view' && (roleDefaults.view || []).includes(feature.key));
            allowed = allowed || (['view', 'write'].includes(action)
              && (roleDefaults.write || []).includes(feature.key));
            allowed = allowed || (action === 'delete' && (roleDefaults.delete || []).includes(feature.key));
            await postgres.query(
              `INSERT INTO ${table('permissions')}(role,feature,action,allowed) VALUES($1,$2,$3,$4)`,
              [role, feature.key, action, allowed ? 1 : 0]
            );
          }
        }
      }
      for (const role of ['kepala_sekolah', 'wakasek_kurikulum', 'kesiswaan']) {
        for (const feature of ['absensi_guru', 'absensi_siswa']) {
          await postgres.query(
            `UPDATE ${table('permissions')} SET allowed=1 WHERE role=$1 AND feature=$2 AND action='view'`,
            [role, feature]
          );
        }
      }
      const classes = dbm.kelasDefaultForJenjang(jenjang);
      for (const item of classes) {
        await postgres.query(
          `INSERT INTO ${table('kelas')}(nama,tingkat,jurusan,wali_id,urut,created_at,tahun_ajaran_id)
           VALUES($1,$2,$3,NULL,$4,$5,$6)`,
          [item.nama, item.tingkat, item.jurusan, item.urut, timestamp, activeYear.id]
        );
      }
      for (const [index, category] of dbm.DEFAULT_KATEGORI.entries()) {
        await postgres.query(
          `INSERT INTO ${table('kategori')}(nama,jenis,poin,keterangan,aktif,urut)
           VALUES($1,$2,$3,$4,1,$5)`,
          [category[0], category[1], category[2], category[3], index + 1]
        );
      }
      const autoCategories = dbm.DEFAULT_ABSENSI_KATEGORI || [];
      for (const category of autoCategories) {
        const settingKey = category.key === 'absensi_alfa' ? 'absensi_poin_alfa' : 'absensi_poin_bolos';
        const points = Math.max(1, Number(defaults[settingKey]) || category.poin);
        await postgres.query(
          `INSERT INTO ${table('kategori')}(nama,jenis,poin,keterangan,aktif,urut,auto_key)
           VALUES($1,$2,$3,$4,1,$5,$6)`,
          [category.nama, category.jenis, points, category.keterangan,
            dbm.DEFAULT_KATEGORI.length + (category.key === 'absensi_alfa' ? 1 : 2), category.key]
        );
      }
      for (const [index, item] of (dbm.BK_JENIS_DEFAULT || []).entries()) {
        await postgres.query(
          `INSERT INTO ${table('bk_jenis')}(nama,kategori,sasaran,aktif,urut,created_at)
           VALUES($1,$2,$3,1,$4,$5)`,
          [item.nama, item.kategori, item.sasaran, index + 1, timestamp]
        );
      }
      for (const instrument of dbm.ASESMEN_DEFAULT) {
        await postgres.query(
          `INSERT INTO ${table('asesmen_instrumen')}(
            kode,nama,deskripsi,petunjuk,tipe,aktif,token_aktif,versi,created_at,updated_at
          ) VALUES($1,$2,$3,$4,$5,1,1,1,$6,$6)`,
          [instrument.kode, instrument.nama, instrument.deskripsi, instrument.petunjuk,
            instrument.tipe, timestamp]
        );
        for (const [index, question] of instrument.soal.entries()) {
          await postgres.query(
            `INSERT INTO ${table('asesmen_soal')}(kode,nomor,teks,kategori,indikator,aktif,versi,created_at)
             VALUES($1,$2,$3,$4,$5,1,1,$6)`,
            [instrument.kode, index + 1, question[2], question[0], question[1], timestamp]
          );
        }
      }
      await postgres.query(
        `INSERT INTO ${table('audit')}(user_id,nama,role,aksi,modul,detail,ip,created_at)
         VALUES($1,$2,'admin','DAFTAR','auth',$3,'',$4)`,
        [adminId, adminName, `Sekolah terdaftar (kode ${code})`, timestamp]
      );
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'TAMBAH','sekolah',$2,$3)`,
        [clean(oleh) || 'Super Admin', `Menambah sekolah ${name} (${code})${lifetime ? ' — Lifetime' : ''}`, timestamp]
      );
      tenant = await identity.tenantById(tenant.id);
    });
    const storedSettings = await identity.settings();
    return {
      tenant: decorateTenant(tenant, packages, storedSettings),
      admin_username: adminUsername,
      admin_password: adminPassword
    };
  }

  async function deleteTenantPermanent(id, confirmation, oleh = 'Super Admin') {
    if (String(confirmation || '').trim().toUpperCase() !== 'HAPUS') {
      throw new Error('Ketik kata HAPUS untuk mengonfirmasi penghapusan permanen.');
    }
    return postgres.transaction(async () => {
      const result = await postgres.query('SELECT * FROM tenants WHERE id=$1 FOR UPDATE', [Number(id)]);
      const tenant = result.rows[0];
      if (!tenant) throw new Error('Sekolah tidak ditemukan.');
      const schema = postgres.schemaForTenantId(tenant.id);
      await postgres.query('DELETE FROM saas_tiket_pesan WHERE tiket_id IN (SELECT id FROM saas_tiket WHERE tenant_id=$1)', [tenant.id]);
      await postgres.query('DELETE FROM saas_tiket WHERE tenant_id=$1', [tenant.id]);
      await postgres.query('DELETE FROM saas_sesi WHERE tenant_id=$1', [tenant.id]);
      await postgres.query('DELETE FROM saas_wa_log WHERE tenant_id=$1', [tenant.id]);
      await postgres.query('DELETE FROM saas_domain_log WHERE tenant_id=$1', [tenant.id]);
      await postgres.query('DELETE FROM kasera_event WHERE tenant_id=$1', [tenant.id]);
      await postgres.query('DELETE FROM saas_pembayaran WHERE tenant_id=$1', [tenant.id]);
      await postgres.query('DELETE FROM saas_tagihan WHERE tenant_id=$1', [tenant.id]);
      await postgres.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await postgres.query('DELETE FROM tenants WHERE id=$1', [tenant.id]);
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'HAPUS PERMANEN','sekolah',$2,$3)`,
        [clean(oleh) || 'Super Admin',
          `Sekolah ${tenant.nama} (${tenant.kode}) dan schema ${schema} dihapus permanen`,
          options.now()]
      );
      return {
        id: Number(tenant.id), kode: tenant.kode, nama: tenant.nama,
        schema, berkas: `schema ${schema} dihapus`
      };
    });
  }

  async function setTenantStatus(id, status, oleh = 'Super Admin') {
    if (!['aktif', 'trial', 'ditangguhkan', 'nonaktif'].includes(status)) {
      throw new Error('Status sekolah tidak valid.');
    }
    return updateTenant(id, { status }, oleh);
  }

  async function extendTenant(id, months, oleh = 'Super Admin', note = '') {
    const count = Number(months) >= 12 ? 12 : Math.max(1, Number(months) || 1);
    const updated = await postgres.transaction(async () => {
      const result = await postgres.query('SELECT * FROM tenants WHERE id=$1 FOR UPDATE', [Number(id)]);
      const tenant = result.rows[0];
      if (!tenant) throw new Error('Sekolah tidak ditemukan.');
      const start = tenant.aktif_sampai && tenant.aktif_sampai > options.today()
        ? tenant.aktif_sampai : options.today();
      const end = addMonths(start, count);
      const saved = await postgres.query(
        `UPDATE tenants SET aktif_sampai=$1,status='aktif',updated_at=$2 WHERE id=$3 RETURNING *`,
        [end, options.now(), tenant.id]
      );
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'PERPANJANG','sekolah',$2,$3)`,
        [clean(oleh) || 'Super Admin',
          `${tenant.nama} diperpanjang ${count} bulan s.d. ${end}${clean(note) ? ' — ' + clean(note) : ''}`,
          options.now()]
      );
      return saved.rows[0];
    });
    const [packages, settings] = await Promise.all([paketList(), identity.settings()]);
    return decorateTenant(updated, packages, settings);
  }

  async function setTenantDomain(id, domain, oleh = 'Super Admin') {
    const tenant = await identity.tenantById(id);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    const normalized = clean(domain).toLowerCase()
      .replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').split(':')[0];
    if (normalized && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(normalized)) {
      throw new Error('Format domain tidak valid (contoh: tata-tertib.sekolah.sch.id).');
    }
    if (normalized) {
      const duplicate = await identity.tenantByDomain(normalized);
      if (duplicate && Number(duplicate.id) !== Number(tenant.id)) {
        throw new Error(`Domain sudah dipakai sekolah lain (${duplicate.nama}).`);
      }
    }
    await postgres.transaction(async () => {
      await postgres.query(
        `UPDATE tenants SET custom_domain=$1,domain_status=$2,domain_cek_at='',updated_at=$3 WHERE id=$4`,
        [normalized || null, normalized ? 'menunggu' : '', options.now(), tenant.id]
      );
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'UBAH DOMAIN','sekolah',$2,$3)`,
        [clean(oleh) || 'Super Admin',
          `Domain custom ${tenant.nama}: ${normalized || '(dihapus)'}`, options.now()]
      );
    });
    const [packages, settings] = await Promise.all([paketList(), identity.settings()]);
    return decorateTenant(await identity.tenantById(tenant.id), packages, settings);
  }

  async function checkTenantDomain(id, host) {
    const tenant = await identity.tenantById(id);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    const result = { domain: '', cname: [], a: [], cocok: false, pesan: '' };
    const domain = clean(tenant.custom_domain).toLowerCase().replace(/^www\./, '');
    if (!domain) {
      result.pesan = 'Domain custom belum diatur.';
      return result;
    }
    result.domain = domain;
    try { result.cname = await (options.resolveCname || dns.resolveCname)(domain); } catch (error) {}
    try { result.a = await (options.resolve4 || dns.resolve4)(domain); } catch (error) {}
    const storedSettings = await identity.settings();
    const settings = typeof options.settingsDefaults === 'function'
      ? { ...options.settingsDefaults(), ...storedSettings }
      : storedSettings;
    const target = clean(settings.domain_info || host).toLowerCase();
    result.cocok = !!target && (result.cname.some(value => value.toLowerCase().includes(target))
      || result.a.length > 0);
    result.target = target;
    result.pesan = result.cocok
      ? `Domain aktif mengarah ke platform (${result.cname[0] || result.a[0] || '-'}).`
      : `Belum terdeteksi mengarah ke ${target || 'platform'}. Tambahkan CNAME ${domain} → ${target || 'domain platform'} (atau A Record ke IP server).`;
    await postgres.transaction(async () => {
      const status = result.cocok ? 'aktif' : 'menunggu';
      await postgres.query(
        `UPDATE tenants SET domain_status=$1,domain_cek_at=$2,updated_at=$2 WHERE id=$3`,
        [status, options.now(), tenant.id]
      );
      await postgres.query(
        `INSERT INTO saas_domain_log(tenant_id,domain,status,pesan,created_at)
         VALUES($1,$2,$3,$4,$5)`,
        [tenant.id, domain, status, result.pesan, options.now()]
      );
    });
    return result;
  }

  async function setTenantPassword(id, password, oleh = 'Super Admin', hashPassword) {
    if (typeof hashPassword !== 'function') throw new TypeError('Fungsi hash kata sandi wajib disediakan.');
    const tenant = await identity.tenantById(id);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    const pass = clean(password) || (typeof options.randomPassword === 'function' ? options.randomPassword() : '');
    if (!pass) throw new Error('Kata sandi baru wajib diisi.');
    const schema = postgres.schemaForTenantId(tenant.id);
    const admin = await postgres.withSchema(schema, async () => {
      const result = await postgres.query("SELECT id,username FROM users WHERE role='admin' ORDER BY id LIMIT 1");
      return result.rows[0] || null;
    });
    if (!admin) throw new Error('Akun admin sekolah tidak ditemukan.');
    await postgres.transaction(async () => {
      await postgres.query(
        `UPDATE "${schema}".users SET pass_hash=$1,aktif=1 WHERE id=$2`,
        [hashPassword(pass), admin.id]
      );
      await postgres.query(
        'INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at) VALUES($1,$2,$3,$4,$5)',
        [clean(oleh) || 'Super Admin', 'RESET SANDI', 'sekolah',
          `Reset kata sandi admin ${tenant.nama} (${admin.username})`, options.now()]
      );
    });
    return { username: admin.username, password: pass };
  }

  async function updateAdminSelf(id, data = {}, { verifyPassword, hashPassword, normalizePhone } = {}) {
    const admin = await identity.adminById(id);
    if (!admin) throw new Error('Akun Super Admin tidak ditemukan.');
    const nama = clean(data.nama);
    const username = clean(data.username).toLowerCase();
    const email = clean(data.email);
    const phone = data.phone === undefined
      ? (normalizePhone ? normalizePhone(admin.phone || '') : clean(admin.phone))
      : (clean(data.phone) && normalizePhone ? normalizePhone(data.phone) : '');
    if (nama.length < 3) throw new Error('Nama akun minimal 3 karakter.');
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
      throw new Error('Username 3–32 karakter: huruf kecil, angka, titik, garis bawah, atau strip.');
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Format email tidak valid.');
    if (clean(data.phone) && !phone) throw new Error('Nomor WhatsApp tidak valid.');
    const matchingUsername = await identity.adminByUsername(username);
    if (matchingUsername && Number(matchingUsername.id) !== Number(admin.id)) {
      throw new Error('Username sudah dipakai akun lain.');
    }
    const matchingEmail = email ? await identity.adminByEmail(email) : null;
    if (matchingEmail && Number(matchingEmail.id) !== Number(admin.id)) {
      throw new Error('Email sudah dipakai akun lain.');
    }

    const oldPassword = String(data.password_lama || '');
    const newPassword = String(data.password_baru || data.password || '');
    if (newPassword) {
      if (typeof verifyPassword !== 'function' || typeof hashPassword !== 'function') {
        throw new TypeError('Fungsi verifikasi dan hash kata sandi wajib disediakan.');
      }
      if (!verifyPassword(oldPassword, admin.pass_hash)) throw new Error('Kata sandi lama tidak sesuai.');
      if (newPassword.length < 8) throw new Error('Kata sandi baru minimal 8 karakter.');
      if (newPassword === oldPassword) throw new Error('Kata sandi baru tidak boleh sama dengan kata sandi lama.');
      if (String(data.password_ulang || newPassword) !== newPassword) {
        throw new Error('Ulangi kata sandi baru tidak sama.');
      }
    }
    const result = await postgres.withSchema('public', () => postgres.query(
      `UPDATE saas_admins SET nama=$1,username=$2,email=$3,phone=$4,
       pass_hash=CASE WHEN $5::text='' THEN pass_hash ELSE $6 END
       WHERE id=$7 RETURNING id`,
      [nama, username, email, phone, newPassword, newPassword ? hashPassword(newPassword) : '', Number(admin.id)]
    ));
    if (!result.rowCount) throw new Error('Akun Super Admin tidak ditemukan.');
    return { id: Number(admin.id), nama, username, email, phone, password_diubah: !!newPassword };
  }

  async function adminProfile(id) {
    const admin = await identity.adminById(id);
    if (!admin) throw new Error('Akun Super Admin tidak ditemukan.');
    const result = await postgres.withSchema('public', () => postgres.query(
      'SELECT count(*)::int AS jumlah FROM saas_admins'
    ));
    return {
      user: {
        id: Number(admin.id), nama: admin.nama, username: admin.username,
        email: admin.email || '', phone: admin.phone || '',
        terakhir_masuk: admin.terakhir_masuk || ''
      },
      admins: Number(result.rows[0] && result.rows[0].jumlah) || 0
    };
  }

  async function tagihanList({ status } = {}) {
    const where = status ? 'WHERE g.status=$1' : '';
    const result = await postgres.withSchema('public', () => postgres.query(
      `SELECT g.*,t.nama AS sekolah,t.kode,t.telp,t.email_admin
       FROM saas_tagihan g LEFT JOIN tenants t ON t.id=g.tenant_id
       ${where} ORDER BY g.id DESC LIMIT 500`,
      status ? [status] : []
    ));
    return result.rows;
  }

  async function pembayaranList({ status = 'semua' } = {}) {
    const filtered = status && status !== 'semua';
    const result = await postgres.withSchema('public', () => postgres.query(
      `SELECT p.*,t.nama AS sekolah,t.kode
       FROM saas_pembayaran p LEFT JOIN tenants t ON t.id=p.tenant_id
       ${filtered ? 'WHERE p.status=$1' : ''} ORDER BY p.id DESC LIMIT 500`,
      filtered ? [status] : []
    ));
    return result.rows;
  }

  async function tenantPrice(tenant, months, settings) {
    const packageResult = await postgres.withSchema('public', () => postgres.query(
      'SELECT harga_bulanan,harga_tahunan FROM saas_paket WHERE kode=$1',
      [clean(tenant.paket)]
    ));
    const plan = packageResult.rows[0] || {};
    const monthlyOverride = number(tenant.harga_bulanan);
    const yearlyOverride = number(tenant.harga_tahunan);
    const monthly = monthlyOverride || number(plan.harga_bulanan) || number(settings.harga_bulanan);
    const yearly = yearlyOverride || (monthlyOverride ? monthlyOverride * 12
      : number(plan.harga_tahunan) || number(settings.harga_tahunan));
    return Math.max(0, Math.round(Number(months) >= 12 ? yearly : monthly));
  }

  async function ensureTagihan(tenantOrId, { periode, bulan = 1, jatuh_tempo } = {}) {
    const tenant = typeof tenantOrId === 'object'
      ? tenantOrId
      : await identity.tenantById(tenantOrId);
    if (!tenant) return null;
    if (number(tenant.lifetime) === 1) return null;
    const storedSettings = await identity.settings();
    const settings = typeof options.settingsDefaults === 'function'
      ? { ...options.settingsDefaults(), ...storedSettings }
      : storedSettings;
    const nominal = await tenantPrice(tenant, bulan, settings);
    const billingPeriod = clean(periode) || tenant.aktif_sampai || options.today();
    const dueDate = clean(jatuh_tempo) || tenant.aktif_sampai || addDays(options.today(), 7);
    const inserted = await postgres.withSchema('public', () => postgres.query(
      `INSERT INTO saas_tagihan(tenant_id,periode,paket,nominal,potongan,total,jatuh_tempo,status,dibuat)
       VALUES($1,$2,$3,$4,0,$4,$5,'menunggu',$6)
       ON CONFLICT(tenant_id,periode) DO NOTHING
       RETURNING *`,
      [tenant.id, billingPeriod, tenant.paket, nominal, dueDate, options.now()]
    ));
    if (inserted.rows[0]) return inserted.rows[0];
    const existing = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_tagihan WHERE tenant_id=$1 AND periode=$2',
      [tenant.id, billingPeriod]
    ));
    return existing.rows[0] || null;
  }

  async function verifikasiPembayaran(id, aksi, oleh, catatan) {
    if (!['setuju', 'tolak'].includes(aksi)) throw new Error('Aksi verifikasi tidak valid.');
    return postgres.transaction(async () => {
      const paymentResult = await postgres.query(
        'SELECT * FROM saas_pembayaran WHERE id=$1 FOR UPDATE',
        [Number(id)]
      );
      const payment = paymentResult.rows[0];
      if (!payment) throw new Error('Pembayaran tidak ditemukan.');
      if (payment.status !== 'menunggu') throw new Error('Pembayaran ini sudah diproses.');
      const tenantResult = await postgres.query(
        'SELECT * FROM tenants WHERE id=$1 FOR UPDATE',
        [Number(payment.tenant_id)]
      );
      const tenant = tenantResult.rows[0] || null;
      if (aksi === 'setuju' && !tenant) throw new Error('Sekolah untuk pembayaran tidak ditemukan.');
      const timestamp = options.now();
      if (aksi === 'setuju') {
        const startDate = tenant.aktif_sampai && tenant.aktif_sampai > options.today()
          ? tenant.aktif_sampai : options.today();
        const months = Number(payment.bulan) >= 12 ? 12 : 1;
        const activeUntil = addMonths(startDate, months);
        await postgres.query(
          `UPDATE saas_pembayaran SET status='disetujui',verified_by=$1,verified_at=$2,
           catatan=COALESCE(NULLIF($3,''),catatan) WHERE id=$4`,
          [clean(oleh), timestamp, clean(catatan), Number(payment.id)]
        );
        if (payment.tagihan_id) {
          await postgres.query(
            `UPDATE saas_tagihan SET status='lunas',pembayaran_id=$1,lunas_at=$2 WHERE id=$3`,
            [payment.id, timestamp, payment.tagihan_id]
          );
        }
        await postgres.query(
          `UPDATE tenants SET aktif_sampai=$1,status='aktif',paket=$2,updated_at=$3 WHERE id=$4`,
          [activeUntil, payment.paket || tenant.paket, timestamp, tenant.id]
        );
        await postgres.query(
          `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
           VALUES($1,'VERIFIKASI BAYAR','pembayaran',$2,$3)`,
          [clean(oleh), `Menyetujui pembayaran ${tenant.nama} — aktif s.d. ${activeUntil}`, timestamp]
        );
      } else {
        await postgres.query(
          `UPDATE saas_pembayaran SET status='ditolak',verified_by=$1,verified_at=$2,catatan=$3 WHERE id=$4`,
          [clean(oleh), timestamp, clean(catatan), Number(payment.id)]
        );
        if (payment.tagihan_id) {
          await postgres.query(
            `UPDATE saas_tagihan SET status='menunggu' WHERE id=$1`,
            [payment.tagihan_id]
          );
        }
        await postgres.query(
          `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
           VALUES($1,'TOLAK BAYAR','pembayaran',$2,$3)`,
          [clean(oleh), `Menolak pembayaran ${tenant ? tenant.nama : '#' + payment.tenant_id}: ${clean(catatan) || '-'}`, timestamp]
        );
      }
      const updated = await postgres.query('SELECT * FROM saas_pembayaran WHERE id=$1', [Number(payment.id)]);
      return updated.rows[0];
    });
  }

  async function tenantCan(tenantId, roles, feature, action) {
    const roleList = [...new Set((Array.isArray(roles) ? roles : []).map(clean).filter(Boolean))];
    if (roleList.includes('admin')) return true;
    if (!roleList.length || !['view', 'write', 'delete'].includes(action)) return false;
    const schema = postgres.schemaForTenantId(tenantId);
    const placeholders = roleList.map((_, index) => `$${index + 1}`).join(',');
    const result = await postgres.withSchema(schema, () => postgres.query(
      `SELECT 1 FROM permissions WHERE role IN (${placeholders})
       AND feature=$${roleList.length + 1} AND action=$${roleList.length + 2} AND allowed=1 LIMIT 1`,
      [...roleList, clean(feature), clean(action)]
    ));
    return !!result.rows[0];
  }

  async function tenantFeatureAllowed(tenantId, feature) {
    const tenant = await identity.tenantById(tenantId);
    if (!tenant) return false;
    if (number(tenant.lifetime) === 1) return true;
    const override = parseList(tenant.fitur_override);
    if (override.length) return override.includes('*') || override.includes(clean(feature));
    const packages = await paketList();
    const plan = packages.find(row => row.kode === tenant.paket);
    return !!plan && (plan.fitur.includes('*') || plan.fitur.includes(clean(feature)));
  }

  async function subscriptionOverview(tenantId, baseUrl = '') {
    const rawTenant = await identity.tenantById(tenantId);
    if (!rawTenant) return null;
    const [settingsRows, packages, invoices, payments, announcements] = await Promise.all([
      identity.settings(), paketList({ aktifOnly: true }),
      tagihanList({}), pembayaranList({}),
      pengumumanList({ aktifOnly: true })
    ]);
    const settings = typeof options.settingsDefaults === 'function'
      ? { ...options.settingsDefaults(), ...settingsRows }
      : settingsRows;
    const tenant = decorateTenant(rawTenant, packages, settings);
    const currentInvoice = invoices.find(row =>
      Number(row.tenant_id) === Number(tenant.id) && row.status === 'menunggu'
    ) || null;
    const tenantPayments = payments.filter(row => Number(row.tenant_id) === Number(tenant.id))
      .slice(0, 10);
    const promoRows = (() => {
      try {
        const parsed = JSON.parse(String(settings.promo_list || '[]'));
        return Array.isArray(parsed) ? parsed : [];
      } catch (error) {
        return [];
      }
    })();
    const publicPayment = options.payment && typeof options.payment.publicConfig === 'function'
      ? options.payment.publicConfig(key => settings[key] === undefined ? '' : settings[key])
      : {
        gateway_aktif: false, manual_aktif: true, provider: 'sandbox', mode: 'sandbox',
        expire_menit: 60, configured: false, kasera_api: 'auto',
        webhook_secret_set: false, providers: []
      };
    publicPayment.callback_url = baseUrl ? `${String(baseUrl).replace(/\/$/, '')}/api/pay/callback` : '';
    publicPayment.webhook_url = baseUrl ? `${String(baseUrl).replace(/\/$/, '')}/api/webhook/kasera` : '';
    publicPayment.kasera_api = clean(settings.pay_gateway_kasera_api) || 'auto';
    publicPayment.webhook_secret_set = !!clean(settings.pay_gateway_callback || settings.pay_gateway_key2
      || process.env.KASERA_WEBHOOK_SECRET);
    const todayDate = new Date(`${options.today()}T00:00:00Z`);
    const activeDate = tenant.aktif_sampai
      ? new Date(`${tenant.aktif_sampai}T00:00:00Z`) : null;
    return {
      tenant,
      paket: packages.find(item => item.kode === tenant.paket) || null,
      tagihan: currentInvoice,
      pembayaran: tenantPayments,
      sisa_hari: activeDate ? Math.ceil((activeDate - todayDate) / 86400000) : null,
      pengumuman: announcements.slice(0, 5),
      harga_bulanan: await tenantPrice(tenant, 1, settings),
      harga_tahunan: await tenantPrice(tenant, 12, settings),
      paket_list: packages.map(item => ({
        kode: item.kode, nama: item.nama, harga_bulanan: item.harga_bulanan,
        harga_tahunan: item.harga_tahunan, deskripsi: item.deskripsi,
        trial_hari: item.trial_hari, fitur: item.fitur
      })),
      promo: promoRows.map(item => ({ kode: clean(item.kode), persen: number(item.persen) })),
      qris: {
        img: settings.qris_img || '', nama: settings.rek_nama || '',
        nomor: settings.rek_nomor || '', instruksi: settings.instruksi_bayar || ''
      },
      tagihan_list: invoices.filter(row => Number(row.tenant_id) === Number(tenant.id)).slice(0, 12),
      pay: publicPayment,
      legal: {
        tos_judul: settings.tos_judul || '', sla_judul: settings.sla_judul || ''
      }
    };
  }

  async function submitManualPayment(tenantId, data = {}, olehNama = '') {
    const tenant = await identity.tenantById(tenantId);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    if (number(tenant.lifetime) === 1) {
      throw new Error('Sekolah Anda sudah berstatus Lifetime — tidak perlu perpanjangan.');
    }
    if (String(data.metode || '') === 'gateway') {
      throw new Error('Pembayaran gateway tenant belum dialihkan ke PostgreSQL.');
    }
    const settingsRows = await identity.settings();
    const settings = typeof options.settingsDefaults === 'function'
      ? { ...options.settingsDefaults(), ...settingsRows }
      : settingsRows;
    const packages = await paketList();
    const selectedPackage = packages.find(item => item.kode === clean(data.paket)) || null;
    const packageCode = selectedPackage ? selectedPackage.kode : tenant.paket;
    const months = Number(data.bulan) >= 12 ? 12 : 1;
    const priceTenant = { ...tenant, paket: packageCode };
    const nominal = await tenantPrice(priceTenant, months, settings);
    let promo = null;
    try {
      const rows = JSON.parse(String(settings.promo_list || '[]'));
      const code = clean(data.promo).toUpperCase();
      promo = Array.isArray(rows)
        ? rows.find(item => clean(item.kode).toUpperCase() === code && number(item.persen) > 0) || null
        : null;
    } catch (error) {
      promo = null;
    }
    const discount = promo ? Math.round(nominal * number(promo.persen) / 100) : 0;
    const total = Math.max(0, nominal - discount);
    const activeDate = tenant.aktif_sampai && tenant.aktif_sampai > options.today()
      ? tenant.aktif_sampai : options.today();
    const invoice = await ensureTagihan(priceTenant, {
      periode: addMonths(activeDate, months),
      bulan: months,
      jatuh_tempo: tenant.aktif_sampai || options.today()
    });
    if (!invoice) throw new Error('Tagihan tidak dapat dibuat untuk sekolah ini.');
    const payment = await postgres.transaction(async () => {
      const result = await postgres.query(
        `INSERT INTO saas_pembayaran(
          tenant_id,tagihan_id,paket,bulan,nominal,potongan,total,promo,metode,bukti_url,catatan,
          status,oleh_nama,created_at,channel)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'menunggu',$12,$13,'manual')
         RETURNING *`,
        [tenant.id, invoice.id, packageCode, months, nominal, discount, total,
          promo ? clean(data.promo).toUpperCase() : '', clean(data.metode) || 'qris',
          clean(data.bukti_url), clean(data.catatan), clean(olehNama), options.now()]
      );
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'AJUKAN BAYAR','pembayaran',$2,$3)`,
        [clean(olehNama) || tenant.nama,
          `${tenant.nama} mengajukan pembayaran ${months} bulan — Rp ${total.toLocaleString('id-ID')}`,
          options.now()]
      );
      return result.rows[0];
    });
    return payment;
  }

  async function gatewayConfig() {
    const stored = await identity.settings();
    const defaults = typeof options.settingsDefaults === 'function' ? options.settingsDefaults() : {};
    const settings = { ...defaults, ...stored };
    return {
      provider: clean(settings.pay_gateway_provider) || 'sandbox',
      mode: clean(settings.pay_gateway_mode) || 'sandbox',
      merchant: clean(settings.pay_gateway_merchant),
      key: clean(settings.pay_gateway_key),
      key2: clean(settings.pay_gateway_key2),
      callback: clean(settings.pay_gateway_callback),
      base: clean(settings.pay_gateway_base),
      kasera_api: clean(settings.pay_gateway_kasera_api) || 'auto',
      expire_menit: Math.max(5, Number(settings.pay_gateway_expire_menit) || 60),
      enabled: String(settings.pay_gateway_aktif) === '1',
      manual_enabled: String(settings.pay_manual_aktif) === '1'
    };
  }

  async function gatewayRow(orderId) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_pembayaran WHERE order_id=$1',
      [clean(orderId)]
    ));
    return result.rows[0] || null;
  }

  async function gatewayMarkPaid(orderId, oleh = 'Payment Gateway') {
    const py = await gatewayRow(orderId);
    if (!py) throw new Error('Transaksi gateway tidak ditemukan.');
    if (py.status === 'disetujui') return { pembayaran: py, sudah: true };
    if (py.status !== 'menunggu') {
      throw new Error(`Transaksi ini sudah diproses (${py.status}).`);
    }
    return postgres.transaction(async () => {
      await postgres.query(
        `UPDATE saas_pembayaran SET gateway_status='PAID',paid_at=$1 WHERE id=$2`,
        [options.now(), py.id]
      );
      const payment = await verifikasiPembayaran(
        py.id, 'setuju', clean(oleh) || 'Payment Gateway',
        'Pembayaran QRIS otomatis terverifikasi gateway'
      );
      return { pembayaran: payment, sudah: false };
    });
  }

  async function createGatewayPayment(tenantId, data = {}, {
    olehNama = '', baseUrl = ''
  } = {}) {
    if (!options.payment || typeof options.payment.createCharge !== 'function') {
      throw new Error('Adapter payment gateway belum tersedia.');
    }
    const tenant = await identity.tenantById(tenantId);
    if (!tenant) throw new Error('Sekolah tidak ditemukan.');
    if (number(tenant.lifetime) === 1) {
      throw new Error('Sekolah Anda sudah berstatus Lifetime — tidak perlu perpanjangan.');
    }
    const cfg = await gatewayConfig();
    if (!cfg.enabled) throw new Error('Metode QRIS otomatis sedang dinonaktifkan Super Admin.');
    const settingsRows = await identity.settings();
    const settings = typeof options.settingsDefaults === 'function'
      ? { ...options.settingsDefaults(), ...settingsRows }
      : settingsRows;
    const packages = await paketList();
    const selectedPackage = packages.find(item => item.kode === clean(data.paket)) || null;
    const packageCode = selectedPackage ? selectedPackage.kode : tenant.paket;
    const months = Number(data.bulan) >= 12 ? 12 : 1;
    const priceTenant = { ...tenant, paket: packageCode };
    const nominal = await tenantPrice(priceTenant, months, settings);
    let promo = null;
    try {
      const rows = JSON.parse(String(settings.promo_list || '[]'));
      const code = clean(data.promo).toUpperCase();
      promo = Array.isArray(rows)
        ? rows.find(item => clean(item.kode).toUpperCase() === code && number(item.persen) > 0) || null
        : null;
    } catch (error) {
      promo = null;
    }
    const discount = promo ? Math.round(nominal * number(promo.persen) / 100) : 0;
    const total = Math.max(0, nominal - discount);
    const activeDate = tenant.aktif_sampai && tenant.aktif_sampai > options.today()
      ? tenant.aktif_sampai : options.today();
    const invoice = await ensureTagihan(priceTenant, {
      periode: addMonths(activeDate, months),
      bulan: months,
      jatuh_tempo: tenant.aktif_sampai || options.today()
    });
    if (!invoice) throw new Error('Tagihan tidak dapat dibuat untuk sekolah ini.');
    const orderId = options.payment.orderId(Number(tenant.id));
    const inserted = await postgres.withSchema('public', () => postgres.query(
      `INSERT INTO saas_pembayaran(
        tenant_id,tagihan_id,paket,bulan,nominal,potongan,total,promo,metode,bukti_url,catatan,
        status,oleh_nama,created_at,channel,provider,order_id,gateway_status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'qris-gateway','','Pembayaran QRIS otomatis',
        'menunggu',$9,$10,'gateway',$11,$12,'PENDING')
       RETURNING *`,
      [tenant.id, invoice.id, packageCode, months, nominal, discount, total,
        promo ? clean(data.promo).toUpperCase() : '', clean(olehNama), options.now(),
        cfg.provider, orderId]
    ));
    const paymentId = inserted.rows[0].id;
    const base = String(baseUrl || '').replace(/\/$/, '');
    const charge = await options.payment.createCharge({
      ...cfg,
      callback_url: base ? `${base}/api/pay/callback` : '',
      webhook_url: base ? `${base}/api/webhook/kasera` : '',
      return_url: base
    }, {
      order_id: orderId,
      amount: total,
      label: `Langganan ${months} bulan — ${tenant.nama}`,
      customer: { nama: tenant.nama, email: tenant.email_admin || '' }
    });
    if (!charge.ok) {
      await postgres.withSchema('public', () => postgres.query(
        `UPDATE saas_pembayaran SET status='ditolak',gateway_status='GAGAL',catatan=$1 WHERE id=$2`,
        [`Gagal membuat QRIS: ${charge.error || 'tidak diketahui'}`, paymentId]
      ));
      await recordAudit(clean(olehNama) || tenant.nama, 'BAYAR GATEWAY', 'pembayaran',
        `${tenant.nama} gagal membuat QRIS (${cfg.provider}): ${charge.error || '-'}`);
      throw new Error(charge.error || 'Gagal membuat QRIS pada payment gateway.');
    }
    await postgres.withSchema('public', () => postgres.query(
      `UPDATE saas_pembayaran
       SET qr_string=$1,qr_url=$2,checkout_url=$3,expires_at=$4,gateway_payload=$5,gateway_status='PENDING'
       WHERE id=$6`,
      [clean(charge.qr_string), clean(charge.qr_url), clean(charge.checkout_url),
        clean(charge.expires_at), JSON.stringify(charge.raw || {}).slice(0, 4000), paymentId]
    ));
    await recordAudit(clean(olehNama) || tenant.nama, 'BAYAR GATEWAY', 'pembayaran',
      `${tenant.nama} membuat QRIS otomatis Rp ${Number(total).toLocaleString('id-ID')} (${cfg.provider}) — order ${orderId}`);
    const saved = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_pembayaran WHERE id=$1', [paymentId]
    ));
    return saved.rows[0];
  }

  async function gatewaySync(orderId) {
    if (!options.payment || typeof options.payment.checkStatus !== 'function') {
      throw new Error('Adapter payment gateway belum tersedia.');
    }
    const paymentRow = await gatewayRow(orderId);
    if (!paymentRow) throw new Error('Transaksi gateway tidak ditemukan.');
    if (paymentRow.status !== 'menunggu') {
      return {
        status: paymentRow.status, paid: paymentRow.status === 'disetujui',
        pembayaran: paymentRow
      };
    }
    const cfg = await gatewayConfig();
    let transactionId = '';
    if (cfg.provider === 'kasera') {
      try {
        const payload = JSON.parse(String(paymentRow.gateway_payload || '{}'));
        transactionId = clean(payload.id || (payload.data && payload.data.id));
      } catch (error) {
        return {
          status: paymentRow.status, paid: false, gateway_status: paymentRow.gateway_status || 'ERROR',
          error: 'Respons Kasera tersimpan dengan format tidak valid; pembayaran akan diverifikasi melalui webhook.'
        };
      }
      if (!transactionId) {
        return {
          status: paymentRow.status, paid: false, gateway_status: paymentRow.gateway_status || 'ERROR',
          error: 'ID transaksi Kasera tidak tersimpan; pembayaran akan diverifikasi melalui webhook.'
        };
      }
    }
    const status = await options.payment.checkStatus(
      { ...cfg, transaction_id: transactionId },
      { order_id: paymentRow.order_id, amount: paymentRow.total }
    );
    if (status.ok) {
      await postgres.withSchema('public', () => postgres.query(
        'UPDATE saas_pembayaran SET gateway_status=$1 WHERE id=$2',
        [clean(status.status) || 'PENDING', paymentRow.id]
      ));
    }
    if (status.paid) {
      const result = await gatewayMarkPaid(paymentRow.order_id, 'Payment Gateway');
      return { status: 'disetujui', paid: true, pembayaran: result.pembayaran };
    }
    return {
      status: paymentRow.status, paid: false,
      gateway_status: status.status || '', error: status.error || ''
    };
  }

  async function simulateGatewayPayment(tenantId, orderId) {
    const cfg = await gatewayConfig();
    if (cfg.provider !== 'sandbox') {
      throw new Error('Simulasi hanya tersedia pada provider "sandbox".');
    }
    const row = await gatewayRow(orderId);
    if (!row || Number(row.tenant_id) !== Number(tenantId)) {
      throw new Error('Transaksi tidak ditemukan.');
    }
    return gatewayMarkPaid(row.order_id, 'Simulasi Gateway');
  }

  async function gatewayCallback({ body = {}, headers = {}, raw = null } = {}) {
    if (!options.payment || typeof options.payment.verifyCallback !== 'function'
      || typeof options.payment.parseCallback !== 'function') {
      throw new Error('Adapter payment gateway belum tersedia.');
    }
    const cfg = await gatewayConfig();
    if (cfg.provider === 'kasera') {
      throw new Error('Callback biasa tidak digunakan untuk Kasera; gunakan webhook bertanda tangan.');
    }
    if (!options.payment.verifyCallback(cfg, body, headers, raw)) {
      return { code: 401, out: { ok: false, error: 'Signature callback tidak valid.' } };
    }
    const parsed = options.payment.parseCallback(cfg, body);
    if (!parsed.order_id) return { code: 400, out: { ok: false, error: 'order_id tidak ditemukan pada callback.' } };
    const row = await gatewayRow(parsed.order_id);
    if (!row) return { code: 404, out: { ok: false, error: 'Transaksi tidak ditemukan.' } };
    if (parsed.paid && Number(parsed.amount) > 0 && Number(parsed.amount) < Number(row.total)) {
      return { code: 400, out: { ok: false, error: 'Nominal callback lebih kecil dari tagihan.' } };
    }
    if (!parsed.paid) {
      await postgres.withSchema('public', () => postgres.query(
        'UPDATE saas_pembayaran SET gateway_status=$1 WHERE id=$2',
        [clean(parsed.status) || 'PENDING', row.id]
      ));
      return { code: 200, out: { ok: true, paid: false } };
    }
    const result = await gatewayMarkPaid(parsed.order_id, 'Payment Gateway');
    return { code: 200, out: { ok: true, paid: true, sudah: result.sudah } };
  }

  async function kaseraEvents(limit = 12) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM kasera_event ORDER BY diterima_at DESC,event_id DESC LIMIT $1',
      [Math.max(1, Number(limit) || 12)]
    ));
    return result.rows;
  }

  async function kaseraHandleWebhook({ raw, body, headers = {} } = {}) {
    const source = raw === undefined || raw === null ? JSON.stringify(body || {}) : raw;
    let payload = body;
    if (!payload || typeof payload !== 'object') {
      try { payload = JSON.parse(String(source || '{}')); } catch (error) { payload = {}; }
    }
    if (!options.payment || typeof options.payment.kaseraEvent !== 'function'
      || typeof options.payment.kaseraSecrets !== 'function'
      || typeof options.payment.kaseraVerifySignature !== 'function') {
      return { code: 503, out: { ok: false, error: 'Adapter webhook Kasera belum tersedia.' } };
    }
    const event = options.payment.kaseraEvent(payload);
    const orderId = clean(event.order_id);
    const cfg = await gatewayConfig();
    if (cfg.provider !== 'kasera') {
      return { code: 503, out: { ok: false, error: 'Provider Kasera tidak sedang aktif.' } };
    }
    const secrets = options.payment.kaseraSecrets(cfg);
    if (!secrets.length) {
      return { code: 503, out: { ok: false, error: 'Webhook Secret Kasera belum diatur pada pengaturan pembayaran.' } };
    }
    const signature = options.payment.kaseraVerifySignature(source, headers, secrets);
    if (!signature.ok) return { code: 401, out: { ok: false, error: 'Tanda tangan webhook tidak valid.' } };
    const eventId = clean(event.event_id) || `ev-${crypto.randomBytes(8).toString('hex')}`;
    const base = {
      event_id: eventId, tipe: event.type || '(tanpa tipe)', status: event.status,
      order_id: orderId, jumlah: Number(event.amount) || 0
    };
    let response;
    try {
      response = await postgres.transaction(async () => {
        await postgres.query(
          `INSERT INTO kasera_event(event_id,tipe,status,order_id,jumlah,diterima_at,diproses_at)
           VALUES($1,$2,$3,$4,$5,$6,$6) ON CONFLICT(event_id) DO NOTHING`,
          [eventId, base.tipe, clean(base.status), orderId, base.jumlah, options.now()]
        );
        const existingResult = await postgres.query(
          'SELECT * FROM kasera_event WHERE event_id=$1 FOR UPDATE', [eventId]
        );
        const existing = existingResult.rows[0];
        if (existing && existing.hasil === 'ok') {
          return { code: 200, out: { ok: true, duplicate: true, event_id: eventId, pesan: 'Event sudah pernah diproses.' } };
        }
        const saveEvent = async (patch) => {
          const data = { ...base, ...patch };
          await postgres.query(
            `UPDATE kasera_event SET tipe=$1,status=$2,order_id=$3,jumlah=$4,tenant_id=$5,
             sasaran=$6,hasil=$7,pesan=$8,diproses_at=$9 WHERE event_id=$10`,
            [clean(data.tipe), clean(data.status), clean(data.order_id), Number(data.jumlah) || 0,
              Number(data.tenant_id) || null, clean(data.sasaran), clean(data.hasil),
              clean(data.pesan), options.now(), eventId]
          );
        };
        if (!orderId) {
          await saveEvent({ hasil: 'ditolak', pesan: 'external_id tidak ada pada event.' });
          return { code: 400, out: { ok: false, error: 'external_id (nomor pesanan) tidak ada pada event.' } };
        }
        if (!event.paid) {
          await saveEvent({
            hasil: 'diabaikan',
            pesan: `Event ${event.type || 'tanpa tipe'} (${event.status || '-'}) tidak menandai lunas.`
          });
          return { code: 200, out: { ok: true, paid: false, event_id: eventId } };
        }
        const payment = await gatewayRow(orderId);
        if (!payment) {
          await saveEvent({ hasil: 'tidak-ditemukan', pesan: 'Nomor pesanan tidak dikenal.' });
          return { code: 404, out: { ok: false, error: 'Transaksi tidak ditemukan.' } };
        }
        if (Number(event.amount) > 0 && Number(payment.total) > 0 && Number(event.amount) < Number(payment.total)) {
          await saveEvent({
            tenant_id: payment.tenant_id, sasaran: 'langganan',
            hasil: 'jumlah-tidak-cocok', pesan: `Dibayar ${event.amount} < tagihan ${payment.total}`
          });
          return { code: 400, out: { ok: false, error: 'Nominal pembayaran lebih kecil dari tagihan.' } };
        }
        const marked = await gatewayMarkPaid(orderId, 'Kasera Pay');
        await saveEvent({
          tenant_id: payment.tenant_id, sasaran: 'langganan', hasil: 'ok',
          pesan: marked.sudah ? 'Sudah lunas sebelumnya.' : 'Masa aktif diperpanjang otomatis.'
        });
        await postgres.query(
          `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
           VALUES('Kasera Pay','WEBHOOK KASERA','pembayaran',$1,$2)`,
          [`Order ${orderId} lunas (${event.status || 'PAID'}) — perpanjangan sekolah #${payment.tenant_id}`, options.now()]
        );
        return { code: 200, out: { ok: true, paid: true, sudah: !!marked.sudah } };
      });
    } catch (error) {
      await postgres.withSchema('public', () => postgres.query(
        `INSERT INTO kasera_event(event_id,tipe,status,order_id,jumlah,sasaran,hasil,pesan,diterima_at,diproses_at)
         VALUES($1,$2,$3,$4,$5,'-','gagal',$6,$7,$7)
         ON CONFLICT(event_id) DO UPDATE SET hasil='gagal',pesan=EXCLUDED.pesan,diproses_at=EXCLUDED.diproses_at`,
        [eventId, clean(base.tipe), clean(base.status), orderId, base.jumlah, error.message, options.now()]
      ));
      return { code: 500, out: { ok: false, error: error.message } };
    }
    return response;
  }

  async function waConfig() {
    const stored = await identity.settings();
    const settings = typeof options.settingsDefaults === 'function'
      ? { ...options.settingsDefaults(), ...stored }
      : stored;
    const env = options.env || process.env;
    return {
      aktif: options.isOn(settings.wa_aktif),
      url: clean(env.WA_API_URL || settings.wa_api_url),
      token: clean(env.WA_API_TOKEN || settings.wa_api_token),
      payload: clean(env.WA_API_PAYLOAD || settings.wa_payload)
        || '{"target":"{phone}","message":"{pesan}"}'
    };
  }

  async function waLogAdd(tenantId, tujuan, pesan, status, error, jenis) {
    await postgres.withSchema('public', () => postgres.query(
      `INSERT INTO saas_wa_log(tenant_id,tujuan,pesan,status,error,jenis,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        Number(tenantId) || null, clean(tujuan), clean(pesan).slice(0, 2000),
        clean(status), clean(error), clean(jenis) || 'umum', options.now()
      ]
    ));
  }

  async function waSend(phone, message, {
    tenantId = null, jenis = 'umum', logMessage = '', hideError = false
  } = {}) {
    const config = await waConfig();
    const normalizePhone = options.normalizePhone || clean;
    const tujuan = normalizePhone(phone) || clean(phone);
    const logText = logMessage || message;
    if (!config.aktif || !config.url || !tujuan) {
      const reason = !config.aktif ? 'Gateway belum diaktifkan'
        : (!config.url ? 'URL gateway kosong' : 'Nomor tujuan kosong');
      await waLogAdd(tenantId, tujuan, logText, 'gagal', reason, jenis);
      return { ok: false, error: 'Gateway WhatsApp belum aktif atau nomor tidak valid.' };
    }

    const token = config.token.replace(/^Bearer\b\s*/i, '').trim();
    const fonnte = /fonnte\.(com|co\.id|id)/i.test(config.url);
    if (fonnte && !token) {
      await waLogAdd(tenantId, tujuan, logText, 'gagal', 'Token Fonnte belum diisi', jenis);
      return { ok: false, error: 'Token Fonnte belum diisi.' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const headers = {};
      let body;
      if (fonnte) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        if (token) headers.Authorization = token;
        body = new URLSearchParams({ target: tujuan, message: String(message || '') }).toString();
      } else {
        headers['Content-Type'] = 'application/json';
        if (token) headers.Authorization = `Bearer ${token}`;
        body = config.payload.split('{phone}').join(tujuan)
          .split('{pesan}').join(String(message || ''));
      }
      const request = options.fetch || globalThis.fetch;
      if (typeof request !== 'function') throw new Error('Fetch API tidak tersedia.');
      const response = await request(config.url, {
        method: 'POST', headers, body, signal: controller.signal
      });
      const responseText = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${responseText.slice(0, 200)}`);
      try {
        const parsed = JSON.parse(responseText);
        if (parsed && (parsed.status === false || parsed.ok === false || parsed.success === false)) {
          throw new Error(parsed.reason || parsed.message || 'Gateway menolak pesan');
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      await waLogAdd(tenantId, tujuan, logText, 'terkirim', '', jenis);
      return { ok: true };
    } catch (error) {
      await waLogAdd(
        tenantId, tujuan, logText, 'gagal',
        hideError ? 'Pengiriman WhatsApp gagal' : error.message, jenis
      );
      return {
        ok: false,
        error: hideError ? 'Gateway WhatsApp gagal mengirim pesan.' : error.message
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function waLogList({ status, limit = 300 } = {}) {
    const values = [];
    const where = [];
    if (status) {
      values.push(clean(status));
      where.push(`w.status=$${values.length}`);
    }
    values.push(Math.min(300, Math.max(1, Number(limit) || 300)));
    const result = await postgres.withSchema('public', () => postgres.query(
      `SELECT w.*,t.nama AS sekolah FROM saas_wa_log w
       LEFT JOIN tenants t ON t.id=w.tenant_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY w.id DESC LIMIT $${values.length}`,
      values
    ));
    return result.rows;
  }

  async function runBillingCheck({ oleh = 'Cron Otomatis' } = {}) {
    const result = {
      dibuat: 0, notif: 0, ditangguhkan: 0, dilewati: 0,
      notifikasi_wa_belum_dikirim: 0, detail: []
    };
    const notifications = [];
    const today = options.today();
    const todayTime = Date.parse(`${today}T00:00:00Z`);
    await postgres.transaction(async () => {
      const tenants = await postgres.query(
        `SELECT * FROM tenants
         WHERE status IN ('aktif','trial') AND lifetime=0
         ORDER BY id`
      );
      for (const tenant of tenants.rows) {
        if (!tenant.aktif_sampai) {
          result.dilewati++;
          continue;
        }
        const expirationTime = Date.parse(`${tenant.aktif_sampai}T00:00:00Z`);
        if (!Number.isFinite(expirationTime)) {
          result.dilewati++;
          continue;
        }
        const daysRemaining = Math.ceil((expirationTime - todayTime) / 86400000);
        if (daysRemaining <= 7 && daysRemaining >= 0) {
          const pending = await postgres.query(
            `SELECT * FROM saas_tagihan
             WHERE tenant_id=$1 AND status='menunggu'
             ORDER BY id LIMIT 1`,
            [tenant.id]
          );
          const invoice = pending.rows[0] || await ensureTagihan(tenant, {
            periode: tenant.aktif_sampai, bulan: 1, jatuh_tempo: tenant.aktif_sampai
          });
          if (invoice && !pending.rows[0]) {
            result.dibuat++;
            result.detail.push(
              `Tagihan ${tenant.nama} (${tenant.kode}) Rp ${Number(invoice.total).toLocaleString('id-ID')} jatuh tempo ${invoice.jatuh_tempo}`
            );
          }
          if (invoice) {
            const marker = String(invoice.notif_h7 || '');
            const claimTime = Number(marker.split(':')[1]);
            const staleClaim = marker.startsWith('processing:')
              && Number.isFinite(claimTime) && claimTime < Date.now() - 15 * 60 * 1000;
            if (!marker || staleClaim) {
              const claim = `processing:${Date.now()}:${tenant.id}`;
              const reserved = await postgres.query(
                `UPDATE saas_tagihan SET notif_h7=$1
                 WHERE id=$2 AND COALESCE(notif_h7,'')=$3 RETURNING id`,
                [claim, invoice.id, marker]
              );
              if (reserved.rowCount) {
                notifications.push({
                  tenant_id: tenant.id, phone: tenant.telp, jenis: 'tagihan',
                  claim, invoice_id: Number(invoice.id),
                  message: `Pengingat: masa aktif layanan ${tenant.nama} berakhir ${tenant.aktif_sampai}. ` +
                    `Tagihan Rp ${Number(invoice.total).toLocaleString('id-ID')} dapat dibayar melalui menu Info & Layanan.`
                });
              }
            }
          }
        }
        if (daysRemaining < 0) {
          const suspended = await postgres.query(
            `UPDATE tenants SET status='ditangguhkan',updated_at=$1
             WHERE id=$2 AND status IN ('aktif','trial')
             RETURNING id`,
            [options.now(), tenant.id]
          );
          if (suspended.rowCount) {
            result.ditangguhkan++;
            result.detail.push(
              `Sekolah ${tenant.nama} (${tenant.kode}) ditangguhkan otomatis (masa aktif ${tenant.aktif_sampai}).`
            );
            await postgres.query(
              `DELETE FROM saas_sesi WHERE scope='tenant' AND tenant_id=$1`,
              [tenant.id]
            );
            notifications.push({
              tenant_id: tenant.id, phone: tenant.telp, jenis: 'suspend',
              message: `Masa aktif layanan ${tenant.nama} telah berakhir. Akun ditangguhkan sementara — silakan perpanjang melalui menu Info & Layanan.`
            });
          }
        }
      }
    });

    for (const notification of notifications) {
      const sent = await waSend(
        notification.phone, notification.message,
        { tenantId: notification.tenant_id, jenis: notification.jenis }
      );
      if (sent.ok) {
        result.notif++;
        if (notification.claim) {
          await postgres.query(
            `UPDATE saas_tagihan SET notif_h7=$1 WHERE id=$2 AND notif_h7=$3`,
            [options.now(), notification.invoice_id, notification.claim]
          );
        }
      } else {
        result.notifikasi_wa_belum_dikirim++;
        if (notification.claim) {
          await postgres.query(
            `UPDATE saas_tagihan SET notif_h7='' WHERE id=$1 AND notif_h7=$2`,
            [notification.invoice_id, notification.claim]
          );
        }
      }
    }

    await postgres.transaction(async () => {
      const summary = { ...result, detail: result.detail.slice(0, 20), oleh };
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES('cron_terakhir',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [options.now()]
      );
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES('cron_hasil',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [JSON.stringify(summary)]
      );
      if (result.dibuat || result.notif || result.notifikasi_wa_belum_dikirim || result.ditangguhkan) {
        await postgres.query(
          `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
           VALUES($1,'CRON TAGIHAN','penagihan',$2,$3)`,
          [clean(oleh),
            `Tagihan baru ${result.dibuat}; notifikasi terkirim ${result.notif}; WA belum dikirim ${result.notifikasi_wa_belum_dikirim}; ditangguhkan ${result.ditangguhkan}`,
            options.now()]
        );
      }
    });
    return result;
  }

  async function setSettings(values, {
    oleh = 'Super Admin', aksi = 'UBAH SETTING', modul = 'settings', detail = '', ip = ''
  } = {}) {
    const entries = Object.entries(values || {});
    if (!entries.length) return;
    const timestamp = options.now();
    await postgres.transaction(async () => {
      for (const [key, value] of entries) {
        await postgres.query(
          `INSERT INTO saas_settings(key,value) VALUES($1,$2)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
          [key, value === null || value === undefined ? '' : String(value)]
        );
      }
      if (entries.some(([key]) => ['logo', 'favicon', 'app_nama', 'app_subtitle', 'login_judul',
        'login_subjudul', 'login_deskripsi', 'login_footer', 'login_copyright', 'login_logo'].includes(key))) {
        await postgres.query(
          `INSERT INTO saas_settings(key,value) VALUES('branding_version',$1)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
          [Date.now().toString(36)]
        );
      }
      await postgres.query(
        'INSERT INTO saas_audit(oleh,aksi,modul,detail,ip,created_at) VALUES($1,$2,$3,$4,$5,$6)',
        [clean(oleh) || 'Super Admin', clean(aksi), clean(modul), clean(detail), clean(ip), timestamp]
      );
    });
  }

  async function assistantConfig() {
    const stored = await identity.settings();
    const envKey = clean(process.env.EDUPOIN_AI_API_KEY);
    const storedKey = clean(stored.edupoin_ai_api_key);
    const envFallbackKey = clean(process.env.EDUPOIN_AI_FALLBACK_API_KEY);
    const storedFallbackKey = clean(stored.edupoin_ai_fallback_api_key);
    return {
      apiKey: envKey || storedKey,
      envKeySet: Boolean(envKey),
      storedKeySet: Boolean(storedKey),
      apiKeySource: envKey ? 'environment' : (storedKey ? 'super_admin' : ''),
      baseUrl: clean(process.env.EDUPOIN_AI_BASE_URL || stored.edupoin_ai_base_url)
        || 'https://api.openai.com/v1',
      model: clean(process.env.EDUPOIN_AI_MODEL || stored.edupoin_ai_model) || 'gpt-4o-mini',
      fallbackApiKey: envFallbackKey || storedFallbackKey,
      fallbackEnvKeySet: Boolean(envFallbackKey),
      fallbackStoredKeySet: Boolean(storedFallbackKey),
      fallbackApiKeySource: envFallbackKey ? 'environment' : (storedFallbackKey ? 'super_admin' : ''),
      fallbackBaseUrl: clean(process.env.EDUPOIN_AI_FALLBACK_BASE_URL || stored.edupoin_ai_fallback_base_url)
        || 'https://api.groq.com/openai/v1',
      fallbackModel: clean(process.env.EDUPOIN_AI_FALLBACK_MODEL || stored.edupoin_ai_fallback_model)
        || 'llama-3.3-70b-versatile'
    };
  }

  async function recordAudit(oleh, aksi, modul, detail) {
    await postgres.withSchema('public', () => postgres.query(
      'INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at) VALUES($1,$2,$3,$4,$5)',
      [clean(oleh) || 'Super Admin', clean(aksi), clean(modul), clean(detail), options.now()]
    ));
  }

  async function menuDefault() {
    const values = await identity.settings();
    let rows = [];
    try {
      const parsed = JSON.parse(String(values.menu_default || '[]'));
      if (Array.isArray(parsed)) rows = parsed;
    } catch (error) {
      rows = [];
    }
    if (rows.length) {
      return rows.filter(row => row && row.key).map((row, index) => ({
        key: String(row.key),
        label: String(row.label || row.key),
        icon: String(row.icon || 'LayoutDashboard'),
        hidden: row.hidden ? 1 : 0,
        urutan: Number(row.urutan) || index + 1
      })).sort((left, right) => left.urutan - right.urutan);
    }
    return (options.dbm && Array.isArray(options.dbm.DEFAULT_NAV)
      ? options.dbm.DEFAULT_NAV : []).map((row, index) => ({
      key: row.key, label: row.label, icon: row.icon, hidden: 0, urutan: index + 1
    }));
  }

  async function saveMenuDefault(list, { terapkan = false, oleh = 'Super Admin' } = {}) {
    const rows = (Array.isArray(list) ? list : []).slice(0, 40).map((row, index) => ({
      key: clean(row && row.key),
      label: clean(row && row.label),
      icon: clean(row && row.icon) || 'LayoutDashboard',
      hidden: row && row.hidden ? 1 : 0,
      urutan: Number(row && row.urutan) || index + 1
    })).filter(row => row.key);
    const nav = {};
    rows.forEach((row, index) => {
      nav[row.key] = {
        label: row.label, hidden: row.hidden, order: row.urutan || index + 1
      };
    });
    let terpasang = 0;
    await postgres.transaction(async () => {
      await postgres.query(
        `INSERT INTO saas_settings(key,value) VALUES('menu_default',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [JSON.stringify(rows)]
      );
      if (terapkan) {
        const tenants = await postgres.query('SELECT id,kode FROM tenants ORDER BY id');
        for (const tenant of tenants.rows) {
          const schema = postgres.schemaForTenantId(tenant.id);
          await postgres.query(
            `INSERT INTO "${schema}"."settings"(key,value,tenant_kode)
             VALUES('nav_ui',$1,$2)
             ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
            [JSON.stringify(nav), tenant.kode || '']
          );
          terpasang++;
        }
      }
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'UBAH MENU DEFAULT','menu',$2,$3)`,
        [clean(oleh) || 'Super Admin',
          `${rows.length} menu${terpasang ? `; diterapkan ke ${terpasang} sekolah` : ''}`, options.now()]
      );
    });
    return { rows, terpasang };
  }

  async function auditList(filters = {}) {
    const values = [];
    const where = [];
    if (filters.modul) {
      values.push(clean(filters.modul));
      where.push(`modul=$${values.length}`);
    }
    if (filters.q) {
      values.push(`%${clean(filters.q).toLowerCase()}%`);
      const n = `$${values.length}`;
      where.push(`(lower(COALESCE(aksi,'')) LIKE ${n} OR lower(COALESCE(modul,'')) LIKE ${n}
        OR lower(COALESCE(detail,'')) LIKE ${n} OR lower(COALESCE(oleh,'')) LIKE ${n})`);
    }
    const limit = Math.min(1000, Math.max(20, Number(filters.limit) || 300));
    values.push(limit);
    const [rows, modules] = await Promise.all([
      postgres.withSchema('public', () => postgres.query(
        `SELECT * FROM saas_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY id DESC LIMIT $${values.length}`,
        values
      )),
      postgres.withSchema('public', () => postgres.query(
        'SELECT DISTINCT modul FROM saas_audit ORDER BY modul'
      ))
    ]);
    return { rows: rows.rows, modul: modules.rows.map(row => row.modul) };
  }

  async function tiketList(filters = {}) {
    const values = [];
    const where = [];
    if (filters.status && filters.status !== 'semua') {
      values.push(clean(filters.status));
      where.push(`k.status=$${values.length}`);
    }
    if (filters.tenant_id) {
      values.push(Number(filters.tenant_id));
      where.push(`k.tenant_id=$${values.length}`);
    }
    values.push(Math.min(300, Math.max(1, Number(filters.limit) || 300)));
    const result = await postgres.withSchema('public', () => postgres.query(
      `SELECT k.*,t.nama AS sekolah,t.kode,
        (SELECT COUNT(*) FROM saas_tiket_pesan m WHERE m.tiket_id=k.id) AS jumlah_pesan,
        (SELECT MAX(created_at) FROM saas_tiket_pesan m WHERE m.tiket_id=k.id) AS terakhir_pesan
       FROM saas_tiket k LEFT JOIN tenants t ON t.id=k.tenant_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY k.id DESC LIMIT $${values.length}`,
      values
    ));
    return result.rows;
  }

  async function tiketDetail(id) {
    const ticket = await postgres.withSchema('public', () => postgres.query(
      `SELECT k.*,t.nama AS sekolah,t.kode FROM saas_tiket k
       LEFT JOIN tenants t ON t.id=k.tenant_id WHERE k.id=$1`,
      [Number(id)]
    ));
    if (!ticket.rows[0]) return null;
    const messages = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_tiket_pesan WHERE tiket_id=$1 ORDER BY id',
      [Number(id)]
    ));
    return { ...ticket.rows[0], pesan: messages.rows };
  }

  async function tiketBuat({ tenant_id, judul, kategori, prioritas, pesan, oleh } = {}) {
    const title = clean(judul);
    if (!title) throw new Error('Judul tiket wajib diisi.');
    const tenantId = Number(tenant_id);
    if (!Number.isInteger(tenantId) || tenantId < 1 || !await identity.tenantById(tenantId)) {
      throw new Error('Sekolah tidak ditemukan.');
    }
    const sender = clean(oleh) || 'Sekolah';
    const timestamp = options.now();
    const result = await postgres.transaction(async () => {
      const inserted = await postgres.query(
        `INSERT INTO saas_tiket(
          tenant_id,judul,kategori,prioritas,status,oleh_nama,dibuat,diperbarui
        ) VALUES($1,$2,$3,$4,'baru',$5,$6,$6) RETURNING id`,
        [
          tenantId, title, ['umum', 'teknis', 'tagihan', 'fitur', 'data'].includes(clean(kategori))
            ? clean(kategori) : 'umum',
          ['rendah', 'normal', 'tinggi'].includes(clean(prioritas)) ? clean(prioritas) : 'normal',
          sender, timestamp
        ]
      );
      const ticketId = Number(inserted.rows[0].id);
      if (clean(pesan)) {
        await postgres.query(
          `INSERT INTO saas_tiket_pesan(tiket_id,dari,oleh,pesan,created_at)
           VALUES($1,'tenant',$2,$3,$4)`,
          [ticketId, sender, clean(pesan), timestamp]
        );
      }
      await postgres.query(
        `INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at)
         VALUES($1,'TIKET BARU','tiket',$2,$3)`,
        [sender, `#${ticketId} ${title}`, timestamp]
      );
      return ticketId;
    });
    return tiketDetail(result);
  }

  async function tiketBalas(id, { dari, oleh, pesan, status, tenant_id } = {}) {
    const sender = dari === 'super' ? 'super' : 'tenant';
    const timestamp = options.now();
    await postgres.transaction(async () => {
      const current = await postgres.query(
        'SELECT * FROM saas_tiket WHERE id=$1 FOR UPDATE', [Number(id)]
      );
      const ticket = current.rows[0];
      if (!ticket || (tenant_id && Number(ticket.tenant_id) !== Number(tenant_id))) {
        throw new Error('Tiket tidak ditemukan.');
      }
      const validStatus = ['baru', 'diproses', 'selesai', 'ditutup'].includes(clean(status));
      const nextStatus = validStatus ? clean(status)
        : (sender === 'super' && ticket.status === 'baru' ? 'diproses' : ticket.status);
      if (clean(pesan)) {
        await postgres.query(
          'INSERT INTO saas_tiket_pesan(tiket_id,dari,oleh,pesan,created_at) VALUES($1,$2,$3,$4,$5)',
          [ticket.id, sender, clean(oleh), clean(pesan), timestamp]
        );
      }
      await postgres.query(
        'UPDATE saas_tiket SET status=$1,diperbarui=$2 WHERE id=$3',
        [nextStatus, timestamp, ticket.id]
      );
      if (sender === 'super') {
        await postgres.query(
          'INSERT INTO saas_audit(oleh,aksi,modul,detail,created_at) VALUES($1,$2,$3,$4,$5)',
          [clean(oleh), 'BALAS TIKET', 'tiket', `#${ticket.id} ${ticket.judul} → ${nextStatus}`, timestamp]
        );
      }
    });
    return tiketDetail(Number(id));
  }

  async function pengumumanList({ aktifOnly } = {}) {
    const result = await postgres.withSchema('public', () => postgres.query(
      `SELECT * FROM saas_pengumuman ${aktifOnly ? `WHERE aktif=1
        AND (mulai IS NULL OR mulai='' OR mulai<=$1)
        AND (selesai IS NULL OR selesai='' OR selesai>=$1)` : ''}
       ORDER BY id DESC`,
      aktifOnly ? [options.today()] : []
    ));
    return result.rows;
  }

  async function pengumumanSave(data = {}) {
    const title = clean(data.judul);
    if (!title) throw new Error('Judul pengumuman wajib diisi.');
    const values = [
      title, clean(data.isi),
      ['info', 'peringatan', 'maintenance'].includes(data.tipe) ? data.tipe : 'info',
      data.aktif === false || data.aktif === 0 || data.aktif === '0' ? 0 : 1,
      clean(data.mulai), clean(data.selesai), options.now()
    ];
    let id;
    let created;
    if (data.id) {
      const result = await postgres.withSchema('public', () => postgres.query(
        `UPDATE saas_pengumuman SET judul=$1,isi=$2,tipe=$3,aktif=$4,mulai=$5,selesai=$6
         WHERE id=$7 RETURNING id`,
        [...values.slice(0, 6), Number(data.id)]
      ));
      if (!result.rows[0]) throw new Error('Pengumuman tidak ditemukan.');
      id = Number(result.rows[0].id);
      created = false;
    } else {
      const result = await postgres.withSchema('public', () => postgres.query(
        `INSERT INTO saas_pengumuman(judul,isi,tipe,aktif,mulai,selesai,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        values
      ));
      id = Number(result.rows[0].id);
      created = true;
    }
    return { id, created };
  }

  async function pengumumanDelete(id) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'DELETE FROM saas_pengumuman WHERE id=$1', [Number(id)]
    ));
    return result.rowCount;
  }

  async function panduanList(untuk) {
    const result = await postgres.withSchema('public', () => postgres.query(
      `SELECT * FROM saas_panduan ${untuk ? 'WHERE untuk=$1' : ''} ORDER BY urutan,id`,
      untuk ? [clean(untuk)] : []
    ));
    return result.rows;
  }

  async function panduanSave(data = {}) {
    const title = clean(data.judul);
    if (!title) throw new Error('Judul petunjuk wajib diisi.');
    const url = clean(data.url);
    if (url && !/^https?:\/\//i.test(url)) throw new Error('Tautan harus dimulai dengan https://');
    const values = [
      ['super', 'sekolah'].includes(clean(data.untuk)) ? clean(data.untuk) : 'sekolah',
      title,
      ['youtube', 'pdf', 'tautan', 'teks'].includes(clean(data.tipe) ) ? clean(data.tipe) : 'youtube',
      url, clean(data.deskripsi), Math.max(1, Number(data.urutan) || 1),
      data.aktif === false || data.aktif === 0 || data.aktif === '0' ? 0 : 1
    ];
    if (data.id) {
      const result = await postgres.withSchema('public', () => postgres.query(
        `UPDATE saas_panduan SET untuk=$1,judul=$2,tipe=$3,url=$4,deskripsi=$5,urutan=$6,aktif=$7
         WHERE id=$8 RETURNING id`,
        [...values, Number(data.id)]
      ));
      if (!result.rows[0]) throw new Error('Petunjuk tidak ditemukan.');
      return { id: Number(result.rows[0].id) };
    }
    const result = await postgres.withSchema('public', () => postgres.query(
      `INSERT INTO saas_panduan(untuk,judul,tipe,url,deskripsi,urutan,aktif,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [...values, options.now()]
    ));
    return { id: Number(result.rows[0].id) };
  }

  async function panduanDelete(id) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'DELETE FROM saas_panduan WHERE id=$1', [Number(id)]
    ));
    return result.rowCount;
  }

  async function tenantStats() {
    const [rows, billing, payments, tickets] = await Promise.all([
      identity.tenants(),
      postgres.withSchema('public', () => postgres.query(
        "SELECT COUNT(*) AS count,COALESCE(SUM(total),0) AS total FROM saas_tagihan WHERE status='menunggu'"
      )),
      postgres.withSchema('public', () => postgres.query(
        "SELECT COUNT(*) AS count FROM saas_pembayaran WHERE status='menunggu'"
      )),
      postgres.withSchema('public', () => postgres.query(
        "SELECT COUNT(*) AS count FROM saas_tiket WHERE status='baru'"
      ))
    ]);
    const validActive = rows.filter(row => row.status === 'aktif'
      && (number(row.lifetime) === 1 || !row.aktif_sampai || row.aktif_sampai >= options.today()));
    return {
      total: rows.length,
      aktif: validActive.length,
      trial: rows.filter(row => row.status === 'trial').length,
      ditangguhkan: rows.filter(row => row.status === 'ditangguhkan').length,
      terdaftar: rows.length,
      lifetime: rows.filter(row => number(row.lifetime) === 1).length,
      menunggu_verifikasi: number(payments.rows[0] && payments.rows[0].count),
      tiket_baru: number(tickets.rows[0] && tickets.rows[0].count),
      tagihan_terbuka: number(billing.rows[0] && billing.rows[0].count),
      nilai_tagihan: number(billing.rows[0] && billing.rows[0].total),
      siswa: 0
    };
  }

  async function studentCount(tenant) {
    const schema = `tenant_${Number(tenant.id)}`;
    const result = await postgres.withSchema(schema, () => postgres.query('SELECT COUNT(*) AS count FROM siswa'));
    return number(result.rows[0] && result.rows[0].count);
  }

  async function dashboard() {
    const [tenants, stats, packages, announcements, payments, tickets, audits, settings] = await Promise.all([
      tenantList(),
      tenantStats(),
      paketList({ aktifOnly: true }),
      postgres.withSchema('public', () => postgres.query(
        `SELECT * FROM saas_pengumuman
         WHERE aktif=1 AND (mulai IS NULL OR mulai='' OR mulai<=$1)
           AND (selesai IS NULL OR selesai='' OR selesai>=$1)
         ORDER BY id DESC LIMIT 3`,
        [options.today()]
      )),
      postgres.withSchema('public', () => postgres.query(
        `SELECT p.*,t.nama AS sekolah FROM saas_pembayaran p
         LEFT JOIN tenants t ON t.id=p.tenant_id
         WHERE p.status='menunggu' ORDER BY p.created_at DESC,p.id DESC LIMIT 5`
      )),
      postgres.withSchema('public', () => postgres.query(
        `SELECT k.*,t.nama AS sekolah FROM saas_tiket k
         LEFT JOIN tenants t ON t.id=k.tenant_id
         WHERE k.status='baru' ORDER BY k.dibuat DESC,k.id DESC LIMIT 5`
      )),
      postgres.withSchema('public', () => postgres.query(
        'SELECT * FROM saas_audit ORDER BY id DESC LIMIT 8'
      )),
      identity.settings()
    ]);
    const latest = tenants.slice(-5).reverse();
    const counts = [];
    for (const tenant of tenants) counts.push(await studentCount(tenant));
    stats.siswa = counts.reduce((total, count) => total + count, 0);
    let cronResult = {};
    try {
      cronResult = JSON.parse(settings.cron_hasil || '{}');
      if (!cronResult || typeof cronResult !== 'object' || Array.isArray(cronResult)) cronResult = {};
    } catch (error) {
      cronResult = {};
    }
    return {
      stats,
      terbaru: latest,
      pembayaran: payments.rows,
      tiket: tickets.rows,
      audit: audits.rows,
      cron: { terakhir: settings.cron_terakhir || '', hasil: cronResult },
      paket: packages,
      pengumuman: announcements.rows
    };
  }

  async function branding() {
    const settings = await identity.settings();
    const appName = settings.app_nama || 'SMART TATA TERTIB SISWA';
    const appSubtitle = settings.app_subtitle || 'Sistem Manajemen Kedisiplinan Siswa Multi Sekolah';
    return {
      app_nama: appName,
      app_subtitle: appSubtitle,
      logo: settings.logo || '',
      favicon: settings.favicon || '',
      layanan_nama: settings.layanan_nama || appName,
      domain: settings.domain_info || '',
      subdomain: settings.subdomain_info || '',
      server: settings.server_info || '',
      trial_hari: number(settings.trial_hari) || 7,
      maintenance: options.isOn(settings.maintenance_aktif),
      maintenance_pesan: settings.maintenance_pesan || '',
      pendaftaran_aktif: options.isOn(settings.pendaftaran_aktif),
      harga_bulanan: number(settings.harga_bulanan),
      harga_tahunan: number(settings.harga_tahunan),
      qris_img: settings.qris_img || '',
      rek_nama: settings.rek_nama || '',
      rek_nomor: settings.rek_nomor || '',
      instruksi: settings.instruksi_bayar || '',
      login_judul: settings.login_judul || appName,
      login_subjudul: settings.login_subjudul || appSubtitle,
      login_deskripsi: settings.login_deskripsi || '',
      login_footer: settings.login_footer || '',
      login_copyright: settings.login_copyright || '',
      login_logo: settings.login_logo || settings.logo || '',
      version: settings.branding_version || '1',
      recaptcha_site: settings.recaptcha_site || '',
      daftar_min_detik: Math.max(0, number(settings.daftar_min_detik)),
      daftar_limit_jam: Math.max(1, number(settings.daftar_limit_jam) || 5),
      daftar_limit_hari: Math.max(1, number(settings.daftar_limit_hari) || 20),
      daftar_otp_aktif: options.isOn(settings.daftar_otp_aktif)
    };
  }

  async function legal() {
    const values = await identity.settings();
    return {
      tos_judul: values.tos_judul || '',
      tos_isi: values.tos_isi || '',
      sla_judul: values.sla_judul || '',
      sla_isi: values.sla_isi || '',
      diperbarui: values.legal_updated || '',
      kontak: values.rek_nama || ''
    };
  }

  async function dumpControlPlane(redactSettings = rows => rows) {
    const excluded = new Set(['saas_sesi', 'saas_backup_log', 'saas_backup_snapshot']);
    return postgres.withSchema('public', async () => {
      const tables = await postgres.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`
      );
      const output = {};
      for (const { table_name: table } of tables.rows) {
        if (excluded.has(table)) continue;
        if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('Nama tabel control plane tidak valid.');
        output[table] = (await postgres.query(`SELECT * FROM "${table}"`)).rows;
      }
      if (Array.isArray(output.saas_settings)) {
        output.saas_settings = redactSettings('saas_settings', output.saas_settings);
      }
      return {
        app: 'tata-tertib-platform', versi: 1, dibuat: options.now ? options.now() : new Date().toISOString(),
        tabel: output
      };
    });
  }

  async function restoreControlPlane(payload, oleh = 'Super Admin', ip = '') {
    if (!payload || payload.app !== 'tata-tertib-platform'
      || !payload.tabel || typeof payload.tabel !== 'object' || Array.isArray(payload.tabel)) {
      throw new Error('Berkas bukan backup control plane platform ini.');
    }
    const excluded = new Set(['saas_sesi', 'saas_backup_log', 'saas_backup_snapshot']);
    const submitted = Object.keys(payload.tabel);
    let rowCount = 0;
    for (const table of submitted) {
      if (!/^[a-z][a-z0-9_]*$/.test(table) || excluded.has(table)) {
        throw new Error(`Tabel control plane tidak dapat dipulihkan: ${table}.`);
      }
      if (!Array.isArray(payload.tabel[table])) throw new Error(`Data tabel ${table} harus berupa daftar.`);
      rowCount += payload.tabel[table].length;
      if (payload.tabel[table].some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error(`Ada baris backup ${table} yang tidak valid.`);
      }
    }
    if (rowCount > 1_000_000) throw new Error('Backup melebihi batas 1.000.000 baris.');
    const snapshot = await dumpControlPlane();
    await postgres.withSchema('public', () => postgres.transaction(async () => {
      await postgres.query(
        `CREATE TABLE IF NOT EXISTS saas_backup_snapshot (
           id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
           created_at TEXT NOT NULL,
           payload JSONB NOT NULL
         )`
      );
      await postgres.query(
        'INSERT INTO saas_backup_snapshot(created_at,payload) VALUES($1,$2::jsonb)',
        [options.now ? options.now() : new Date().toISOString(), JSON.stringify(snapshot)]
      );
      await postgres.query(
        `DELETE FROM saas_backup_snapshot WHERE id NOT IN
         (SELECT id FROM saas_backup_snapshot ORDER BY id DESC LIMIT 3)`
      );
      const available = await postgres.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema='public' AND table_type='BASE TABLE'`
      );
      const availableTables = new Set(available.rows.map(row => row.table_name));
      const unknown = submitted.filter(table => !availableTables.has(table));
      if (unknown.length) throw new Error(`Tabel backup tidak ditemukan: ${unknown.slice(0, 5).join(', ')}.`);
      for (const table of submitted.slice().reverse()) {
        await postgres.query(`DELETE FROM "${table}"`);
      }
      for (const table of submitted) {
        const rows = payload.tabel[table];
        if (!rows.length) continue;
        const columnsResult = await postgres.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
          [table]
        );
        const columns = new Set(columnsResult.rows.map(row => row.column_name));
        for (const row of rows) {
          const entries = Object.entries(row).filter(([key, value]) => columns.has(key) && value !== undefined);
          if (!entries.length) throw new Error(`Baris backup ${table} tidak memiliki kolom yang dikenal.`);
          await postgres.query(
            `INSERT INTO "${table}" (${entries.map(([key]) => `"${key}"`).join(',')})
             VALUES (${entries.map((_, index) => `$${index + 1}`).join(',')})`,
            entries.map(([, value]) => value)
          );
        }
        if (columns.has('id')) {
          await postgres.query(
            `SELECT setval(pg_get_serial_sequence($1,'id'),COALESCE(MAX(id),1),COUNT(*)>0)
             FROM "${table}"`,
            [`public.${table}`]
          );
        }
      }
      await postgres.query('DELETE FROM saas_sesi');
    }));
    await recordAudit(oleh, 'RESTORE DATABASE', 'backup',
      `Control plane dipulihkan (${rowCount} baris); sesi platform dihapus`, ip);
    return { rowCount, snapshot: 'tersimpan' };
  }

  async function backupLogList(limit = 50) {
    const result = await postgres.withSchema('public', () => postgres.query(
      'SELECT * FROM saas_backup_log ORDER BY id DESC LIMIT $1',
      [Math.max(1, Math.min(200, Number(limit) || 50))]
    ));
    return result.rows;
  }

  async function backupLog(jenis, nama, ukuran, status, pesan, pemicu = 'manual', oleh = '') {
    const result = await postgres.withSchema('public', () => postgres.query(
      `INSERT INTO saas_backup_log(jenis,nama,ukuran,status,pesan,pemicu,oleh,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [clean(jenis), clean(nama), Math.max(0, Number(ukuran) || 0), clean(status),
        clean(pesan), clean(pemicu), clean(oleh),
        options.now ? options.now() : new Date().toISOString()]
    ));
    return result.rows[0];
  }

  async function databaseSizes() {
    return postgres.withSchema('public', async () => {
      const publicBytes = await postgres.query(
        `SELECT COALESCE(SUM(pg_total_relation_size(format('%I.%I',schemaname,tablename))),0) AS bytes
         FROM pg_catalog.pg_tables WHERE schemaname='public'`
      );
      const tenants = await identity.tenants();
      let tenantBytes = 0;
      const byTenant = {};
      for (const tenant of tenants) {
        const result = await postgres.query(
          `SELECT COALESCE(SUM(pg_total_relation_size(format('%I.%I',schemaname,tablename))),0) AS bytes
           FROM pg_catalog.pg_tables WHERE schemaname=$1`,
          [postgres.schemaForTenantId(tenant.id)]
        );
        const bytes = number(result.rows[0] && result.rows[0].bytes);
        tenantBytes += bytes;
        byTenant[tenant.id] = bytes;
      }
      return {
        platform: number(publicBytes.rows[0] && publicBytes.rows[0].bytes),
        tenants: tenantBytes, byTenant
      };
    });
  }

  return Object.freeze({
    settings: () => identity.settings(), legal,
    revokeTenantSessions: tenantId => identity.sessionDeleteTenant(tenantId),
    branding, paketList, tenantList, tenantDetail, tenantPublicInfo, tenantNameExists,
    tenantSignupDetails, tenantStats, dashboard,
    savePaket, deletePaket, togglePaket,
    updateTenant, setPortalSlug, createTenant, deleteTenantPermanent,
    setTenantStatus, extendTenant, setTenantDomain, checkTenantDomain,
    setTenantPassword, updateAdminSelf, adminProfile,
    tagihanList, pembayaranList, ensureTagihan, verifikasiPembayaran, tenantCan,
    subscriptionOverview, submitManualPayment, gatewayConfig, gatewayRow, gatewayMarkPaid,
    createGatewayPayment, gatewaySync, simulateGatewayPayment, gatewayCallback,
    kaseraEvents, kaseraHandleWebhook, waConfig, waSend, waLogList,
    runBillingCheck, setSettings, auditList, menuDefault, saveMenuDefault,
    tenantFeatureAllowed,
    recordAudit, assistantConfig, tiketList, tiketDetail, tiketBuat, tiketBalas, pengumumanList, pengumumanSave,
    pengumumanDelete, panduanList, panduanSave, panduanDelete,
    dumpControlPlane, restoreControlPlane, backupLogList, backupLog, databaseSizes
  });
}

module.exports = { createPostgresControlPlane };
