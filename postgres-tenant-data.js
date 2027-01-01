'use strict';

function createPostgresTenantData(postgres, identity, dbm, options = {}) {
  if (!postgres || typeof postgres.withSchema !== 'function'
    || !identity || typeof identity.recordTenantAudit !== 'function'
    || !dbm || !Array.isArray(dbm.DEFAULT_STATUS)) {
    throw new TypeError('Service data tenant PostgreSQL tidak lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const today = typeof options.today === 'function' ? options.today
    : typeof dbm.today === 'function' ? () => dbm.today()
      : () => String(now()).slice(0, 10);
  const hashPassword = options.hashPassword;
  const verifyPassword = options.verifyPassword;
  const normalizePhone = typeof options.normalizePhone === 'function'
    ? options.normalizePhone : value => clean(value);
  const settingKeys = () => new Set(
    typeof options.settingKeys === 'function' ? options.settingKeys() : options.settingKeys || []
  );
  const schemaOf = tenantId => postgres.schemaForTenantId(tenantId);
  const inTenant = (tenantId, fn) => postgres.withSchema(schemaOf(tenantId), fn);

  async function addTrashRecord(user, table, row, label) {
    if (!(dbm.TRASH_TABEL || []).includes(table) || !row || row.id === undefined) return null;
    const expires = new Date(Date.now() + (Number(dbm.TRASH_DAYS) || 30) * 86400000)
      .toISOString().slice(0, 10);
    const result = await postgres.query(
      `INSERT INTO trash(tabel,ref_id,label,data,extra,oleh,oleh_nama,deleted_at,expired_at)
       VALUES($1,$2,$3,$4,'',$5,$6,$7,$8) RETURNING id`,
      [table, row.id, String(label || '').slice(0, 160), JSON.stringify(row),
        user ? Number(user.id) : null, user ? clean(user.nama) : 'Sistem', now(), expires]
    );
    return Number(result.rows[0].id);
  }

  async function settings(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT key,value FROM settings');
      return {
        ...(dbm.SETTINGS_DEFAULT || {}),
        ...Object.fromEntries(result.rows.map(row => [row.key, row.value]))
      };
    });
  }

  function settingJson(value, fallback, label) {
    if (value === undefined || value === null || value === '') return fallback;
    if (value && typeof value === 'object') return value;
    try {
      return JSON.parse(String(value || ''));
    } catch (_error) {
      throw new Error(`${label} tidak valid.`);
    }
  }

  async function settingsView(tenantId) {
    const values = await settings(tenantId);
    const globalName = typeof options.globalAppName === 'function'
      ? clean(options.globalAppName()) : '';
    const output = { ...values, app_nama_global: globalName || values.app_nama_global || '' };
    if (output.app_nama_global && (output.app_nama_custom !== '1' || !output.app_nama)) {
      output.app_nama = output.app_nama_global;
    }
    const storage = await inTenant(tenantId, async () => {
      const [uploads, bytes] = await Promise.all([
        postgres.query('SELECT COUNT(*) AS count,COALESCE(SUM(ukuran),0) AS bytes FROM uploads'),
        postgres.query(
          `SELECT COALESCE(SUM(pg_total_relation_size(format('%I.%I',n.nspname,c.relname))),0) AS bytes
           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname=$1 AND c.relkind IN ('r','m')`,
          [schemaOf(tenantId)]
        )
      ]);
      const fileBytes = Number(uploads.rows[0].bytes) || 0;
      const dbBytes = Number(bytes.rows[0].bytes) || 0;
      const quotaMb = Math.max(50, Number(values.storage_quota_mb) || 5120);
      const quotaBytes = quotaMb * 1024 * 1024;
      const used = fileBytes + dbBytes;
      return {
        file_count: Number(uploads.rows[0].count) || 0, files_bytes: fileBytes,
        db_bytes: dbBytes, used_bytes: used, quota_bytes: quotaBytes,
        quota_mb: quotaMb, sisa_bytes: Math.max(0, quotaBytes - used),
        max_upload_kb: Math.max(64, Number(values.upload_max_kb) || 2048)
      };
    });
    const navSaved = parseJson(values.nav_ui, {});
    const nav = (dbm.DEFAULT_NAV || []).map((item, index) => {
      const saved = navSaved[item.key] || {};
      return {
        key: item.key, icon: item.icon,
        label: ['monitor_kbm', 'absensi_siswa', 'pengguna', 'asesmen_soal'].includes(item.key)
          ? item.label : saved.label || item.label,
        hidden: Boolean(saved.hidden),
        order: Number.isFinite(Number(saved.order)) ? Number(saved.order) : index
      };
    }).sort((a, b) => a.order - b.order);
    const formConfig = {
      tampilkan_judul: 0, wajib_keterangan: 0, tampilkan_bukti: 1,
      auto_tanggal: 1, tampilkan_jam: 1, judul_default: '',
      placeholder_keterangan: 'Tuliskan kronologi kejadian secara detail…',
      ...parseJson(values.form_config, {})
    };
    const responseSettings = {
      ...output,
      status_rules: parseJson(values.status_rules, dbm.DEFAULT_STATUS),
      dini: { hari: 14, siaga: 20, waspada: 40, aktif: 1, ...parseJson(values.dini_config, {}) },
      form_config: formConfig, nav,
      lokasi: parseJson(values.lokasi_list, dbm.LOKASI_DEFAULT || []),
      sanksi_rules: parseJson(values.sanksi_rules, dbm.SANKSI_DEFAULT || []),
      jurnal_config: {
        tampil_dashboard: 1, wajib_lokasi: 0, wajib_keterangan: 0, auto_poin: 1,
        ...parseJson(values.jurnal_config, {})
      }
    };
    return {
      ok: true, settings: responseSettings, nav,
      form: formConfig,
      rules: responseSettings.status_rules, dini: responseSettings.dini, storage
    };
  }

  async function addUpload(tenantId, user, source = {}) {
    const data = source && typeof source === 'object' ? source : {};
    const name = clean(data.filename || 'berkas').slice(0, 200);
    const url = String(data.url || '');
    if (!url) throw new Error('URL berkas wajib diisi.');
    if (url.length > 36 * 1024 * 1024) throw new Error('URL berkas terlalu besar.');
    const kind = ['bukti', 'logo', 'foto', 'lain', 'absensi'].includes(clean(data.jenis))
      ? clean(data.jenis) : 'bukti';
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `INSERT INTO uploads(filename,url,mime,ukuran,jenis,ref_tabel,ref_id,oleh,oleh_nama,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [name, url, clean(data.mime), Math.max(0, Number(data.ukuran) || 0), kind,
          data.ref_tabel ? clean(data.ref_tabel).slice(0, 40) : null,
          Number(data.ref_id) > 0 ? Number(data.ref_id) : null,
          user ? Number(user.id) || null : null, user ? clean(user.nama).slice(0, 120) : '', now()]
      );
      return Number(result.rows[0].id);
    });
  }

  async function uploadList(tenantId, filters = {}) {
    const where = [];
    const values = [];
    if (clean(filters.jenis)) {
      values.push(clean(filters.jenis));
      where.push(`jenis=$${values.length}`);
    }
    const query = clean(filters.q).toLowerCase();
    if (query) {
      values.push(`%${query}%`);
      where.push(`(lower(COALESCE(filename,'')) LIKE $${values.length}
        OR lower(COALESCE(oleh_nama,'')) LIKE $${values.length})`);
    }
    const limit = Math.max(1, Math.min(500, Number(filters.limit) || 500));
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT * FROM uploads ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY id DESC LIMIT ${limit}`,
        values
      );
      return result.rows;
    });
  }

  async function deleteUploads(tenantId, user, source, ip = '') {
    const ids = [...new Set([].concat(source || []).map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return { dihapus: 0, dibebaskan: 0 };
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const placeholders = ids.map((_id, index) => `$${index + 1}`).join(',');
      const rows = await postgres.query(
        `SELECT * FROM uploads WHERE id IN (${placeholders}) ORDER BY id`, ids
      );
      let freed = 0;
      for (const row of rows.rows) {
        freed += Number(row.ukuran) || 0;
        if (row.url) {
          await postgres.query("UPDATE kejadian SET bukti_url='' WHERE bukti_url=$1", [row.url]);
          if (row.ref_tabel === 'bk_layanan') {
            await postgres.query("UPDATE bk_layanan SET foto_url='' WHERE foto_url=$1", [row.url]);
          } else if (row.ref_tabel === 'absensi_guru') {
            await postgres.query("UPDATE absensi_guru SET foto_url='',foto_id=NULL WHERE foto_url=$1", [row.url]);
            await postgres.query("UPDATE absensi_guru_izin SET foto_url='' WHERE foto_url=$1", [row.url]);
          }
        }
      }
      await postgres.query(`DELETE FROM uploads WHERE id IN (${placeholders})`, ids);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'berkas',
        `Hapus ${rows.rows.length} berkas terunggah (${Math.round(freed / 1024)} KB)`, ip
      );
      return { dihapus: rows.rows.length, dibebaskan: freed };
    }));
  }

  async function saveSettings(tenantId, user, source, ip = '') {
    const data = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
    const updates = {};
    const allowedSettings = settingKeys();
    for (const [key, value] of Object.entries(data)) {
      if (allowedSettings.has(key)) updates[key] = value === null ? '' : String(value);
    }
    const bag = { ...data };
    const website = clean(bag.sekolah_website);
    if (bag.sekolah_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(bag.sekolah_email))) {
      throw new Error('Format email sekolah tidak valid.');
    }
    if (bag.sekolah_npsn && !/^\d{8}$/.test(clean(bag.sekolah_npsn))) {
      throw new Error('NPSN harus terdiri dari 8 digit angka.');
    }
    if (website && typeof options.isWebsite === 'function' && !options.isWebsite(website)) {
      throw new Error('Format website tidak valid — tulis tanpa https:// (contoh: www.sekolah.sch.id).');
    }
    if (bag.primary_color && !/^#[0-9a-fA-F]{6}$/.test(String(bag.primary_color))) {
      throw new Error('Warna primer harus format heksadesimal (#ea580c).');
    }
    if (bag.sekolah_website !== undefined && typeof options.normalizeWebsite === 'function') {
      updates.sekolah_website = options.normalizeWebsite(website);
    }
    if (bag.sekolah_bentuk !== undefined && (dbm.JENJANG || []).includes(clean(bag.sekolah_bentuk).toUpperCase())) {
      updates.jenjang_pendidikan = clean(bag.sekolah_bentuk).toUpperCase();
    }
    if (bag.app_nama !== undefined && typeof options.globalAppName === 'function') {
      const customName = clean(bag.app_nama);
      updates.app_nama_custom = customName && customName !== clean(options.globalAppName()) ? '1' : '';
    }
    if (bag.upload_max_kb !== undefined) {
      const kb = Math.round(Number(String(bag.upload_max_kb).replace(',', '.')) || 0);
      if (kb < 64 || kb > 25600) throw new Error('Batas unggah harus antara 64 KB dan 25.600 KB (25 MB).');
      updates.upload_max_kb = String(kb);
    }
    if (bag.upload_jpeg_quality !== undefined) {
      let quality = Number(String(bag.upload_jpeg_quality).replace(',', '.'));
      if (!Number.isFinite(quality) || quality <= 0) quality = 0.82;
      if (quality > 1) quality /= 100;
      quality = Math.max(0.4, Math.min(0.95, quality));
      updates.upload_jpeg_quality = String(Math.round(quality * 100) / 100);
    }
    if (bag.upload_max_side !== undefined) {
      const side = Math.round(Number(bag.upload_max_side) || 0);
      updates.upload_max_side = String(Math.max(320, Math.min(4000, side || 1600)));
    }
    if (bag.storage_quota_mb !== undefined) {
      const mb = Math.round(Number(bag.storage_quota_mb) || 0);
      if (mb < 50 || mb > 102400) throw new Error('Kuota penyimpanan harus antara 50 MB dan 102.400 MB.');
      updates.storage_quota_mb = String(mb);
    }
    if (bag.session_days !== undefined) {
      const days = Math.round(Number(bag.session_days) || 0);
      updates.session_days = String(Math.max(1, Math.min(365, days || 90)));
    }
    for (const [key, allowed, label] of [
      ['kop_sumber', ['auto', 'manual'], 'Sumber data kop'],
      ['kop_posisi', ['kiri', 'tengah', 'kanan'], 'Posisi logo kop'],
      ['kop_rapat', ['kiri', 'tengah', 'kanan'], 'Perataan teks kop'],
      ['kop_garis', ['single', 'double', 'none'], 'Gaya garis kop']
    ]) {
      if (bag[key] !== undefined && !allowed.includes(String(bag[key]))) throw new Error(`${label} tidak dikenal.`);
    }
    for (const key of ['kop_font', 'kop_font_besar', 'kop_tinggi_logo']) {
      if (bag[key] === undefined) continue;
      const value = Number(String(bag[key]).replace(',', '.'));
      if (!Number.isFinite(value) || value <= 0) throw new Error('Ukuran font/logo kop tidak valid.');
      updates[key] = String(value);
    }
    for (const key of ['kop_logo_w', 'kop_logo_h']) {
      if (bag[key] === undefined) continue;
      const raw = clean(bag[key]);
      if (!raw) { updates[key] = ''; continue; }
      const value = Math.round(Number(raw.replace(',', '.')));
      if (!Number.isFinite(value) || value < 16 || value > 400) {
        throw new Error('Ukuran logo kop harus antara 16 dan 400 piksel.');
      }
      updates[key] = String(value);
    }
    if (bag.kop_format !== undefined) {
      const format = settingJson(bag.kop_format, [], 'Pengaturan font per baris kop');
      if (!Array.isArray(format)) throw new Error('Pengaturan font per baris kop tidak valid.');
      updates.kop_format = JSON.stringify(format.slice(0, 12).map(item => ({
        size: Number(item && item.size) > 0 ? Math.min(36, Math.max(6, Number(item.size))) : null,
        bold: Boolean(item && (item.bold === true || Number(item.bold) === 1))
      })));
    }
    if (bag.status_rules) {
      const rules = settingJson(bag.status_rules, null, 'Ambang status poin');
      if (!Array.isArray(rules) || !rules.length) throw new Error('Ambang status poin tidak valid.');
      updates.status_rules = JSON.stringify(rules.map((rule, index) => ({
        key: rule.key || `lvl${index}`, label: String(rule.label || 'Status'),
        min: Number(rule.min) || 0,
        max: rule.max === null || rule.max === '' || rule.max === undefined ? null : Number(rule.max)
      })));
    }
    if (bag.dini_config) {
      const config = settingJson(bag.dini_config, {}, 'Pengaturan deteksi dini');
      updates.dini_config = JSON.stringify({
        hari: Math.max(1, Number(config.hari) || 14),
        siaga: Math.max(1, Number(config.siaga) || 20),
        waspada: Math.max(2, Number(config.waspada) || 40),
        aktif: config.aktif ? 1 : 0
      });
    }
    if (bag.form_config) {
      updates.form_config = JSON.stringify(settingJson(bag.form_config, {}, 'Pengaturan form kejadian'));
    }
    if (bag.lokasi_list !== undefined) {
      let locations = bag.lokasi_list;
      if (typeof locations === 'string') {
        try { locations = JSON.parse(locations); } catch (_error) { locations = bag.lokasi_list.split('\n'); }
      }
      if (!Array.isArray(locations)) throw new Error('Daftar lokasi tidak valid.');
      locations = [...new Set(locations.map(value => clean(value)).filter(Boolean))].slice(0, 40);
      if (!locations.length) throw new Error('Minimal satu lokasi harus diisi.');
      updates.lokasi_list = JSON.stringify(locations);
    }
    if (bag.sanksi_rules !== undefined) {
      const rules = settingJson(bag.sanksi_rules, null, 'Aturan sanksi');
      if (!Array.isArray(rules)) throw new Error('Aturan sanksi tidak valid.');
      const normalized = rules.map((rule, index) => ({
        id: String(rule.id || `s${index}`), min: Math.max(0, Number(rule.min) || 0),
        label: clean(rule.label) || `Sanksi ${index + 1}`,
        surat: ['sp1', 'sp2', 'sp3', 'panggilan'].includes(rule.surat) ? rule.surat : '',
        catatan: clean(rule.catatan)
      })).sort((a, b) => a.min - b.min);
      if (!normalized.length) throw new Error('Minimal satu aturan sanksi harus ada.');
      updates.sanksi_rules = JSON.stringify(normalized);
    }
    if (bag.jurnal_config) {
      const config = settingJson(bag.jurnal_config, {}, 'Pengaturan buku penghubung');
      updates.jurnal_config = JSON.stringify({
        tampil_dashboard: config.tampil_dashboard ? 1 : 0,
        wajib_lokasi: config.wajib_lokasi ? 1 : 0,
        wajib_keterangan: config.wajib_keterangan ? 1 : 0,
        auto_poin: config.auto_poin ? 1 : 0
      });
    }
    await inTenant(tenantId, () => postgres.transaction(async () => {
      const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      for (const [key, value] of Object.entries(updates)) {
        await postgres.query(
          `INSERT INTO settings(key,value,tenant_kode) VALUES($1,$2,$3)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
          [key, String(value), tenantCode.rows[0].tenant_kode]
        );
      }
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'pengaturan',
        'Memperbarui pengaturan aplikasi / identitas sekolah', ip
      );
    }));
    const result = await settingsView(tenantId);
    return {
      ok: true, storage: result.storage,
      settings: {
        ...result.settings, status_rules: result.rules, dini: result.dini,
        form_config: result.form, nav: result.nav, lokasi: result.settings.lokasi,
        sanksi_rules: result.settings.sanksi_rules,
        jurnal_config: result.settings.jurnal_config
      }
    };
  }

  async function saveNavigation(tenantId, user, source, ip = '') {
    const navigation = source && typeof source === 'object' ? source : {};
    const cleanNavigation = {};
    for (const item of dbm.DEFAULT_NAV || []) {
      const value = navigation[item.key] || {};
      cleanNavigation[item.key] = {
        label: clean(value.label) ? clean(value.label).slice(0, 40) : item.label,
        hidden: Boolean(value.hidden),
        order: Number.isFinite(Number(value.order)) ? Number(value.order) : 0
      };
    }
    await inTenant(tenantId, () => postgres.transaction(async () => {
      const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES('nav_ui',$1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [JSON.stringify(cleanNavigation), tenantCode.rows[0].tenant_kode]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'pengaturan', 'Mengubah tampilan & urutan menu', ip
      );
    }));
    const result = await settingsView(tenantId);
    return { ok: true, nav: result.nav };
  }

  async function setActiveYear(tenantId, user, id, ip = '') {
    const selectedId = Number(id);
    if (!Number.isSafeInteger(selectedId) || selectedId <= 0) {
      throw new Error('Tahun pelajaran tidak valid.');
    }
    const year = await resolveYear(tenantId, selectedId);
    if (!year.selected || Number(year.selected.id) !== selectedId) {
      const error = new Error('Tahun pelajaran tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    await inTenant(tenantId, () => postgres.transaction(async () => {
      const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES('ta_aktif',$1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(selectedId), tenantCode.rows[0].tenant_kode]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'pengaturan',
        `Mengubah tahun pelajaran aktif ke ${year.selected.nama}`, ip
      );
    }));
    return { ok: true };
  }

  async function yearList(tenantId) {
    const [rows, values] = await Promise.all([years(tenantId), settings(tenantId)]);
    const jenjang = clean(values.jenjang_pendidikan || values.sekolah_bentuk || 'SMK').toUpperCase();
    const mode = ['jenjang', 'romawi', 'angka', 'kelas', 'custom'].includes(values.tingkat_mode)
      ? values.tingkat_mode : 'jenjang';
    let custom = parseJson(values.tingkat_custom, null);
    if (!Array.isArray(custom)) custom = String(values.tingkat_custom || '').split(/\r?\n|\|/);
    custom = custom.map(value => clean(value)).filter(Boolean).slice(0, 12);
    const defaults = dbm.TINGKAT_PER_JENJANG[jenjang] || dbm.TINGKAT_PER_JENJANG.SMK || [];
    return {
      rows,
      tingkat: {
        jenjang, mode, kustom: custom,
        list: mode === 'custom' && custom.length ? custom : defaults.slice(),
        modes: ['jenjang', 'romawi', 'angka', 'kelas', 'custom']
      }
    };
  }

  function levelConfigOf(values = {}) {
    const jenjangValue = clean(values.jenjang_pendidikan || values.sekolah_bentuk || 'SMK').toUpperCase();
    const jenjang = (dbm.JENJANG || []).includes(jenjangValue) ? jenjangValue : 'SMK';
    const mode = ['jenjang', 'romawi', 'angka', 'kelas', 'custom'].includes(clean(values.tingkat_mode))
      ? clean(values.tingkat_mode) : 'jenjang';
    const kustom = typeof dbm.parseTingkatList === 'function'
      ? dbm.parseTingkatList(values.tingkat_custom)
      : parseLevelList(values.tingkat_custom);
    const defaults = [...((dbm.TINGKAT_PER_JENJANG || {})[jenjang]
      || (dbm.TINGKAT_PER_JENJANG || {}).SMK || [])];
    let list = defaults;
    if (mode === 'custom' && kustom.length) list = kustom;
    else if (mode !== 'jenjang') {
      list = defaults.map((level, index) => {
        const rank = typeof dbm.angkaTingkat === 'function' ? dbm.angkaTingkat(level) : 0;
        return typeof dbm.formatTingkat === 'function'
          ? dbm.formatTingkat(rank || index + 1, mode) : String(level);
      });
    }
    return { jenjang, mode, list, kustom, modes: dbm.TINGKAT_MODE || [] };
  }

  function parseLevelList(raw) {
    if (Array.isArray(raw)) return raw.map(clean).filter(Boolean).slice(0, 12);
    const text = clean(raw);
    if (!text) return [];
    const parsed = parseJson(text, null);
    const values = Array.isArray(parsed) ? parsed : text.split(/\r?\n|\|/);
    return values.map(clean).filter(Boolean).slice(0, 12);
  }

  async function levelSettings(tenantId) {
    const [values, classes, classCount] = await Promise.all([
      settings(tenantId),
      inTenant(tenantId, async () => postgres.query(
        `SELECT tingkat,COUNT(*) AS jumlah FROM kelas
         WHERE COALESCE(tingkat,'')<>'' GROUP BY tingkat ORDER BY MIN(urut),tingkat`
      )),
      inTenant(tenantId, async () => postgres.query('SELECT COUNT(*) AS jumlah FROM kelas'))
    ]);
    return {
      config: levelConfigOf(values),
      jenjang: (dbm.JENJANG || []).map(key => ({
        key, label: (dbm.JENJANG_LABEL || {})[key] || key
      })),
      modes: dbm.TINGKAT_MODE || [],
      per_jenjang: dbm.TINGKAT_PER_JENJANG || {},
      per_tingkat: Object.fromEntries(classes.rows.map(row => [row.tingkat, Number(row.jumlah)])),
      jumlah_kelas: Number(classCount.rows[0].jumlah) || 0
    };
  }

  async function remapLevelsInTransaction(tenantId, user, fromLevels, toLevels, ip) {
    const oldLevels = Array.isArray(fromLevels) ? fromLevels : [];
    const newLevels = Array.isArray(toLevels) ? toLevels : [];
    if (!oldLevels.length || !newLevels.length) return { diubah: 0, dilewati: 0, detail: [] };
    const result = await postgres.query(
      'SELECT id,nama,tingkat FROM kelas ORDER BY tahun_ajaran_id,urut,id'
    );
    const actual = [...new Set(result.rows.map(row => clean(row.tingkat)).filter(Boolean))];
    const detail = [];
    let changed = 0;
    let skipped = 0;
    for (const row of result.rows) {
      let index = oldLevels.findIndex(level =>
        clean(level).toLowerCase() === clean(row.tingkat).toLowerCase());
      if (index < 0) {
        index = actual.findIndex(level => level.toLowerCase() === clean(row.tingkat).toLowerCase());
      }
      if (index < 0 || index >= newLevels.length
        || String(newLevels[index]) === String(row.tingkat)) {
        skipped++;
        continue;
      }
      const nextLevel = String(newLevels[index]);
      const nextName = typeof dbm.gantiTingkatNama === 'function'
        ? dbm.gantiTingkatNama(row.nama, row.tingkat, nextLevel) : row.nama;
      await postgres.query('UPDATE kelas SET tingkat=$1,nama=$2 WHERE id=$3', [
        nextLevel, nextName, Number(row.id)
      ]);
      changed++;
      detail.push(`${row.nama} → ${nextName} (${nextLevel})`);
    }
    if (changed) {
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'kelas', `Format tingkat kelas diterapkan: ${changed} kelas diperbarui`, ip
      );
    }
    return { diubah: changed, dilewati: skipped, detail: detail.slice(0, 20) };
  }

  async function saveLevelSettings(tenantId, user, source = {}, apply = false, ip = '') {
    const data = source && typeof source === 'object' ? source : {};
    const beforeValues = await settings(tenantId);
    const before = levelConfigOf(beforeValues);
    const requestedJenjang = clean(data.jenjang).toUpperCase();
    const jenjang = (dbm.JENJANG || []).includes(requestedJenjang) ? requestedJenjang : before.jenjang;
    const requestedMode = clean(data.mode);
    const mode = ['jenjang', 'romawi', 'angka', 'kelas', 'custom'].includes(requestedMode)
      ? requestedMode : 'jenjang';
    const rawCustom = data.custom !== undefined ? data.custom : data.tingkat_custom;
    const kustom = typeof dbm.parseTingkatList === 'function'
      ? dbm.parseTingkatList(rawCustom) : parseLevelList(rawCustom);
    if (mode === 'custom' && !kustom.length) throw new Error('Mode kustom membutuhkan minimal satu nama tingkat.');
    if (mode === 'custom' && kustom.some(level => level.length > 30)) {
      throw new Error('Nama tingkat maksimal 30 karakter.');
    }
    const nextValues = {
      ...beforeValues,
      jenjang_pendidikan: jenjang, sekolah_bentuk: jenjang, tingkat_mode: mode,
      tingkat_custom: kustom.length ? JSON.stringify(kustom) : ''
    };
    const after = levelConfigOf(nextValues);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const code = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!code.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      for (const [key, value] of Object.entries({
        jenjang_pendidikan: jenjang, sekolah_bentuk: jenjang, tingkat_mode: mode,
        tingkat_custom: kustom.length ? JSON.stringify(kustom) : ''
      })) {
        await postgres.query(
          `INSERT INTO settings(key,value,tenant_kode) VALUES($1,$2,$3)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
          [key, value, code.rows[0].tenant_kode]
        );
      }
      const result = apply
        ? await remapLevelsInTransaction(tenantId, user, before.list, after.list, ip)
        : { diubah: 0, dilewati: 0, detail: [] };
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'pengaturan',
        `Jenjang ${jenjang} · format tingkat ${mode} (${after.list.join(' → ')})`
          + (apply ? ` · ${result.diubah} kelas disesuaikan` : ''),
        ip
      );
      return { config: after, hasil: result };
    }));
  }

  async function applyLevelSettings(tenantId, user, ip = '') {
    const config = levelConfigOf(await settings(tenantId));
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const old = await postgres.query(
        `SELECT tingkat,MIN(urut) AS urut FROM kelas
         WHERE COALESCE(tingkat,'')<>'' GROUP BY tingkat ORDER BY urut,tingkat`
      );
      const oldLevels = old.rows.map(row => row.tingkat);
      const result = await remapLevelsInTransaction(tenantId, user, oldLevels, config.list, ip);
      return { hasil: result, config };
    }));
  }

  async function yearImpactInSchema(yearId) {
    const students = await postgres.query(
      'SELECT id FROM siswa WHERE tahun_ajaran_id=$1 ORDER BY id', [yearId]
    );
    const studentIds = students.rows.map(row => Number(row.id));
    const count = async (table, where, values) => {
      const result = await postgres.query(`SELECT COUNT(*) AS jumlah FROM "${table}" WHERE ${where}`, values);
      return Number(result.rows[0].jumlah) || 0;
    };
    const byStudent = table => count(
      table, 'ta_id=$1 OR siswa_id=ANY($2::bigint[])', [yearId, studentIds]
    );
    const [studentCount, classCount, incidents, journals, followUps, classHistory, feedback, schedules, waLogs] =
      await Promise.all([
        count('siswa', 'tahun_ajaran_id=$1', [yearId]),
        count('kelas', 'tahun_ajaran_id=$1', [yearId]),
        byStudent('kejadian'),
        byStudent('jurnal'),
        byStudent('tindak_lanjut'),
        byStudent('siswa_kelas'),
        count('feedback', 'ta_id=$1', [yearId]),
        count('jadwal', 'ta_id=$1', [yearId]),
        count('wa_log', 'ta_id=$1', [yearId])
      ]);
    return {
      siswa: studentCount, kelas: classCount, kejadian: incidents, jurnal: journals,
      tindak_lanjut: followUps, siswa_kelas: classHistory, feedback, jadwal: schedules,
      wa_log: waLogs
    };
  }

  async function yearImpact(tenantId, id) {
    const yearId = Number(id);
    if (!Number.isSafeInteger(yearId) || yearId <= 0) {
      const error = new Error('Tahun pelajaran tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return inTenant(tenantId, async () => {
      const year = await postgres.query('SELECT * FROM tahun_ajaran WHERE id=$1', [yearId]);
      if (!year.rows.length) {
        const error = new Error('Tahun pelajaran tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const impact = await yearImpactInSchema(yearId);
      const total = Object.values(impact).reduce((sum, value) => sum + value, 0);
      const count = await postgres.query('SELECT COUNT(*) AS jumlah FROM tahun_ajaran');
      return {
        ta: year.rows[0], dampak: impact, total,
        bisa_hapus: Number(year.rows[0].aktif) !== 1 && Number(count.rows[0].jumlah) > 1
      };
    });
  }

  async function deleteYear(tenantId, user, id, options = {}, ip = '') {
    const yearId = Number(id);
    if (!Number.isSafeInteger(yearId) || yearId <= 0) {
      const error = new Error('Tahun pelajaran tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const yearResult = await postgres.query(
        'SELECT * FROM tahun_ajaran WHERE id=$1 FOR UPDATE', [yearId]
      );
      const year = yearResult.rows[0];
      if (!year) {
        const error = new Error('Tahun pelajaran tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      if (Number(year.aktif) === 1) {
        throw new Error(`Tahun pelajaran ${year.nama} sedang AKTIF dan tidak dapat dihapus. Aktifkan tahun pelajaran lain terlebih dahulu.`);
      }
      const yearsCount = await postgres.query('SELECT COUNT(*) AS jumlah FROM tahun_ajaran');
      if (Number(yearsCount.rows[0].jumlah) <= 1) {
        throw new Error('Tahun pelajaran terakhir tidak dapat dihapus — aplikasi membutuhkan minimal satu tahun pelajaran.');
      }
      const impact = await yearImpactInSchema(yearId);
      const totalData = Object.values(impact).reduce((sum, value) => sum + value, 0);
      if (totalData > 0 && !options.paksa) {
        const error = new Error(
          `Tahun pelajaran ${year.nama} masih memiliki ${totalData} baris data terkait. Centang "Hapus juga data terkait" untuk melanjutkan.`
        );
        error.dampak = impact;
        error.statusCode = 409;
        throw error;
      }
      const snapshot = totalData > 0 ? await dumpAll(tenantId) : null;
      if (snapshot) {
        await postgres.query(
          `CREATE TABLE IF NOT EXISTS tenant_backup_snapshot (
             id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
             created_at TEXT NOT NULL,
             payload JSONB NOT NULL
           )`
        );
        await postgres.query(
          'INSERT INTO tenant_backup_snapshot(created_at,payload) VALUES($1,$2::jsonb)',
          [now(), JSON.stringify(snapshot)]
        );
        await postgres.query(
          `DELETE FROM tenant_backup_snapshot WHERE id NOT IN
           (SELECT id FROM tenant_backup_snapshot ORDER BY id DESC LIMIT 3)`
        );
      }
      const students = await postgres.query(
        'SELECT id FROM siswa WHERE tahun_ajaran_id=$1', [yearId]
      );
      const studentIds = students.rows.map(row => Number(row.id));
      const schedules = await postgres.query('SELECT id FROM jadwal WHERE ta_id=$1', [yearId]);
      const scheduleIds = schedules.rows.map(row => Number(row.id));
      const sessions = await postgres.query(
        'SELECT id FROM absensi_sesi WHERE ta_id=$1 OR jadwal_id=ANY($2::bigint[])',
        [yearId, scheduleIds]
      );
      const sessionIds = sessions.rows.map(row => Number(row.id));
      let removed = 0;
      const remove = async (sql, values) => {
        const result = await postgres.query(sql, values);
        removed += Number(result.rowCount) || 0;
      };

      await remove(
        'DELETE FROM absensi_pencatat WHERE sesi_id=ANY($1::bigint[]) OR siswa_id=ANY($2::bigint[])',
        [sessionIds, studentIds]
      );
      await remove(
        'DELETE FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[]) OR siswa_id=ANY($2::bigint[])',
        [sessionIds, studentIds]
      );
      await remove('DELETE FROM absensi_sesi WHERE id=ANY($1::bigint[])', [sessionIds]);
      await remove(
        'DELETE FROM absensi_guru_abaikan WHERE jadwal_id=ANY($1::bigint[])', [scheduleIds]
      );
      await remove(
        'DELETE FROM absensi_guru_izin WHERE ta_id=$1 OR jadwal_id=ANY($2::bigint[])',
        [yearId, scheduleIds]
      );
      await remove(
        'DELETE FROM absensi_guru WHERE ta_id=$1 OR jadwal_id=ANY($2::bigint[])',
        [yearId, scheduleIds]
      );
      await remove('DELETE FROM jadwal_tukar WHERE ta_id=$1 OR jadwal_id=ANY($2::bigint[])', [yearId, scheduleIds]);
      await remove('DELETE FROM jadwal_kbm_nonaktif WHERE jadwal_id=ANY($1::bigint[])', [scheduleIds]);
      await remove('DELETE FROM jadwal_mapel_histori WHERE jadwal_id=ANY($1::bigint[])', [scheduleIds]);
      await remove('DELETE FROM jadwal_publik WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM jadwal_beban WHERE ta_id=$1', [yearId]);
      if (studentIds.length) {
        await remove('DELETE FROM kejadian WHERE siswa_id=ANY($1::bigint[])', [studentIds]);
        await remove('DELETE FROM jurnal WHERE siswa_id=ANY($1::bigint[])', [studentIds]);
        await remove('DELETE FROM tindak_lanjut WHERE siswa_id=ANY($1::bigint[])', [studentIds]);
        await remove('DELETE FROM siswa_kelas WHERE siswa_id=ANY($1::bigint[])', [studentIds]);
      }
      await remove('DELETE FROM kejadian WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM jurnal WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM tindak_lanjut WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM siswa_kelas WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM feedback WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM wa_log WHERE ta_id=$1', [yearId]);
      await remove('DELETE FROM jadwal WHERE ta_id=$1', [yearId]);
      const trashRows = await postgres.query(
        "SELECT id,data FROM trash WHERE tabel IN ('siswa','kelas')"
      );
      for (const row of trashRows.rows) {
        let data;
        try { data = JSON.parse(row.data); } catch (_error) { continue; }
        if (Number(data.tahun_ajaran_id) === yearId) {
          await remove('DELETE FROM trash WHERE id=$1', [row.id]);
        }
      }
      await remove('DELETE FROM siswa WHERE tahun_ajaran_id=$1', [yearId]);
      await remove('DELETE FROM kelas WHERE tahun_ajaran_id=$1', [yearId]);
      await remove('DELETE FROM tahun_ajaran WHERE id=$1', [yearId]);
      const activeYear = await postgres.query(
        'SELECT id FROM tahun_ajaran ORDER BY aktif DESC,id DESC LIMIT 1'
      );
      const tenantCode = await postgres.query(
        'SELECT tenant_kode FROM settings ORDER BY key LIMIT 1'
      );
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES('ta_aktif',$1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [activeYear.rows.length ? String(activeYear.rows[0].id) : '', tenantCode.rows[0].tenant_kode]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'pengaturan',
        `Hapus tahun pelajaran ${year.nama}` +
          (totalData ? ` beserta ${removed} baris data terkait` : '') +
          (snapshot ? ' · snapshot tersimpan' : ''),
        ip
      );
      return {
        nama: year.nama, hapus: removed, dampak: impact,
        snapshot: snapshot ? 'tersimpan' : '', totalData
      };
    }));
  }

  async function yearPromotionPreview(tenantId, fromId, toId) {
    return inTenant(tenantId, async () => {
      const sourceId = Number(fromId) || 0;
      const targetId = Number(toId) || null;
      if (!sourceId) throw new Error('Tahun pelajaran asal belum dipilih.');
      const [settingsRow, sourceYear, classes] = await Promise.all([
        settings(tenantId),
        postgres.query('SELECT id FROM tahun_ajaran WHERE id=$1', [sourceId]),
        postgres.query('SELECT id,nama,tingkat,urut FROM kelas WHERE tahun_ajaran_id=$1 ORDER BY urut,tingkat,nama', [sourceId])
      ]);
      if (!sourceYear.rows.length) {
        const error = new Error('Tahun pelajaran asal tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const levels = levelConfigOf(settingsRow).list;
      let naik = 0, lulus = 0, kelasBaru = 0, dilewati = 0;
      const plan = [];
      for (const row of classes.rows) {
        const index = levels.findIndex(level =>
          clean(level).toLowerCase() === clean(row.tingkat).toLowerCase());
        const count = await postgres.query(
          "SELECT COUNT(*) AS jumlah FROM siswa WHERE kelas_id=$1 AND status='aktif'", [Number(row.id)]
        );
        const students = Number(count.rows[0].jumlah) || 0;
        if (index < 0) {
          dilewati += students;
          plan.push({ kelas: row.nama, tingkat: row.tingkat, ke: '-', siswa: students, aksi: 'dilewati' });
        } else if (index === levels.length - 1) {
          lulus += students;
          plan.push({ kelas: row.nama, tingkat: row.tingkat, ke: 'Lulus / Nonaktif', siswa: students, aksi: 'lulus' });
        } else {
          naik += students;
          kelasBaru++;
          plan.push({ kelas: row.nama, tingkat: row.tingkat, ke: levels[index + 1], siswa: students, aksi: 'naik' });
        }
      }
      return { prevTaId: sourceId, newTaId: targetId, levels, naik, lulus, kelasBaru, dilewati, plan };
    });
  }

  async function runPromotionInTransaction(tenantId, user, sourceId, targetId, transferStudents, ip) {
    const fromId = Number(sourceId) || 0, toId = Number(targetId) || 0;
    if (!fromId || !toId || fromId === toId) throw new Error('Tahun pelajaran asal dan tujuan tidak valid.');
    const [fromYear, toYear] = await Promise.all([
      postgres.query('SELECT * FROM tahun_ajaran WHERE id=$1 FOR UPDATE', [fromId]),
      postgres.query('SELECT * FROM tahun_ajaran WHERE id=$1 FOR UPDATE', [toId])
    ]);
    if (!fromYear.rows.length || !toYear.rows.length) {
      const error = new Error('Tahun pelajaran asal atau tujuan tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    await postgres.query('UPDATE kelas SET tahun_ajaran_id=$1 WHERE tahun_ajaran_id IS NULL', [fromId]);
    const classes = await postgres.query(
      'SELECT * FROM kelas WHERE tahun_ajaran_id=$1 ORDER BY urut,tingkat,nama FOR UPDATE', [fromId]
    );
    const sourceClasses = classes.rows;
    const classIds = sourceClasses.map(row => Number(row.id));
    const activeStudents = classIds.length ? await postgres.query(
      "SELECT * FROM siswa WHERE kelas_id=ANY($1::bigint[]) AND status='aktif' ORDER BY id FOR UPDATE",
      [classIds]
    ) : { rows: [] };
    const studentByClass = new Map(sourceClasses.map(row => [Number(row.id), []]));
    for (const student of activeStudents.rows) {
      const list = studentByClass.get(Number(student.kelas_id));
      if (list) list.push(student);
    }
    const levels = levelConfigOf(await settings(tenantId)).list;
    const plans = [];
    for (const row of sourceClasses) {
      const index = levels.findIndex(level =>
        clean(level).toLowerCase() === clean(row.tingkat).toLowerCase());
      if (index < 0 || index === levels.length - 1) {
        plans.push({ source: row, index, students: studentByClass.get(Number(row.id)) || [], target: null });
        continue;
      }
      const nextLevel = levels[index + 1];
      const nextName = typeof dbm.gantiTingkatNama === 'function'
        ? dbm.gantiTingkatNama(row.nama, row.tingkat, nextLevel) : row.nama;
      const found = await postgres.query(
        `SELECT * FROM kelas WHERE tahun_ajaran_id=$1 AND lower(tingkat)=lower($2)
         AND lower(nama)=lower($3) LIMIT 1 FOR UPDATE`,
        [toId, nextLevel, nextName]
      );
      plans.push({
        source: row, index, nextLevel, nextName,
        students: studentByClass.get(Number(row.id)) || [],
        target: found.rows[0] || null
      });
    }
    const oldStudentIds = activeStudents.rows.map(row => Number(row.id));
    const history = oldStudentIds.length ? await postgres.query(
      'SELECT * FROM siswa_kelas WHERE siswa_id=ANY($1::bigint[]) AND ta_id=ANY($2::bigint[]) ORDER BY id',
      [oldStudentIds, [fromId, toId]]
    ) : { rows: [] };
    await postgres.query(
      `CREATE TABLE IF NOT EXISTS tenant_backup_snapshot (
         id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
         created_at TEXT NOT NULL,
         payload JSONB NOT NULL
       )`
    );
    const snapshot = {
      jenis: 'kenaikan-kelas', tenant_id: tenantId, dari: fromYear.rows[0], ke: toYear.rows[0],
      kelas: sourceClasses, siswa: activeStudents.rows, siswa_kelas: history.rows
    };
    await postgres.query(
      'INSERT INTO tenant_backup_snapshot(created_at,payload) VALUES($1,$2::jsonb)',
      [now(), JSON.stringify(snapshot)]
    );
    await postgres.query(
      `DELETE FROM tenant_backup_snapshot WHERE id NOT IN
       (SELECT id FROM tenant_backup_snapshot ORDER BY id DESC LIMIT 3)`
    );

    const summary = {
      prevTaId: fromId, newTaId: toId, ta: toYear.rows[0].nama,
      naik: 0, lulus: 0, kelasBaru: 0, dilewati: 0
    };
    for (const plan of plans) {
      if (plan.index < 0) {
        summary.dilewati++;
        continue;
      }
      if (plan.index === levels.length - 1) {
        if (!transferStudents) continue;
        for (const student of plan.students) {
          await postgres.query("UPDATE siswa SET status='lulus' WHERE id=$1", [Number(student.id)]);
          await postgres.query(
            `INSERT INTO siswa_kelas(siswa_id,kelas_id,ta_id,created_at) VALUES($1,$2,$3,$4)
             ON CONFLICT(siswa_id,ta_id) DO UPDATE SET kelas_id=EXCLUDED.kelas_id`,
            [Number(student.id), Number(plan.source.id), fromId, now()]
          );
          summary.lulus++;
        }
        continue;
      }
      let target = plan.target;
      if (!target) {
        const inserted = await postgres.query(
          `INSERT INTO kelas(nama,tingkat,jurusan,wali_id,urut,created_at,tahun_ajaran_id)
           VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [plan.nextName, plan.nextLevel, plan.source.jurusan || '',
            plan.source.wali_id || null, Number(plan.source.urut) || 0, now(), toId]
        );
        target = inserted.rows[0];
        summary.kelasBaru++;
      }
      if (!transferStudents) continue;
      for (const student of plan.students) {
        await postgres.query(
          `INSERT INTO siswa_kelas(siswa_id,kelas_id,ta_id,created_at) VALUES($1,$2,$3,$4)
           ON CONFLICT(siswa_id,ta_id) DO UPDATE SET kelas_id=EXCLUDED.kelas_id`,
          [Number(student.id), Number(plan.source.id), fromId, now()]
        );
        await postgres.query(
          "UPDATE siswa SET kelas_id=$1,status='aktif',tahun_ajaran_id=$2 WHERE id=$3",
          [Number(target.id), toId, Number(student.id)]
        );
        await postgres.query(
          `INSERT INTO siswa_kelas(siswa_id,kelas_id,ta_id,created_at) VALUES($1,$2,$3,$4)
           ON CONFLICT(siswa_id,ta_id) DO UPDATE SET kelas_id=EXCLUDED.kelas_id`,
          [Number(student.id), Number(target.id), toId, now()]
        );
        summary.naik++;
      }
    }
    await identity.recordTenantAudit(
      tenantId, user, 'KENAIKAN KELAS', 'siswa',
      `${toYear.rows[0].nama}: ${summary.naik} siswa naik tingkat, ${summary.lulus} siswa lulus, ${summary.kelasBaru} kelas baru`,
      ip || ''
    );
    return { ...summary, snapshot: 'tersimpan', belum_aktif: !transferStudents };
  }

  async function promoteYear(tenantId, user, fromId, toId, ip = '') {
    return inTenant(tenantId, () => postgres.transaction(async () =>
      runPromotionInTransaction(tenantId, user, fromId, toId, true, ip)));
  }

  async function saveYear(tenantId, user, data = {}, ip = '') {
    const name = clean(data.nama);
    if (!name) throw new Error('Nama tahun pelajaran wajib diisi.');
    const copy = data.salin_periodik === true || data.salin_periodik === 1
      || data.salin_periodik === '1' || data.salin_periodik === 'on';
    const start = clean(data.tanggal_mulai).slice(0, 10);
    const end = clean(data.tanggal_selesai).slice(0, 10);
    if (start && end && start >= end) {
      throw new Error('Tanggal selesai harus setelah tanggal mulai tahun pelajaran.');
    }
    if ((start && !/^\d{4}-\d{2}-\d{2}$/.test(start))
      || (end && !/^\d{4}-\d{2}-\d{2}$/.test(end))) {
      throw new Error('Format tanggal harus YYYY-MM-DD.');
    }
    const id = Number(data.id) || 0;
    const active = data.aktif === true || data.aktif === 1 || data.aktif === '1' || data.aktif === 'on';
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const existing = await postgres.query(
        `SELECT id,nama,tanggal_mulai,tanggal_selesai,aktif FROM tahun_ajaran
         WHERE id<>$1 ORDER BY id FOR UPDATE`, [id]
      );
      if (start && end) {
        const conflict = existing.rows.find(row =>
          row.tanggal_mulai && row.tanggal_selesai
          && !(String(row.tanggal_selesai) < start || String(row.tanggal_mulai) > end)
        );
        if (conflict) {
          throw new Error(`Rentang tanggal bertumpang tindih dengan tahun pelajaran ${conflict.nama}. Periksa kembali tanggal mulai & selesai.`);
        }
      }
      let yearId = id;
      let previousYearId = 0;
      let kenaikan = null;
      if (!id) {
        const previous = await postgres.query(
          'SELECT id FROM tahun_ajaran WHERE aktif=1 ORDER BY id DESC LIMIT 1 FOR UPDATE'
        );
        previousYearId = Number(previous.rows[0] && previous.rows[0].id) || 0;
      }
      if (id) {
        const current = await postgres.query('SELECT id FROM tahun_ajaran WHERE id=$1 FOR UPDATE', [id]);
        if (!current.rows.length) {
          const error = new Error('Tahun pelajaran tidak ditemukan.');
          error.statusCode = 404;
          throw error;
        }
        await postgres.query(
          `UPDATE tahun_ajaran SET nama=$1,tanggal_mulai=$2,tanggal_selesai=$3,aktif=$4 WHERE id=$5`,
          [name, start, end, active ? 1 : 0, id]
        );
      } else {
        const inserted = await postgres.query(
          `INSERT INTO tahun_ajaran(nama,tanggal_mulai,tanggal_selesai,aktif,created_at)
           VALUES($1,$2,$3,$4,$5) RETURNING id`,
          [name, start, end, active ? 1 : 0, now()]
        );
        yearId = Number(inserted.rows[0].id);
        if (copy && previousYearId && previousYearId !== yearId) {
          const copied = await runPromotionInTransaction(
            tenantId, user, previousYearId, yearId, active, ip
          );
          kenaikan = copied;
        }
      }
      if (active && yearId) {
        await postgres.query('UPDATE tahun_ajaran SET aktif=0 WHERE id<>$1', [yearId]);
        await postgres.query('UPDATE tahun_ajaran SET aktif=1 WHERE id=$1', [yearId]);
        const code = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
        if (!code.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
        await postgres.query(
          `INSERT INTO settings(key,value,tenant_kode) VALUES('ta_aktif',$1,$2)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
          [String(yearId), code.rows[0].tenant_kode]
        );
      } else if (!id) {
        const current = await postgres.query("SELECT value FROM settings WHERE key='ta_aktif'");
        if (!current.rows[0] || !current.rows[0].value) {
          const code = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
          if (!code.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
          await postgres.query(
            `INSERT INTO settings(key,value,tenant_kode) VALUES('ta_aktif',$1,$2)
             ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
            [String(yearId), code.rows[0].tenant_kode]
          );
        }
      }
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'pengaturan',
        `Menyimpan tahun pelajaran ${name}` + (copy ? ' (salin periodik + kenaikan kelas)' : ''),
        ip
      );
      const result = await postgres.query('SELECT * FROM tahun_ajaran ORDER BY id DESC');
      return { ok: true, rows: result.rows, id: yearId, kenaikan };
    }));
  }

  async function years(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT * FROM tahun_ajaran ORDER BY id DESC');
      return result.rows;
    });
  }

  async function resolveYear(tenantId, requested) {
    const [rows, values] = await Promise.all([years(tenantId), settings(tenantId)]);
    const requestedId = Number(requested) || 0;
    const activeSetting = Number(values.ta_aktif) || 0;
    const active = rows.find(row => Number(row.aktif) === 1);
    const selected = rows.find(row => Number(row.id) === requestedId)
      || rows.find(row => Number(row.id) === activeSetting)
      || active || rows[0] || null;
    return { rows, settings: values, active: active || selected, selected };
  }

  function parseJson(value, fallback) {
    try {
      const result = JSON.parse(String(value || ''));
      return result === null || result === undefined ? fallback : result;
    } catch (error) {
      return fallback;
    }
  }

  function statusRules(settingsRow) {
    const rules = parseJson(settingsRow.status_rules, null);
    return Array.isArray(rules) && rules.length ? rules : dbm.DEFAULT_STATUS;
  }

  function sanctions(settingsRow) {
    const rules = parseJson(settingsRow.sanksi_rules, null);
    return Array.isArray(rules) && rules.length ? rules : dbm.SANKSI_DEFAULT;
  }

  async function permissionsFor(tenantId, user) {
    const permissions = {};
    for (const feature of dbm.FEATURES) {
      permissions[feature.key] = { view: 0, write: 0, delete: 0 };
    }
    const roles = dbm.userRoleList(user);
    if (roles.includes('admin')) {
      for (const feature of dbm.FEATURES) {
        permissions[feature.key] = { view: 1, write: 1, delete: 1 };
      }
      return permissions;
    }
    if (!roles.length) return permissions;
    const placeholders = roles.map((_, index) => `$${index + 1}`).join(',');
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT feature,action,allowed FROM permissions WHERE role IN (${placeholders})`,
      roles
    ));
    for (const row of result.rows) {
      const feature = permissions[row.feature];
      if (feature && Object.hasOwn(feature, row.action) && Number(row.allowed) === 1) {
        feature[row.action] = 1;
      }
    }
    return permissions;
  }

  function navFor(settingsRow) {
    const saved = parseJson(settingsRow.nav_ui, {});
    return dbm.DEFAULT_NAV.map((item, index) => {
      const config = saved[item.key] || {};
      return {
        key: item.key, icon: item.icon,
        label: ['monitor_kbm', 'absensi_siswa', 'pengguna', 'asesmen_soal'].includes(item.key)
          ? item.label : config.label || item.label,
        hidden: !!config.hidden,
        order: Number.isFinite(Number(config.order)) ? Number(config.order) : index
      };
    }).sort((left, right) => left.order - right.order);
  }

  function bottomNavFor(user, permissions, navigation, settingsRow) {
    const stored = parseJson(settingsRow.bottom_nav, {});
    const roles = dbm.userRoleList(user);
    let keys = [];
    for (const role of roles) {
      const configured = Array.isArray(stored[role])
        ? stored[role] : (dbm.BOTTOM_NAV_DEFAULT[role] || []);
      if (configured.length) {
        keys = configured;
        break;
      }
    }
    if (!keys.length) {
      keys = Object.keys(permissions).filter(key => permissions[key].view).slice(0, 3);
    }
    const visible = new Map(navigation.filter(item => !item.hidden).map(item => [item.key, item]));
    return [...new Set(keys)].slice(0, dbm.BOTTOM_NAV_MAX)
      .filter(key => key !== 'jurnal' && permissions[key] && permissions[key].view && visible.has(key))
      .map(key => ({ key, label: visible.get(key).label, icon: visible.get(key).icon }));
  }

  async function bootstrap(tenantId, user) {
    const [values, year] = await Promise.all([
      settings(tenantId), resolveYear(tenantId)
    ]);
    const permissions = await permissionsFor(tenantId, user);
    const navigation = navFor(values);
    const roles = dbm.userRoleList(user);
    const canSeeAbsence = roles.some(role =>
      ['admin', 'kepala_sekolah', 'wakasek_kurikulum', 'kesiswaan'].includes(role)
    );
    const schedule = canSeeAbsence || !user ? null : await inTenant(tenantId, () =>
      postgres.query('SELECT 1 FROM jadwal WHERE guru_id=$1 LIMIT 1', [Number(user.id)])
    );
    const mode = ['jenjang', 'romawi', 'angka', 'kelas', 'custom'].includes(values.tingkat_mode)
      ? values.tingkat_mode : 'jenjang';
    let customLevels = parseJson(values.tingkat_custom, null);
    if (!Array.isArray(customLevels)) customLevels = String(values.tingkat_custom || '').split(/\r?\n|\|/);
    customLevels = customLevels.map(item => String(item || '').trim()).filter(Boolean).slice(0, 12);
    const jenjang = clean(values.jenjang_pendidikan || values.sekolah_bentuk || 'SMK').toUpperCase();
    const rules = statusRules(values);
    const lokasi = parseJson(values.lokasi_list, dbm.LOKASI_DEFAULT || []);
    const normalizedLocations = Array.isArray(lokasi) && lokasi.length
      ? lokasi.map(item => String(item).trim()).filter(Boolean)
      : [...(dbm.LOKASI_DEFAULT || [])];
    if (!normalizedLocations.some(item => item.toLowerCase() === 'lainnya')) normalizedLocations.push('Lainnya');
    return {
      settings: {
        ...values,
        status_rules: rules,
        dini: { hari: 14, siaga: 20, waspada: 40, aktif: 1, ...parseJson(values.dini_config, {}) },
        form_config: {
          tampilkan_judul: 0, wajib_keterangan: 0, tampilkan_bukti: 1, auto_tanggal: 1,
          tampilkan_jam: 1, judul_default: '',
          placeholder_keterangan: 'Tuliskan kronologi kejadian secara detail…',
          ...parseJson(values.form_config, {})
        },
        nav: navigation, lokasi: normalizedLocations,
        sanksi_rules: sanctions(values),
        jurnal_config: {
          tampil_dashboard: 1, wajib_lokasi: 0, wajib_keterangan: 0, auto_poin: 1,
          ...parseJson(values.jurnal_config, {})
        },
        tingkat: {
          jenjang, mode,
          list: mode === 'custom' && customLevels.length
            ? customLevels : (dbm.TINGKAT_PER_JENJANG[jenjang] || dbm.TINGKAT_PER_JENJANG.SMK).slice(),
          kustom: customLevels, modes: ['jenjang', 'romawi', 'angka', 'kelas', 'custom']
        }
      },
      permissions,
      bottom_nav: bottomNavFor(user, permissions, navigation, values),
      absensi_menu_visible: canSeeAbsence || !!(schedule && schedule.rows.length),
      tahun: year.rows,
      filters: { taId: year.selected ? Number(year.selected.id) : null, semester: '' }
    };
  }

  function decorateStudent(row, rules, sanctionRules) {
    const pel = Number(row.pel) || 0;
    const pres = Number(row.pres) || 0;
    const net = Math.max(0, pel - pres);
    const status = rules.find(rule =>
      net >= Number(rule.min || 0)
      && (rule.max === null || rule.max === undefined || net <= Number(rule.max))
    ) || rules[rules.length - 1];
    let sanction = null;
    for (const rule of sanctionRules) if (pel >= Number(rule.min || 0)) sanction = rule;
    if (sanction) {
      const next = sanctionRules.find(rule => Number(rule.min || 0) > pel) || null;
      sanction = { ...sanction, sisa: next ? Number(next.min) - pel : 0, berikutnya: next ? next.label : '' };
    }
    return {
      ...row, pel, pres, bersih: pres - pel, status, sanksi: sanction,
      kelas_label: row.kelas_nama || '-'
    };
  }

  async function master(tenantId) {
    const [{ rows: yearsList, active }, values, classes, categories, wali] = await Promise.all([
      resolveYear(tenantId), settings(tenantId),
      classesFor(tenantId), categoriesFor(tenantId), waliFor(tenantId)
    ]);
    const locations = parseJson(values.lokasi_list, dbm.LOKASI_DEFAULT || []);
    const lokasi = Array.isArray(locations) && locations.length
      ? locations.map(item => String(item).trim()).filter(Boolean)
      : [...(dbm.LOKASI_DEFAULT || [])];
    if (!lokasi.some(item => item.toLowerCase() === 'lainnya')) lokasi.push('Lainnya');
    const jenjang = clean(values.jenjang_pendidikan || values.sekolah_bentuk || 'SMK').toUpperCase();
    const tingkatMode = ['jenjang', 'romawi', 'angka', 'kelas', 'custom'].includes(values.tingkat_mode)
      ? values.tingkat_mode : 'jenjang';
    let customLevels = parseJson(values.tingkat_custom, null);
    if (!Array.isArray(customLevels)) customLevels = String(values.tingkat_custom || '').split(/\r?\n|\|/);
    customLevels = customLevels.map(item => String(item || '').trim()).filter(Boolean).slice(0, 12);
    const defaultLevels = (dbm.TINGKAT_PER_JENJANG[jenjang] || dbm.TINGKAT_PER_JENJANG.SMK || []);
    const tingkat = {
      jenjang, mode: tingkatMode,
      list: tingkatMode === 'custom' && customLevels.length ? customLevels : defaultLevels.slice(),
      kustom: customLevels, modes: ['jenjang', 'romawi', 'angka', 'kelas', 'custom']
    };
    return {
      kelas: classes, kategori: categories, wali, tahun: yearsList,
      lokasi, sanksi: sanctions(values), tingkat,
      tl_jenis: dbm.TL_JENIS, tl_status: dbm.TL_STATUS,
      form_config: {
        tampilkan_judul: 0, wajib_keterangan: 0, tampilkan_bukti: 1, auto_tanggal: 1,
        tampilkan_jam: 1, judul_default: '', placeholder_keterangan: 'Tuliskan kronologi kejadian secara detail…',
        ...parseJson(values.form_config, {})
      },
      jurnal_config: {
        tampil_dashboard: 1, wajib_lokasi: 0, wajib_keterangan: 0, auto_poin: 1,
        ...parseJson(values.jurnal_config, {})
      },
      active_year: active
    };
  }

  async function classesFor(tenantId, requestedTa) {
    const year = await resolveYear(tenantId, requestedTa);
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT k.*,u.nama AS wali_nama,u.nip AS wali_nip,
           (SELECT COUNT(*) FROM siswa s WHERE s.kelas_id=k.id AND s.status='aktif') AS jumlah
         FROM kelas k LEFT JOIN users u ON u.id=k.wali_id
         WHERE $1::bigint IS NULL OR k.tahun_ajaran_id=$1 OR k.tahun_ajaran_id IS NULL
         ORDER BY k.urut,k.tingkat,k.nama`,
        [year.selected ? Number(year.selected.id) : null]
      );
      return result.rows;
    });
  }

  async function waliFor(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        "SELECT id,nama,nip,jabatan FROM users WHERE role='wali_kelas' AND aktif=1 ORDER BY nama"
      );
      return result.rows;
    });
  }

  async function categoriesFor(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT * FROM kategori ORDER BY jenis DESC,urut,poin,nama`
      );
      return result.rows;
    });
  }

  async function importCatalogs(tenantId) {
    const year = await resolveYear(tenantId);
    const [kelas, wali, kategori, tingkat, siswa] = await Promise.all([
      classesFor(tenantId, year.selected && year.selected.id),
      waliFor(tenantId),
      categoriesFor(tenantId),
      yearList(tenantId).then(result => result.tingkat.list),
      inTenant(tenantId, async () => {
        const result = await postgres.query(
          'SELECT id,nama,nis,nisn,kelas_id FROM siswa ORDER BY id'
        );
        return result.rows;
      })
    ]);
    return { kelas, wali, kategori, tingkat, siswa };
  }

  async function subjectImportCatalogs(tenantId) {
    return inTenant(tenantId, async () => {
      const [users, mapel] = await Promise.all([
        postgres.query('SELECT id,nama,username FROM users ORDER BY id'),
        postgres.query('SELECT id,kode,nama FROM mapel ORDER BY id')
      ]);
      return { users: users.rows, mapel: mapel.rows };
    });
  }

  async function subjectRows(tenantId, requestedYear) {
    const year = await resolveYear(tenantId, requestedYear);
    const yearId = year.selected ? Number(year.selected.id) : null;
    return inTenant(tenantId, async () => {
      const [subjects, teachers, assignments, schedules, rooms] = await Promise.all([
        postgres.query(
          `SELECT m.*,r.nama AS ruang_wajib_nama,r.aktif AS ruang_wajib_aktif
           FROM mapel m LEFT JOIN jadwal_ruang r ON r.id=m.ruang_id
           ORDER BY m.urut,m.nama`
        ),
        postgres.query(
          'SELECT id,nama,nip,username,role,roles,jabatan FROM users WHERE aktif=1 ORDER BY nama'
        ),
        postgres.query('SELECT mapel_id,guru_id FROM guru_mapel ORDER BY id'),
        postgres.query(
          `SELECT mapel_id,COUNT(*) AS jumlah FROM jadwal
           WHERE $1::bigint IS NULL OR ta_id=$1 GROUP BY mapel_id`, [yearId]
        ),
        postgres.query('SELECT * FROM jadwal_ruang ORDER BY aktif DESC,jenis,nama')
      ]);
      const guruById = new Map(teachers.rows.map(row => {
        const user = { ...row, roles: dbm.userRoleList(row) };
        return [Number(row.id), {
          id: Number(row.id), nama: row.nama, nip: row.nip || '',
          username: row.username, role: row.role, roles: user.roles,
          label: `${dbm.roleLabelOf(row)}${row.jabatan ? ` · ${row.jabatan}` : ''}`
        }];
      }));
      const teachersBySubject = new Map();
      for (const assignment of assignments.rows) {
        const teacher = guruById.get(Number(assignment.guru_id));
        if (!teacher) continue;
        const key = Number(assignment.mapel_id);
        if (!teachersBySubject.has(key)) teachersBySubject.set(key, []);
        teachersBySubject.get(key).push(teacher);
      }
      const usageBySubject = new Map(schedules.rows.map(row =>
        [Number(row.mapel_id), Number(row.jumlah) || 0]));
      return {
        rows: subjects.rows.map(row => {
          const guru = teachersBySubject.get(Number(row.id)) || [];
          return {
            ...row, id: Number(row.id), aktif: Number(row.aktif), urut: Number(row.urut) || 0,
            max_jam_hari: Number(row.max_jam_hari) || 0,
            ruang_id: Number(row.ruang_id) || null,
            guru, guru_ids: guru.map(item => item.id),
            dipakai: usageBySubject.get(Number(row.id)) || 0
          };
        }),
        guru: [...guruById.values()],
        ruang: rooms.rows.map(row => ({
          ...row, id: Number(row.id), kapasitas: Number(row.kapasitas) || 0,
          aktif: Number(row.aktif)
        }))
      };
    });
  }

  async function scheduleSettings(tenantId) {
    const year = await resolveYear(tenantId);
    const [values, subjects, classes] = await Promise.all([
      settings(tenantId),
      subjectRows(tenantId, year.selected && year.selected.id),
      classesFor(tenantId, year.selected && year.selected.id)
    ]);
    const clamp = (value, min, max, fallback) =>
      Math.max(min, Math.min(max, Number(value) || fallback));
    const parsedSessions = settingJson(values.jadwal_sesi, dbm.DEFAULT_SESI || [], 'Sesi jadwal');
    const sessions = dbm.normSesi(Array.isArray(parsedSessions) && parsedSessions.length
      ? parsedSessions : dbm.DEFAULT_SESI || []);
    const parsedSpecial = settingJson(values.jadwal_sesi_hari, {}, 'Sesi per hari');
    const special = {};
    if (parsedSpecial && typeof parsedSpecial === 'object' && !Array.isArray(parsedSpecial)) {
      for (const [key, value] of Object.entries(parsedSpecial)) {
        const day = Number(key);
        if (!Number.isInteger(day) || day < 0 || day > 6 || !Array.isArray(value) || !value.length) continue;
        special[day] = dbm.sesiBernomor(dbm.normSesi(value));
      }
    }
    const parsedDays = settingJson(values.jadwal_hari, dbm.DEFAULT_HARI || [], 'Hari jadwal');
    const days = (Array.isArray(parsedDays) && parsedDays.length ? parsedDays : dbm.DEFAULT_HARI || [])
      .map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
    const config = {
      sesi: dbm.sesiBernomor(sessions), sesiHari: special,
      hari: days.length ? [...new Set(days)] : [...(dbm.DEFAULT_HARI || [])],
      maxJam: clamp(values.jadwal_max_jam, 1, 15, 8),
      maxMapelJam: clamp(values.jadwal_max_mapel_jam, 1, 12, 2),
      maxGuruJam: clamp(values.jadwal_max_guru_jam, 1, 15, 8),
      publik: {
        token: String(values.jadwal_publik_token || ''),
        aktif: String(values.jadwal_publik_aktif || '0') === '1'
      },
      bukaMenit: clamp(values.absensi_buka_menit, 0, 240, 15),
      tutupMenit: clamp(values.absensi_tutup_menit, 0, 240, 15),
      toleransiTutup: clamp(values.absensi_toleransi_tutup, 0, 60, 0),
      jurnalMin: clamp(values.absensi_jurnal_min, 0, 500, 15),
      fotoWajib: String(values.absensi_foto_wajib || '1') === '1',
      fotoHari: clamp(values.absensi_foto_hari, 1, 3650, 90),
      siswaAktif: String(values.absensi_siswa_aktif || '1') === '1',
      siswaTutupMenit: clamp(values.absensi_siswa_tutup_menit, 0, 720, 120),
      autoAlpha: String(values.absensi_auto_alpha || '1') === '1',
      waAktif: String(values.absensi_wa_aktif || '0') === '1',
      waJam: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(values.absensi_wa_jam || '14:00'))
        ? String(values.absensi_wa_jam || '14:00') : '14:00',
      waTerakhir: String(values.absensi_wa_terakhir || ''),
      kepsekWa: String(values.kepsek_wa || ''),
      wakasekWa: String(values.wakasek_kur_wa || '')
    };
    return {
      config, hari_label: dbm.HARI_LABEL,
      mapel: subjects.rows,
      kelas: classes.map(row => ({
        id: Number(row.id), nama: row.nama, tingkat: row.tingkat,
        ta_id: Number(row.tahun_ajaran_id) || null
      })),
      guru: subjects.guru,
      absensi: {
        buka_menit: config.bukaMenit, tutup_menit: config.tutupMenit,
        toleransi_tutup: config.toleransiTutup, jurnal_min: config.jurnalMin,
        foto_wajib: config.fotoWajib ? 1 : 0, foto_hari: config.fotoHari,
        siswa_aktif: config.siswaAktif ? 1 : 0, siswa_tutup_menit: config.siswaTutupMenit,
        auto_alpha: config.autoAlpha ? 1 : 0
      },
      wa: {
        aktif: config.waAktif ? 1 : 0, jam: config.waJam,
        kepsek: config.kepsekWa, wakasek: config.wakasekWa
      },
      target: {
        aktif: String(values.target_jam_aktif || '1') !== '0',
        minggu: clamp(values.target_jam_minggu, 1, 80, 40)
      },
      gateway_aktif: String(values.wa_aktif || '0') === '1' && Boolean(values.wa_gateway_url),
      ta: year.selected ? Number(year.selected.id) : null
    };
  }

  async function saveScheduleSettings(tenantId, user, source = {}, ip = '') {
    const fail = message => Object.assign(new Error(message), { statusCode: 400 });
    const days = [...new Set((Array.isArray(source.hari) ? source.hari : [])
      .map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
    if (!days.length) throw fail('Pilih minimal satu hari pembelajaran aktif.');
    const maxHours = Math.round(Number(source.max_jam) || 0);
    if (maxHours < 1 || maxHours > 15) {
      throw fail('Jumlah jam pelajaran maksimal per hari harus antara 1 dan 15.');
    }
    const validateSessions = (raw, label) => {
      if (!Array.isArray(raw) || !raw.length) return { error: `Minimal satu ${label} jam pelajaran harus diatur.` };
      if (raw.length > 30) return { error: 'Jumlah sesi maksimal 30 baris.' };
      const rows = [];
      for (const item of raw) {
        const start = clean(item && item.mulai);
        const end = clean(item && item.selesai);
        const startMinute = dbm.jamMenit(start);
        const endMinute = dbm.jamMenit(end);
        const isBreak = item && (item.istirahat === 1 || item.istirahat === true || item.istirahat === '1');
        if (startMinute === null) return { error: `Jam mulai "${start}" tidak valid (format HH:MM).` };
        if (endMinute === null) return { error: `Jam selesai "${end}" tidak valid (format HH:MM).` };
        if (endMinute <= startMinute) return { error: `Jam selesai ${end} harus setelah jam mulai ${start}.` };
        rows.push({
          label: clean(item && item.label).slice(0, 30) || (isBreak ? 'Istirahat' : 'Jam'),
          mulai: start, selesai: end, istirahat: isBreak ? 1 : 0
        });
      }
      rows.sort((a, b) => dbm.jamMenit(a.mulai) - dbm.jamMenit(b.mulai));
      for (let index = 1; index < rows.length; index++) {
        if (dbm.jamMenit(rows[index].mulai) < dbm.jamMenit(rows[index - 1].selesai)) {
          return { error: `Sesi ${rows[index].label} (${rows[index].mulai}) bertumpang tindih dengan ${rows[index - 1].label} (…–${rows[index - 1].selesai}).` };
        }
      }
      const lessons = rows.filter(row => !row.istirahat).length;
      if (!lessons) return { error: 'Minimal satu sesi harus berupa jam pelajaran (bukan istirahat).' };
      if (lessons > maxHours) return { error: `Jumlah jam pelajaran (${lessons}) melebihi batas maksimal per hari (${maxHours}).` };
      return { sesi: rows };
    };
    const general = validateSessions(source.sesi, 'sesi');
    if (general.error) throw fail(general.error);
    const special = {};
    if (source.sesi_hari && typeof source.sesi_hari === 'object' && !Array.isArray(source.sesi_hari)) {
      for (const [key, value] of Object.entries(source.sesi_hari)) {
        const day = Number(key);
        if (!Number.isInteger(day) || day < 0 || day > 6) throw fail(`Hari "${key}" pada pengaturan sesi per hari tidak valid.`);
        if (!Array.isArray(value) || !value.length) continue;
        if (!days.includes(day)) {
          throw fail(`${dbm.HARI_LABEL[day]} bukan hari pembelajaran aktif, hapus pengaturan sesinya atau aktifkan harinya.`);
        }
        const result = validateSessions(value, `sesi ${dbm.HARI_LABEL[day]}`);
        if (result.error) throw fail(`${dbm.HARI_LABEL[day]}: ${result.error}`);
        special[day] = result.sesi;
      }
    }
    const maxSubjectHours = Math.round(Number(source.max_mapel_jam) || 0);
    const maxTeacherHours = Math.round(Number(source.max_guru_jam) || 0);
    if (maxSubjectHours < 1 || maxSubjectHours > 12) {
      throw fail('Batas jam mata pelajaran per hari harus antara 1 dan 12.');
    }
    if (maxTeacherHours < 1 || maxTeacherHours > 15) {
      throw fail('Batas jam mengajar guru per hari harus antara 1 dan 15.');
    }
    const absence = source.absensi || {};
    const clamp = (value, min, max, fallback) => {
      const number = Math.round(Number(value));
      return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
    };
    const wa = source.wa || {};
    const waHour = String(wa.jam || '14:00');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(waHour)) throw fail('Jam kirim rekap WhatsApp tidak valid (format HH:MM).');
    const phone = (value, label) => {
      const raw = clean(value);
      if (!raw) return '';
      const normalized = normalizePhone(raw);
      if (!normalized) throw fail(`Nomor WhatsApp ${label} tidak valid.`);
      return normalized;
    };
    const principalPhone = phone(wa.kepsek, 'Kepala Sekolah');
    const deputyPhone = phone(wa.wakasek, 'Wakasek Kurikulum');
    const targetInput = source.target_jam && typeof source.target_jam === 'object'
      ? source.target_jam : source;
    const targetActive = targetInput.aktif === undefined || targetInput.aktif === null || targetInput.aktif === ''
      ? null : (targetInput.aktif === true
        || ['1', 'true', 'on', 'ya'].includes(String(targetInput.aktif).toLowerCase()));
    const targetWeekly = targetInput.minggu === undefined || String(targetInput.minggu).trim() === ''
      ? null : Math.round(Number(targetInput.minggu));
    if (targetWeekly !== null && (!Number.isFinite(targetWeekly) || targetWeekly < 1 || targetWeekly > 80)) {
      throw fail('Target jam pelajaran per minggu harus antara 1 dan 80 jam.');
    }
    const entries = {
      jadwal_hari: JSON.stringify(days),
      jadwal_max_jam: String(maxHours),
      jadwal_sesi: JSON.stringify(general.sesi),
      jadwal_sesi_hari: JSON.stringify(special),
      jadwal_max_mapel_jam: String(maxSubjectHours),
      jadwal_max_guru_jam: String(maxTeacherHours),
      absensi_buka_menit: String(clamp(absence.buka_menit, 0, 240, 15)),
      absensi_tutup_menit: String(clamp(absence.tutup_menit, 0, 240, 15)),
      absensi_toleransi_tutup: String(clamp(absence.toleransi_tutup, 0, 60, 0)),
      absensi_jurnal_min: String(clamp(absence.jurnal_min, 0, 500, 15)),
      absensi_foto_wajib: absence.foto_wajib ? '1' : '0',
      absensi_foto_hari: String(clamp(absence.foto_hari, 1, 3650, 90)),
      absensi_siswa_aktif: absence.siswa_aktif ? '1' : '0',
      absensi_siswa_tutup_menit: String(clamp(absence.siswa_tutup_menit, 0, 720, 120)),
      absensi_auto_alpha: absence.auto_alpha === undefined || absence.auto_alpha ? '1' : '0',
      absensi_wa_aktif: wa.aktif ? '1' : '0',
      absensi_wa_jam: waHour,
      kepsek_wa: principalPhone,
      wakasek_kur_wa: deputyPhone
    };
    if (targetActive !== null) entries.target_jam_aktif = targetActive ? '1' : '0';
    if (targetWeekly !== null) entries.target_jam_minggu = String(targetWeekly);
    return inTenant(tenantId, async () => {
      await postgres.transaction(async () => {
        const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
        if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
        for (const [key, value] of Object.entries(entries)) {
          await postgres.query(
            `INSERT INTO settings(key,value,tenant_kode) VALUES($1,$2,$3)
             ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
            [key, value, tenantCode.rows[0].tenant_kode]
          );
        }
        const lessonCount = general.sesi.filter(row => !row.istirahat).length;
        await identity.recordTenantAudit(
          tenantId, user, 'UBAH', 'jadwal',
          `Pengaturan jadwal: ${days.length} hari aktif, ${lessonCount} jam/hari, ` +
          `${general.sesi.filter(row => row.istirahat).length} istirahat, toleransi kunci ` +
          `${entries.absensi_toleransi_tutup} menit`, ip
        );
      });
      return { ok: true, ...(await scheduleSettings(tenantId)) };
    });
  }

  async function scheduleMatrix(tenantId, requestedYear) {
    const year = await resolveYear(tenantId, requestedYear);
    if (!year.selected) {
      return {
        ta: null, ta_nama: '', tahun: year.rows, config: (await scheduleSettings(tenantId)).config,
        hari_label: dbm.HARI_LABEL, rows: [], kelas: [], guru: [], mapel: [], ruang: [],
        target: { aktif: true, minggu: 40, rows: [] },
        kalender: { total: 0, nonaktif: 0, rows: [] },
        publik: { token: '', aktif: false },
        ringkas: { slot: 0, kelas: 0, mapel: 0, bentrok: 0 }
      };
    }
    const taId = Number(year.selected.id);
    const settingsView = await scheduleSettings(tenantId);
    return inTenant(tenantId, async () => {
      const [classResult, scheduleResult, subjects, rooms, targetSettings, calendarResult, calendarCount] = await Promise.all([
        postgres.query(
          `SELECT k.id,k.nama,k.tingkat,k.urut,k.tahun_ajaran_id,k.target_jam,
             u.id AS wali_id,u.nama AS wali_nama,
             (SELECT COUNT(*) FROM siswa s WHERE s.kelas_id=k.id AND s.status='aktif') AS jumlah
           FROM kelas k LEFT JOIN users u ON u.id=k.wali_id
           WHERE k.tahun_ajaran_id=$1 OR k.tahun_ajaran_id IS NULL
           ORDER BY k.urut,k.tingkat,k.nama`, [taId]
        ),
        postgres.query(
          `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,
             u.nama AS guru_nama,u.nip AS guru_nip
           FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id
           LEFT JOIN users u ON u.id=j.guru_id
           WHERE j.ta_id=$1 ORDER BY j.hari,j.sesi,j.id`, [taId]
        ),
        postgres.query(
          `SELECT m.id,m.kode,m.nama,m.kelompok,m.aktif,m.urut,m.max_jam_hari,m.ruang_id,
             r.nama AS ruang_wajib_nama,r.aktif AS ruang_wajib_aktif,
             gm.guru_id,u.nama AS guru_nama,u.username AS guru_username
           FROM mapel m LEFT JOIN jadwal_ruang r ON r.id=m.ruang_id
           LEFT JOIN guru_mapel gm ON gm.mapel_id=m.id
           LEFT JOIN users u ON u.id=gm.guru_id
           WHERE m.aktif<>0 ORDER BY m.urut,m.nama,gm.id`
        ),
        postgres.query('SELECT * FROM jadwal_ruang ORDER BY aktif DESC,jenis,nama'),
        postgres.query(
          `SELECT key,value FROM settings WHERE key IN ('target_jam_aktif','target_jam_minggu')`
        ),
        postgres.query(
          `SELECT * FROM kalender_akademik WHERE ta_id=$1
           AND ($2::text='' OR tanggal >= $2)
           AND ($3::text='' OR tanggal <= $3)
           ORDER BY tanggal,id LIMIT 401`,
          [taId, year.selected.tanggal_mulai || '', year.selected.tanggal_selesai || '']
        ),
        postgres.query(        `SELECT COUNT(*) AS total,
           COUNT(*) FILTER (WHERE nonaktif=1) AS nonaktif
         FROM kalender_akademik WHERE ta_id=$1`, [taId])
      ]);
      const classMap = new Map(classResult.rows.map(row => [Number(row.id), row]));
      let classes = classResult.rows;
      if (!classes.length) {
        const allClasses = await postgres.query(
          `SELECT k.id,k.nama,k.tingkat,k.urut,k.tahun_ajaran_id,k.target_jam,
             u.id AS wali_id,u.nama AS wali_nama,
             (SELECT COUNT(*) FROM siswa s WHERE s.kelas_id=k.id AND s.status='aktif') AS jumlah
           FROM kelas k LEFT JOIN users u ON u.id=k.wali_id ORDER BY k.urut,k.tingkat,k.nama`
        );
        classes = allClasses.rows;
        classMap.clear();
        for (const row of classes) classMap.set(Number(row.id), row);
      }
      const subjectMap = new Map();
      const teacherMap = new Map();
      for (const item of subjects.rows) {
        const key = Number(item.id);
        if (!subjectMap.has(key)) {
          subjectMap.set(key, {
            id: key, kode: item.kode, nama: item.nama, kelompok: item.kelompok,
            aktif: Number(item.aktif), urut: Number(item.urut) || 0,
            max_jam_hari: Number(item.max_jam_hari) || 0,
            ruang_id: Number(item.ruang_id) || null,
            ruang_wajib_nama: item.ruang_wajib_nama,
            ruang_wajib_aktif: item.ruang_wajib_aktif,
            guru: [], guru_ids: [], guru_id: 0, guru_nama: ''
          });
        }
        if (item.guru_id !== null && item.guru_id !== undefined) {
          const subject = subjectMap.get(key);
          const teacherId = Number(item.guru_id);
          if (!subject.guru_ids.includes(teacherId)) {
            subject.guru.push({
              id: teacherId, nama: item.guru_nama, username: item.guru_username
            });
            subject.guru_ids.push(teacherId);
          }
        }
        if (item.guru_id !== null && item.guru_id !== undefined && !teacherMap.has(Number(item.guru_id))) {
          teacherMap.set(Number(item.guru_id), {
            id: Number(item.guru_id), nama: item.guru_nama, nip: '',
            username: item.guru_username, role: '', roles: [], label: ''
          });
        }
      }
      const teachersResult = await postgres.query(
        'SELECT id,nama,nip,username,role,roles,jabatan FROM users WHERE aktif=1 ORDER BY nama'
      );
      const teachers = teachersResult.rows.map(row => ({
        ...row, id: Number(row.id), nip: row.nip || '',
        roles: dbm.userRoleList(row),
        label: dbm.roleLabelOf(row) + (row.jabatan ? ` · ${row.jabatan}` : '')
      }));
      for (const subject of subjectMap.values()) {
        subject.guru_id = subject.guru.length ? subject.guru[0].id : 0;
        subject.guru_nama = subject.guru.length ? subject.guru[0].nama : '';
      }
      const parseIds = value => {
        try {
          const parsed = Array.isArray(value) ? value : JSON.parse(String(value || '[]'));
          return Array.isArray(parsed) ? [...new Set(parsed.map(Number).filter(Number.isSafeInteger))] : [];
        } catch (_error) { return []; }
      };
      const rows = scheduleResult.rows.map(row => {
        const ids = parseIds(row.kelas_ids);
        return {
          ...row, id: Number(row.id), ta_id: Number(row.ta_id),
          hari: Number(row.hari), sesi: Number(row.sesi),
          mapel_id: Number(row.mapel_id) || null, guru_id: Number(row.guru_id) || null,
          kelas_ids: ids,
          kelas: ids.map(id => classMap.get(id)).filter(Boolean)
            .map(item => ({ id: Number(item.id), nama: item.nama })),
          kelas_nama: ids.map(id => (classMap.get(id) || {}).nama).filter(Boolean).join(', '),
          merged: ids.length > 1
        };
      });
      const targetValues = Object.fromEntries(targetSettings.rows.map(row => [row.key, row.value]));
      const targetActive = String(targetValues.target_jam_aktif || '1') !== '0';
      const weeklyTarget = Math.max(1, Math.min(80, Number(targetValues.target_jam_minggu) || 40));
      const weeklyLoad = new Map();
      for (const row of rows) {
        for (const classId of row.kelas_ids) {
          weeklyLoad.set(classId, (weeklyLoad.get(classId) || 0) + 1);
        }
      }
      const targetRows = classes.map(row => {
        const classId = Number(row.id);
        const override = Number(row.target_jam) || 0;
        const target = override > 0 ? Math.max(1, Math.min(80, override)) : weeklyTarget;
        const load = weeklyLoad.get(classId) || 0;
        const difference = load - target;
        return {
          id: classId, nama: row.nama, tingkat: row.tingkat || '',
          target_jam: override, target, khusus: override > 0,
          terisi: load, selisih: difference,
          status: !targetActive ? 'nonaktif' : difference === 0 ? 'pas' : difference < 0 ? 'kurang' : 'lebih',
          aktif: targetActive
        };
      });
      const conflicts = new Set();
      const occupancy = new Set();
      for (const row of rows) {
        for (const classId of row.kelas_ids) {
          const key = `${row.hari}|${row.sesi}|${classId}`;
          if (occupancy.has(key)) conflicts.add(key);
          occupancy.add(key);
        }
        if (row.guru_id) {
          const key = `${row.hari}|${row.sesi}|g${row.guru_id}`;
          if (occupancy.has(key)) conflicts.add(key);
          occupancy.add(key);
        }
      }
      const calendar = calendarResult.rows.slice(0, 400);
      const targetByClass = new Map(targetRows.map(row => [Number(row.id), row]));
      const outputClasses = classes.map(row => {
        const target = targetByClass.get(Number(row.id)) || {};
        return {
          ...row,
          id: Number(row.id), wali_id: Number(row.wali_id) || null,
          tahun_ajaran_id: Number(row.tahun_ajaran_id) || null,
          target_jam: Number(row.target_jam) || 0,
          jumlah: Number(row.jumlah) || 0,
          terisi: target.terisi || 0, target: target.target || weeklyTarget,
          target_jam_minggu: target.target || weeklyTarget,
          selisih: target.selisih || 0, status_target: target.status || 'nonaktif',
          target_khusus: Number(row.target_jam) > 0
        };
      });
      return {
        ta: taId, ta_nama: year.selected.nama || '', tahun: year.rows,
        config: settingsView.config, hari_label: dbm.HARI_LABEL,
        rows, kelas: outputClasses, guru: teachers, mapel: [...subjectMap.values()],
        ruang: rooms.rows.map(row => ({
          ...row, id: Number(row.id), aktif: Number(row.aktif),
          kapasitas: Number(row.kapasitas) || 0
        })),
        target: { aktif: targetActive, minggu: weeklyTarget, rows: targetRows },
        kalender: {
          total: Number(calendarCount.rows[0].total) || 0,
          nonaktif: Number(calendarCount.rows[0].nonaktif) || 0,
          rows: calendar
        },
        publik: settingsView.config.publik,
        ringkas: {
          slot: rows.length, kelas: classes.length, mapel: subjectMap.size,
          bentrok: conflicts.size
        }
      };
    });
  }

  async function saveSubject(tenantId, user, source = {}, ip = '') {
    const id = Number(source.id) || 0;
    const name = clean(source.nama);
    const code = clean(source.kode).toUpperCase();
    const roomId = Number(source.ruang_id) || null;
    const maxDaily = Math.max(0, Math.min(12, Math.round(Number(source.max_jam_hari) || 0)));
    const active = source.aktif === false || source.aktif === 0 || source.aktif === '0' ? 0 : 1;
    const teacherIds = [...new Set((Array.isArray(source.guru_ids) ? source.guru_ids : [])
      .map(Number).filter(value => Number.isSafeInteger(value) && value > 0))];
    if (!name) throw Object.assign(new Error('Nama mata pelajaran wajib diisi.'), { statusCode: 400 });
    if (!code) throw Object.assign(new Error('Kode mata pelajaran wajib diisi.'), { statusCode: 400 });
    if (!/^[A-Z0-9._-]{2,12}$/.test(code)) {
      throw Object.assign(new Error('Kode mapel 2–12 karakter (huruf, angka, titik, garis).'), { statusCode: 400 });
    }

    return inTenant(tenantId, () => postgres.transaction(async () => {
      const duplicateCode = await postgres.query(
        'SELECT id FROM mapel WHERE upper(kode)=upper($1) AND id<>$2 LIMIT 1', [code, id]
      );
      const duplicateName = await postgres.query(
        'SELECT id FROM mapel WHERE lower(trim(nama))=lower(trim($1)) AND id<>$2 LIMIT 1', [name, id]
      );
      if (duplicateCode.rows.length) throw Object.assign(new Error(`Kode mapel ${code} sudah dipakai.`), { statusCode: 400 });
      if (duplicateName.rows.length) throw Object.assign(new Error('Nama mata pelajaran sudah dipakai.'), { statusCode: 400 });

      const current = id
        ? await postgres.query('SELECT * FROM mapel WHERE id=$1 FOR UPDATE', [id])
        : { rows: [] };
      if (id && !current.rows.length) throw Object.assign(new Error('Mata pelajaran tidak ditemukan.'), { statusCode: 404 });
      if (roomId) {
        const room = await postgres.query('SELECT id,nama,aktif FROM jadwal_ruang WHERE id=$1', [roomId]);
        if (!room.rows.length || Number(room.rows[0].aktif) !== 1) {
          throw Object.assign(new Error('Ruang wajib tidak ditemukan atau sedang nonaktif.'), { statusCode: 400 });
        }
      }
      const validTeachers = teacherIds.length
        ? await postgres.query('SELECT id FROM users WHERE aktif=1 AND id=ANY($1::bigint[])', [teacherIds])
        : { rows: [] };
      if (validTeachers.rows.length !== teacherIds.length) {
        throw Object.assign(new Error('Satu atau lebih guru pengampu tidak ditemukan atau tidak aktif.'), { statusCode: 400 });
      }
      if (id && teacherIds.length) {
        const assigned = await postgres.query(
          'SELECT DISTINCT guru_id FROM jadwal WHERE mapel_id=$1', [id]
        );
        if (assigned.rows.some(row => !teacherIds.includes(Number(row.guru_id)))) {
          throw Object.assign(new Error(
            'Perubahan guru pengampu tidak sesuai dengan slot jadwal yang sudah tersusun. Pindahkan slot terlebih dahulu.'
          ), { statusCode: 409 });
        }
      }
      if (id && roomId) {
        const room = await postgres.query('SELECT nama FROM jadwal_ruang WHERE id=$1', [roomId]);
        const conflict = await postgres.query(
          `SELECT 1 FROM jadwal a JOIN jadwal b
             ON b.ta_id=a.ta_id AND b.hari=a.hari AND b.sesi=a.sesi AND b.id<>a.id
           WHERE a.mapel_id=$1
             AND (b.mapel_id=$1 OR lower(trim(b.ruang))=lower(trim($2))) LIMIT 1`,
          [id, room.rows[0].nama]
        );
        if (conflict.rows.length) {
          throw Object.assign(new Error('Ruang wajib bertabrakan dengan slot jadwal yang sudah tersusun.'), { statusCode: 409 });
        }
      }

      let subjectId = id;
      if (id) {
        await postgres.query(
          `UPDATE mapel SET kode=$1,nama=$2,kelompok=$3,aktif=$4,max_jam_hari=$5,ruang_id=$6 WHERE id=$7`,
          [code, name, clean(source.kelompok).slice(0, 40), active, maxDaily, roomId, id]
        );
      } else {
        const order = await postgres.query('SELECT COALESCE(MAX(urut),0)+1 AS next FROM mapel');
        const inserted = await postgres.query(
          `INSERT INTO mapel(kode,nama,kelompok,aktif,urut,max_jam_hari,ruang_id,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [code, name, clean(source.kelompok).slice(0, 40), active, Number(order.rows[0].next) || 1,
            maxDaily, roomId, now()]
        );
        subjectId = Number(inserted.rows[0].id);
      }
      await postgres.query('DELETE FROM guru_mapel WHERE mapel_id=$1', [subjectId]);
      for (const teacherId of teacherIds) {
        await postgres.query(
          `INSERT INTO guru_mapel(guru_id,mapel_id,created_at) VALUES($1,$2,$3)
           ON CONFLICT(guru_id,mapel_id) DO NOTHING`,
          [teacherId, subjectId, now()]
        );
      }
      if (roomId) {
        const room = await postgres.query('SELECT nama FROM jadwal_ruang WHERE id=$1', [roomId]);
        await postgres.query('UPDATE jadwal SET ruang=$1 WHERE mapel_id=$2', [room.rows[0].nama, subjectId]);
      }
      await identity.recordTenantAudit(
        tenantId, user, id ? 'UBAH' : 'TAMBAH', 'jadwal',
        `${id ? 'Ubah' : 'Tambah'} mata pelajaran ${name}`, ip
      );
      return { ok: true, id: subjectId };
    }));
  }

  async function subjectDeleteImpact(tenantId, subjectId) {
    return inTenant(tenantId, async () => {
      const schedules = await postgres.query('SELECT id,ta_id FROM jadwal WHERE mapel_id=$1', [subjectId]);
      const scheduleIds = schedules.rows.map(row => Number(row.id));
      const sessions = await postgres.query(
        `SELECT id FROM absensi_sesi WHERE mapel_id=$1 OR jadwal_id=ANY($2::bigint[])`,
        [subjectId, scheduleIds]
      );
      const sessionIds = sessions.rows.map(row => Number(row.id));
      const [studentAttendance, teacherAttendance, teacherAssignments, pointRows] = await Promise.all([
        postgres.query('SELECT id FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[])', [sessionIds]),
        postgres.query('SELECT id FROM absensi_guru WHERE jadwal_id=ANY($1::bigint[])', [scheduleIds]),
        postgres.query('SELECT id FROM guru_mapel WHERE mapel_id=$1', [subjectId]),
        postgres.query(
          `SELECT id FROM kejadian WHERE sumber='absensi' AND ref_id IN
           (SELECT id FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[]))`,
          [sessionIds]
        )
      ]);
      return {
        slot: scheduleIds.length,
        ta: new Set(schedules.rows.map(row => Number(row.ta_id))).size,
        sesi: sessionIds.length,
        absensi_siswa: studentAttendance.rows.length,
        absensi_guru: teacherAttendance.rows.length,
        poin_otomatis: pointRows.rows.length,
        guru_pengampu: teacherAssignments.rows.length,
        scheduleIds, sessionIds,
        studentAttendanceIds: studentAttendance.rows.map(row => Number(row.id))
      };
    });
  }

  async function deleteSubject(tenantId, user, value, dryRun = false, ip = '') {
    const subjectId = Number(value) || 0;
    if (!subjectId) throw Object.assign(new Error('Mata pelajaran tidak dipilih.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const subject = await postgres.query('SELECT * FROM mapel WHERE id=$1 FOR UPDATE', [subjectId]);
      if (!subject.rows.length) throw Object.assign(new Error('Mata pelajaran tidak ditemukan.'), { statusCode: 404 });
      const impact = await subjectDeleteImpact(tenantId, subjectId);
      const publicImpact = {
        slot: impact.slot, ta: impact.ta, sesi: impact.sesi,
        absensi_siswa: impact.absensi_siswa, absensi_guru: impact.absensi_guru,
        poin_otomatis: impact.poin_otomatis, guru_pengampu: impact.guru_pengampu
      };
      const subjectLabel = `${clean(subject.rows[0].kode)} — ${clean(subject.rows[0].nama)}`;
      if (dryRun) return { ok: true, mapel: subjectLabel, ...publicImpact };

      await postgres.query(
        `DELETE FROM kejadian WHERE sumber='absensi' AND ref_id=ANY($1::bigint[])`,
        [impact.studentAttendanceIds]
      );
      await postgres.query(
        'DELETE FROM absensi_pencatat WHERE sesi_id=ANY($1::bigint[]) OR siswa_id IN ' +
        '(SELECT siswa_id FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[]))',
        [impact.sessionIds]
      );
      await postgres.query('DELETE FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[])', [impact.sessionIds]);
      await postgres.query('DELETE FROM absensi_sesi WHERE id=ANY($1::bigint[])', [impact.sessionIds]);
      await postgres.query('DELETE FROM absensi_guru_abaikan WHERE jadwal_id=ANY($1::bigint[])', [impact.scheduleIds]);
      await postgres.query('DELETE FROM absensi_guru_izin WHERE jadwal_id=ANY($1::bigint[])', [impact.scheduleIds]);
      await postgres.query('DELETE FROM absensi_guru WHERE jadwal_id=ANY($1::bigint[])', [impact.scheduleIds]);
      await postgres.query(
        'DELETE FROM jadwal_tukar WHERE mapel_id=$1 OR jadwal_id=ANY($2::bigint[])',
        [subjectId, impact.scheduleIds]
      );
      await postgres.query('DELETE FROM jadwal_kbm_nonaktif WHERE jadwal_id=ANY($1::bigint[])', [impact.scheduleIds]);
      await postgres.query(
        'DELETE FROM jadwal_mapel_histori WHERE mapel_id=$1 OR jadwal_id=ANY($2::bigint[])',
        [subjectId, impact.scheduleIds]
      );
      await postgres.query('DELETE FROM jadwal_beban WHERE mapel_id=$1', [subjectId]);
      await postgres.query('DELETE FROM jadwal WHERE id=ANY($1::bigint[])', [impact.scheduleIds]);
      await postgres.query('DELETE FROM guru_mapel WHERE mapel_id=$1', [subjectId]);
      await postgres.query('DELETE FROM mapel WHERE id=$1', [subjectId]);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'jadwal',
        `Hapus mata pelajaran ${clean(subject.rows[0].nama)} beserta ${impact.slot} slot jadwal`, ip
      );
      return { ok: true, mapel: subjectLabel, ...publicImpact };
    }));
  }

  async function importSubjects(tenantId, user, sourceRows, ip = '') {
    const rows = Array.isArray(sourceRows) ? sourceRows : [];
    if (!rows.length) throw Object.assign(new Error('Tidak ada baris untuk disimpan.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const existing = await postgres.query('SELECT id,kode,nama FROM mapel FOR UPDATE');
      const users = await postgres.query('SELECT id FROM users');
      const userIds = new Set(users.rows.map(row => Number(row.id)));
      const byCode = new Map(existing.rows.map(row => [clean(row.kode).toUpperCase(), Number(row.id)]));
      const byName = new Map(existing.rows.map(row => [clean(row.nama).toLowerCase(), Number(row.id)]));
      const allSchedules = await postgres.query('SELECT mapel_id,guru_id FROM jadwal');
      const scheduledTeachers = new Map();
      for (const row of allSchedules.rows) {
        const key = Number(row.mapel_id);
        if (!scheduledTeachers.has(key)) scheduledTeachers.set(key, new Set());
        scheduledTeachers.get(key).add(Number(row.guru_id));
      }
      for (const row of rows) {
        if (row.error) continue;
        const name = clean(row.nama);
        if (!name) continue;
        const code = clean(row.kode).toUpperCase().replace(/[^A-Z0-9._-]/g, '').slice(0, 12);
        const ids = [...new Set((Array.isArray(row.guru) ? row.guru : [])
          .map(item => Number(item && item.id !== undefined ? item.id : item))
          .filter(id => Number.isSafeInteger(id) && id > 0))];
        const id = (code && byCode.get(code)) || byName.get(name.toLowerCase());
        if (ids.some(teacherId => !userIds.has(teacherId))) {
          throw Object.assign(new Error(`Baris ${Number(row.baris) || '?'}: guru pengampu tidak ditemukan.`), { statusCode: 400 });
        }
        if (id && ids.length && [...(scheduledTeachers.get(id) || [])].some(teacherId => !ids.includes(teacherId))) {
          throw Object.assign(new Error(
            `Baris ${Number(row.baris) || '?'}: perubahan guru pengampu tidak sesuai dengan jadwal yang sudah tersusun. Pindahkan slot terlebih dahulu.`
          ), { statusCode: 409 });
        }
      }

      let inserted = 0, updated = 0;
      const maxOrder = await postgres.query('SELECT COALESCE(MAX(urut),0) AS value FROM mapel');
      let order = Number(maxOrder.rows[0].value) || 0;
      for (const row of rows) {
        if (row.error) continue;
        const name = clean(row.nama);
        if (!name) continue;
        let code = clean(row.kode).toUpperCase().replace(/[^A-Z0-9._-]/g, '').slice(0, 12);
        const group = clean(row.kelompok).slice(0, 40);
        const maxDaily = Math.max(0, Math.min(12, Math.round(Number(row.max_jam_hari) || 0)));
        const ids = [...new Set((Array.isArray(row.guru) ? row.guru : [])
          .map(item => Number(item && item.id !== undefined ? item.id : item))
          .filter(id => Number.isSafeInteger(id) && id > 0))];
        let id = (code && byCode.get(code)) || byName.get(name.toLowerCase());
        if (id) {
          if (!code) {
            const found = existing.rows.find(item => Number(item.id) === id);
            code = clean(found && found.kode);
          }
          await postgres.query(
            'UPDATE mapel SET kode=$1,nama=$2,kelompok=$3,max_jam_hari=$4 WHERE id=$5',
            [code, name, group, maxDaily, id]
          );
          updated++;
        } else {
          if (!code) code = name.slice(0, 5).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'MAP';
          const base = code;
          let suffix = 1;
          while (byCode.has(code)) code = `${base.slice(0, 9)}${++suffix}`;
          const result = await postgres.query(
            `INSERT INTO mapel(kode,nama,kelompok,aktif,urut,max_jam_hari,created_at)
             VALUES($1,$2,$3,1,$4,$5,$6) RETURNING id`,
            [code, name, group, ++order, maxDaily, now()]
          );
          id = Number(result.rows[0].id);
          byCode.set(code, id);
          byName.set(name.toLowerCase(), id);
          inserted++;
        }
        if (ids.length) {
          await postgres.query('DELETE FROM guru_mapel WHERE mapel_id=$1', [id]);
          for (const teacherId of ids) {
            await postgres.query(
              `INSERT INTO guru_mapel(guru_id,mapel_id,created_at) VALUES($1,$2,$3)
               ON CONFLICT(guru_id,mapel_id) DO NOTHING`,
              [teacherId, id, now()]
            );
          }
        }
      }
      await identity.recordTenantAudit(
        tenantId, user, 'IMPORT', 'jadwal',
        `Import mata pelajaran: ${inserted} baru, ${updated} diperbarui`, ip
      );
      return {
        ok: true, masuk: inserted, diperbarui: updated,
        pesan: `${inserted} mapel baru, ${updated} mapel diperbarui (guru pengampu ikut disimpan).`
      };
    }));
  }

  async function categories(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT k.*,(SELECT COUNT(*) FROM kejadian e WHERE e.kategori_id=k.id) AS dipakai
         FROM kategori k ORDER BY k.jenis DESC,k.urut,k.poin,k.nama`
      );
      return result.rows;
    });
  }

  async function students(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const values = year.settings;
    const args = [year.selected ? Number(year.selected.id) : null,
      ['ganjil', 'genap'].includes(filters.semester) ? filters.semester : null,
      filters.statusSiswa && filters.statusSiswa !== 'semua' ? String(filters.statusSiswa) : null];
    const where = ['($3::text IS NULL OR s.status=$3)'];
    if (filters.kelasId) {
      args.push(Number(filters.kelasId));
      where.push(`s.kelas_id=$${args.length}`);
    }
    const queryText = clean(filters.q).toLowerCase();
    if (queryText) {
      args.push(`%${queryText}%`);
      const position = args.length;
      where.push(`(lower(s.nama) LIKE $${position} OR lower(COALESCE(s.nis,'')) LIKE $${position}
        OR lower(COALESCE(s.nisn,'')) LIKE $${position} OR lower(COALESCE(k.nama,'')) LIKE $${position})`);
    }
    if (user.role === 'wali_kelas') {
      args.push(Number(user.id));
      where.push(`k.wali_id=$${args.length}`);
    }
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT s.*,s.status AS status_siswa,k.nama AS kelas_nama,k.tingkat,k.jurusan,u.nama AS wali_nama,
         COALESCE(points.pel,0) AS pel,COALESCE(points.pres,0) AS pres
       FROM siswa s
       LEFT JOIN kelas k ON k.id=s.kelas_id
       LEFT JOIN users u ON u.id=k.wali_id
       LEFT JOIN (
         SELECT siswa_id,
           SUM(poin) FILTER (WHERE jenis='pelanggaran') AS pel,
           SUM(poin) FILTER (WHERE jenis='prestasi') AS pres
         FROM kejadian
         WHERE ($1::bigint IS NULL OR ta_id=$1) AND ($2::text IS NULL OR semester=$2)
         GROUP BY siswa_id
       ) points ON points.siswa_id=s.id
       WHERE ${where.join(' AND ')}
       ORDER BY k.urut,k.nama,s.nama`,
      args
    ));
    const rules = statusRules(values);
    const sanctionRules = sanctions(values);
    let rows = result.rows.map(row => decorateStudent(row, rules, sanctionRules));
    if (filters.statusKey && filters.statusKey !== 'all') {
      rows = rows.filter(row => row.status && row.status.key === filters.statusKey);
    }
    const limit = Math.max(0, Math.min(1000, Number(filters.limit) || 0));
    if (limit) rows = rows.slice(Math.max(0, Number(filters.offset) || 0), (Number(filters.offset) || 0) + limit);
    return { rows, selectedYear: year.selected, years: year.rows };
  }

  async function reportRows(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const semester = ['ganjil', 'genap'].includes(filters.semester) ? filters.semester : '';
    const yearId = year.selected ? Number(year.selected.id) : null;
    const report = await students(tenantId, {
      ta: yearId, semester, kelasId: Number(filters.kelas) || null,
      q: clean(filters.q), statusKey: clean(filters.status) || 'all',
      statusSiswa: 'aktif'
    }, user);
    const args = [yearId, semester || null];
    const summaries = await inTenant(tenantId, async () => postgres.query(
      `SELECT e.siswa_id,e.jenis,
         string_agg(DISTINCT COALESCE(kat.nama,'-'), ',') AS kat
       FROM kejadian e LEFT JOIN kategori kat ON kat.id=e.kategori_id
       WHERE ($1::bigint IS NULL OR e.ta_id=$1) AND ($2::text IS NULL OR e.semester=$2)
       GROUP BY e.siswa_id,e.jenis`,
      args
    ));
    const byStudent = new Map();
    for (const summary of summaries.rows) {
      const item = byStudent.get(Number(summary.siswa_id)) || { pel: [], pres: [] };
      const categories = String(summary.kat || '').split(',').filter(Boolean);
      (summary.jenis === 'prestasi' ? item.pres : item.pel).push(...categories);
      byStudent.set(Number(summary.siswa_id), item);
    }
    return {
      filters: {
        taId: yearId,
        semester
      },
      rows: report.rows.map((student, index) => {
        const summary = byStudent.get(Number(student.id)) || { pel: [], pres: [] };
        const unique = values => [...new Set(values)];
        const description = [
          summary.pel.length ? `Pelanggaran: ${unique(summary.pel).join(', ')}` : '',
          summary.pres.length ? `Prestasi: ${unique(summary.pres).join(', ')}` : ''
        ].filter(Boolean).join(' | ') || 'Tidak ada catatan';
        return { ...student, no: index + 1, keterangan: description };
      }),
      rules: statusRules(year.settings)
    };
  }

  function hasRole(user, role) {
    return typeof dbm.userRoleList === 'function'
      ? dbm.userRoleList(user).includes(role) : user.role === role;
  }

  async function studentOptions(tenantId, filters = {}, user = {}) {
    const keyword = clean(filters.q).toLowerCase();
    const all = Boolean(filters.all);
    const args = [];
    const where = ["COALESCE(s.status,'aktif')='aktif'"];
    if (filters.kelasId) {
      args.push(Number(filters.kelasId));
      where.push(`s.kelas_id=$${args.length}`);
    }
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(lower(s.nama) LIKE $${args.length}
        OR lower(COALESCE(s.nis,'')) LIKE $${args.length}
        OR lower(COALESCE(s.nisn,'')) LIKE $${args.length}
        OR lower(COALESCE(k.nama,'')) LIKE $${args.length})`);
    }
    if (hasRole(user, 'wali_kelas') && !all) {
      args.push(Number(user.id));
      where.push(`k.wali_id=$${args.length}`);
    }
    const limit = Math.max(1, Math.min(1000, Number(filters.limit) || 600));
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT s.id,s.nama,s.nis,s.nisn,s.parent_phone,s.kelas_id,k.nama AS kelas_nama
       FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
       WHERE ${where.join(' AND ')}
       ORDER BY k.urut,k.nama,s.nama${all ? '' : ` LIMIT ${limit}`}`,
      args
    ));
    return { rows: result.rows, total: result.rows.length, q: keyword };
  }

  async function detection(tenantId, requestedYear, user = {}) {
    const year = await resolveYear(tenantId, requestedYear);
    const settingsRow = year.settings;
    const dini = {
      hari: 14, siaga: 20, waspada: 40, aktif: 1,
      ...parseJson(settingsRow.dini_config, {})
    };
    const yearId = year.selected ? Number(year.selected.id) : null;
    const studentsList = await students(tenantId, {
      ta: yearId, statusSiswa: 'aktif'
    }, user);
    const points = await inTenant(tenantId, () => postgres.query(
      `SELECT siswa_id,SUM(poin) AS poin,COUNT(*) AS jml,MAX(tanggal) AS terakhir
       FROM kejadian WHERE jenis='pelanggaran' AND ($1::bigint IS NULL OR ta_id=$1)
       GROUP BY siswa_id`,
      [yearId]
    ));
    const byStudent = new Map(points.rows.map(row => [Number(row.siswa_id), row]));
    const list = studentsList.rows.map(student => {
      const row = byStudent.get(Number(student.id));
      const pointsTotal = Number(row && row.poin) || 0;
      let level = '';
      if (['Waspada', 'Siaga', 'Kritis'].includes(student.status.label)) {
        level = student.status.label.toLowerCase();
      } else if (pointsTotal >= Number(dini.waspada)) {
        level = 'waspada';
      } else if (pointsTotal >= Number(dini.siaga)) {
        level = 'siaga';
      }
      return level ? {
        ...student, poinTa: pointsTotal, jmlTa: Number(row && row.jml) || 0,
        terakhir: row ? row.terakhir : null, level
      } : null;
    }).filter(Boolean).sort((left, right) => right.poinTa - left.poinTa);
    const args = [yearId];
    let scope = '';
    if (hasRole(user, 'wali_kelas')) {
      args.push(Number(user.id));
      scope = ` AND k.wali_id=$${args.length}`;
    }
    const history = await inTenant(tenantId, () => postgres.query(
      `SELECT e.*,s.nama AS siswa_nama,k.nama AS kelas_nama,kat.nama AS kategori_nama
       FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
       LEFT JOIN kelas k ON k.id=s.kelas_id LEFT JOIN kategori kat ON kat.id=e.kategori_id
       WHERE e.jenis='pelanggaran' AND e.ta_id IS NOT DISTINCT FROM $1::bigint${scope}
       ORDER BY e.tanggal DESC,e.id DESC LIMIT 100`,
      args
    ));
    return { dini, list, riwayat: history.rows, total: list.length, selectedYear: year.selected };
  }

  async function activityHistory(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const yearId = year.selected ? Number(year.selected.id) : null;
    const limit = Math.max(1, Math.min(500, Number(filters.limit) || 150));
    const args = [yearId, limit];
    let scope = '';
    if (hasRole(user, 'wali_kelas')) {
      args.splice(1, 0, Number(user.id));
      scope = ' AND k.wali_id=$2';
    }
    const limitParam = `$${args.length}`;
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT * FROM (
         SELECT j.id,'jurnal' AS sumber,j.tanggal,j.jam,j.jenis,j.poin,j.lokasi,j.keterangan,
           j.created_at,COALESCE(j.petugas,u.nama,'-') AS pelapor,
           COALESCE(j.petugas_role,u.role,'') AS pelapor_role,
           s.nama AS siswa_nama,s.id AS siswa_id,k.nama AS kelas_nama,kat.nama AS kategori_nama
         FROM jurnal j LEFT JOIN siswa s ON s.id=j.siswa_id
         LEFT JOIN kelas k ON k.id=s.kelas_id LEFT JOIN kategori kat ON kat.id=j.kategori_id
         LEFT JOIN users u ON u.id=j.petugas_id
         WHERE ($1::bigint IS NULL OR j.ta_id=$1)${scope}
         UNION ALL
         SELECT e.id,'kejadian' AS sumber,e.tanggal,COALESCE(e.jam,'') AS jam,e.jenis,e.poin,e.lokasi,e.keterangan,
           e.created_at,COALESCE(e.oleh_nama,u.nama,'-') AS pelapor,
           COALESCE(u.role,'') AS pelapor_role,
           s.nama AS siswa_nama,s.id AS siswa_id,k.nama AS kelas_nama,kat.nama AS kategori_nama
         FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
         LEFT JOIN kelas k ON k.id=s.kelas_id LEFT JOIN kategori kat ON kat.id=e.kategori_id
         LEFT JOIN users u ON u.id=e.oleh
         WHERE NOT EXISTS (SELECT 1 FROM jurnal jj WHERE jj.kejadian_id=e.id)
           AND ($1::bigint IS NULL OR e.ta_id=$1)${scope}
       ) activity
       ORDER BY created_at DESC,tanggal DESC,id DESC LIMIT ${limitParam}`,
      args
    ));
    return result.rows;
  }

  async function deleteActivityHistory(tenantId, user, items, permissions, ip = '') {
    const selected = (Array.isArray(items) ? items : [])
      .map(item => ({ source: clean(item.sumber), id: Number(item.id) }))
      .filter(item => Number.isSafeInteger(item.id) && item.id > 0
        && ['kejadian', 'jurnal'].includes(item.source));
    if (!selected.length) throw new Error('Pilih minimal satu riwayat terlebih dahulu.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      let deleted = 0;
      let denied = 0;
      for (const item of selected) {
        const canDelete = item.source === 'kejadian'
          ? Boolean(permissions && permissions.kejadian)
          : Boolean(permissions && permissions.jurnal);
        if (!canDelete) { denied++; continue; }
        const isIncident = item.source === 'kejadian';
        const result = await postgres.query(
          `SELECT row_data.*,s.nama AS siswa_nama,s.kelas_id
           FROM (SELECT * FROM ${isIncident ? 'kejadian' : 'jurnal'} WHERE id=$1) row_data
           LEFT JOIN siswa s ON s.id=row_data.siswa_id`,
          [item.id]
        );
        const row = result.rows[0];
        if (!row) continue;
        if (hasRole(user, 'wali_kelas') && row.kelas_id) {
          const owner = await postgres.query(
            'SELECT 1 FROM kelas WHERE id=$1 AND wali_id=$2',
            [Number(row.kelas_id), Number(user.id)]
          );
          if (!owner.rows.length) { denied++; continue; }
        }
        await addTrashRecord(user, item.source, row,
          `${row.siswa_nama || '-'} — ${row.judul || row.keterangan || item.source}`);
        const removed = await postgres.query(
          `DELETE FROM ${isIncident ? 'kejadian' : 'jurnal'} WHERE id=$1 RETURNING id`,
          [item.id]
        );
        deleted += removed.rows.length;
      }
      if (!deleted && denied) {
        throw Object.assign(new Error('Role Anda tidak berhak menghapus riwayat yang dipilih.'), { statusCode: 403 });
      }
      if (deleted) {
        await identity.recordTenantAudit(tenantId, user, 'HAPUS', 'riwayat',
          `Hapus ${deleted} riwayat aktivitas → Kotak Sampah`, ip);
      }
      return {
        ok: true, jumlah: deleted, ditolak: denied,
        pesan: `${deleted} riwayat dipindahkan ke Kotak Sampah${denied
          ? `, ${denied} dilewati (tidak berhak)` : ''}.`
      };
    }));
  }

  async function analytics(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const yearId = year.selected ? Number(year.selected.id) : null;
    const semester = ['ganjil', 'genap'].includes(filters.semester) ? filters.semester : null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.from || '')) ? filters.from : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.to || '')) ? filters.to : null;
    const args = [yearId, semester, from, to];
    let scope = '';
    if (hasRole(user, 'wali_kelas')) {
      args.push(Number(user.id));
      scope = ` AND k.wali_id=$${args.length}`;
    }
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT e.tanggal,e.jam,e.lokasi,e.poin,COALESCE(kat.nama,e.judul) AS kategori
       FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
       LEFT JOIN kelas k ON k.id=s.kelas_id LEFT JOIN kategori kat ON kat.id=e.kategori_id
       WHERE e.jenis='pelanggaran' AND ($1::bigint IS NULL OR e.ta_id=$1)
         AND ($2::text IS NULL OR e.semester=$2) AND ($3::text IS NULL OR e.tanggal >= $3)
         AND ($4::text IS NULL OR e.tanggal <= $4)${scope}`,
      args
    ));
    const rows = result.rows;
    const days = (dbm.HARI_LABEL || ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'])
      .map(label => ({ label, jml: 0, poin: 0 }));
    const byHour = {};
    const byLocation = {};
    const byCategory = {};
    for (const row of rows) {
      const date = String(row.tanggal || '').slice(0, 10);
      const dayNumber = /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? new Date(`${date}T00:00:00Z`).getUTCDay() : -1;
      if (dayNumber >= 0 && days[dayNumber]) {
        days[dayNumber].jml++;
        days[dayNumber].poin += Number(row.poin) || 0;
      }
      const hourText = String(row.jam || '').slice(0, 2);
      const hour = /^\d{2}$/.test(hourText) ? Number(hourText) : null;
      if (hour !== null) {
        byHour[hour] = byHour[hour] || { hour, jml: 0, poin: 0 };
        byHour[hour].jml++;
        byHour[hour].poin += Number(row.poin) || 0;
      }
      const location = String(row.lokasi || '').trim() || 'Tidak dicatat';
      byLocation[location] = byLocation[location] || { label: location, jml: 0, poin: 0 };
      byLocation[location].jml++;
      byLocation[location].poin += Number(row.poin) || 0;
      const category = row.kategori || 'Lainnya';
      byCategory[category] = byCategory[category] || { label: category, jml: 0, poin: 0 };
      byCategory[category].jml++;
      byCategory[category].poin += Number(row.poin) || 0;
    }
    const hours = [];
    for (let hour = 6; hour <= 18; hour++) {
      hours.push(byHour[hour] || { hour, jml: 0, poin: 0 });
    }
    const top = (list, count) => [...list]
      .sort((left, right) => right.jml - left.jml || right.poin - left.poin)
      .slice(0, count);
    const locations = Object.values(byLocation);
    return {
      total: rows.length, byDay: days, byHour: hours,
      byLokasi: top(locations, 8), perKategori: top(Object.values(byCategory), 8),
      jamRawan: top(hours.filter(row => row.jml), 3),
      hariRawan: top(days.filter(row => row.jml), 3),
      lokasiRawan: top(locations, 3),
      tanpaJam: rows.filter(row => !row.jam).length,
      tanpaLokasi: rows.filter(row => !String(row.lokasi || '').trim()).length,
      selectedYear: year.selected, semester: semester || ''
    };
  }

  async function disciplineCalendar(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const yearId = year.selected ? Number(year.selected.id) : null;
    const month = /^\d{4}-\d{2}$/.test(String(filters.bulan || ''))
      ? String(filters.bulan) : today().slice(0, 7);
    const [yearNumber, monthNumber] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = new Date(Date.UTC(yearNumber, monthNumber, 0)).toISOString().slice(0, 10);
    const args = [from, to, yearId,
      ['ganjil', 'genap'].includes(filters.semester) ? filters.semester : null,
      Number(filters.kelas) || null];
    let scope = '';
    if (hasRole(user, 'wali_kelas')) {
      args.push(Number(user.id));
      scope = ` AND k.wali_id=$${args.length}`;
    }
    const [events, classes] = await Promise.all([
      inTenant(tenantId, () => postgres.query(
        `SELECT e.id,e.tanggal,e.jenis,e.poin,e.judul,e.jam,e.lokasi,e.keterangan,
           s.id AS siswa_id,s.nama AS siswa_nama,k.nama AS kelas_nama
         FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
         LEFT JOIN kelas k ON k.id=s.kelas_id
         WHERE e.tanggal >= $1 AND e.tanggal <= $2
           AND ($3::bigint IS NULL OR e.ta_id=$3)
           AND ($4::text IS NULL OR e.semester=$4)
           AND ($5::bigint IS NULL OR s.kelas_id=$5)${scope}
         ORDER BY e.tanggal,e.jam,e.id`,
        args
      )),
      classesFor(tenantId, yearId)
    ]);
    const days = {};
    for (const row of events.rows) {
      const date = String(row.tanggal || '').slice(0, 10);
      const day = days[date] || (days[date] = {
        tanggal: date, pel: 0, pres: 0, poinPel: 0, poinPres: 0, jml: 0, items: []
      });
      if (row.jenis === 'prestasi') {
        day.pres++;
        day.poinPres += Number(row.poin) || 0;
      } else {
        day.pel++;
        day.poinPel += Number(row.poin) || 0;
      }
      day.jml++;
      if (day.items.length < 40) day.items.push(row);
    }
    const visibleClasses = hasRole(user, 'wali_kelas')
      ? classes.filter(row => Number(row.wali_id) === Number(user.id)) : classes;
    return {
      bulan: month, dari: from, sampai: to, days,
      ringkas: {
        hari: Object.keys(days).length,
        pelanggaran: events.rows.filter(row => row.jenis !== 'prestasi').length,
        prestasi: events.rows.filter(row => row.jenis === 'prestasi').length,
        poin: events.rows.reduce((sum, row) =>
          sum + (row.jenis === 'prestasi' ? 0 : Number(row.poin) || 0), 0)
      },
      maxPel: Math.max(0, ...Object.values(days).map(day => day.pel)),
      selectedYear: year.selected,
      kelas: visibleClasses.map(row => ({ id: Number(row.id), nama: row.nama }))
    };
  }

  async function setupChecklist(tenantId) {
    const [values, year] = await Promise.all([settings(tenantId), resolveYear(tenantId)]);
    const activeYear = year.selected && Number(year.selected.aktif) === 1 ? year.selected : null;
    const [counts, accounts] = await Promise.all([
      inTenant(tenantId, async () => postgres.query(
        `SELECT
          (SELECT COUNT(*) FROM siswa WHERE lower(COALESCE(status,'aktif'))='aktif') AS students,
          (SELECT COUNT(*) FROM kelas) AS classes,
          (SELECT COUNT(*) FROM kategori WHERE aktif=1) AS categories,
          (SELECT COUNT(*) FROM jadwal WHERE ta_id=$1) AS slots`,
        [activeYear ? Number(activeYear.id) : null]
      )),
      inTenant(tenantId, () => postgres.query('SELECT role,roles FROM users WHERE aktif=1'))
    ]);
    const schoolName = clean(values.sekolah_nama);
    const profileFields = [
      ['sekolah_nama', 'Nama sekolah'], ['sekolah_npsn', 'NPSN'],
      ['sekolah_bentuk', 'Bentuk pendidikan'], ['sekolah_status', 'Status sekolah'],
      ['print_tempat', 'Tempat pada tanggal cetak'], ['sekolah_telp', 'No. telepon'],
      ['sekolah_email', 'Email'], ['sekolah_website', 'Website'],
      ['sekolah_alamat', 'Alamat lengkap'], ['logo', 'Logo sekolah'],
      ['kepala_nama', 'Nama kepala sekolah'], ['kepala_nip', 'NIP kepala sekolah'],
      ['bendahara_nama', 'Nama bendahara'], ['bendahara_nip', 'NIP bendahara'],
      ['wakasek_jabatan', 'Jabatan wakasek'], ['wakasek_nama', 'Nama wakasek'],
      ['wakasek_nip', 'NIP wakasek']
    ];
    const missing = profileFields.filter(([key]) => !clean(values[key])).map(([, label]) => label);
    const number = key => Number(counts.rows[0][key]) || 0;
    const staff = accounts.rows.filter(account =>
      dbm.userRoleList(account).some(role => role !== 'admin')
    ).length;
    const stages = {
      profile: {
        complete: missing.length === 0,
        detail: missing.length ? `Belum lengkap: ${missing.join(', ')}.`
          : `Semua ${profileFields.length} field profil sekolah sudah dilengkapi (${schoolName}).`
      },
      year: {
        complete: !!activeYear,
        detail: activeYear ? `Tahun aktif: ${activeYear.nama}` : 'Belum ada tahun pelajaran aktif.'
      },
      classes: {
        complete: number('classes') > 0,
        detail: number('classes') ? `${number('classes')} kelas sudah dibuat.` : 'Belum ada kelas.'
      },
      staff: {
        complete: staff > 0,
        detail: staff ? `${staff} akun guru/pegawai aktif.`
          : 'Belum ada akun guru/pegawai selain administrator.'
      },
      students: {
        complete: number('students') > 0,
        detail: number('students') ? `${number('students')} siswa aktif terdaftar.` : 'Belum ada siswa aktif.'
      },
      categories: {
        complete: number('categories') > 0,
        detail: number('categories') ? `${number('categories')} kategori poin aktif tersedia.`
          : 'Belum ada kategori poin aktif.'
      },
      schedule: {
        complete: number('slots') > 0,
        detail: number('slots') ? `${number('slots')} slot jadwal pada tahun aktif.`
          : 'Belum ada slot jadwal pada tahun aktif.'
      }
    };
    const total = Object.keys(stages).length;
    const completed = Object.values(stages).filter(stage => stage.complete).length;
    return { stages, completed, total, percent: Math.round(completed / total * 100) };
  }

  async function orphanData(tenantId) {
    const checks = dbm.ORPHAN_CHECKS || [];
    const rows = await inTenant(tenantId, async () => Promise.all(checks.map(async check => {
      const result = await postgres.query(check.sql);
      return {
        key: check.key, tabel: check.tabel, label: check.label,
        jumlah: result.rows.length, rows: result.rows.slice(0, 200)
      };
    })));
    return rows.filter(check => check.jumlah > 0);
  }

  async function deleteOrphans(tenantId, user, items, ip = '') {
    const checks = dbm.ORPHAN_CHECKS || [];
    const selected = (Array.isArray(items) ? items : []).map(item => ({
      table: clean(item.tabel),
      ids: [...new Set((Array.isArray(item.ids) ? item.ids : []).map(Number)
        .filter(id => Number.isSafeInteger(id) && id > 0))]
    })).filter(item => item.ids.length);
    if (!selected.length) return 0;
    const allowedTables = new Set(checks.map(check => check.tabel));
    if (selected.some(item => !allowedTables.has(item.table))) throw new Error('Tabel tidak diizinkan.');
    const total = await inTenant(tenantId, () => postgres.transaction(async () => {
      let deleted = 0;
      for (const item of selected) {
        const orphanIds = new Set();
        for (const check of checks.filter(entry => entry.tabel === item.table)) {
          const candidates = await postgres.query(
            `SELECT orphan_rows.id FROM (${check.sql}) AS orphan_rows
             WHERE orphan_rows.id=ANY($1::bigint[])`,
            [item.ids]
          );
          for (const row of candidates.rows) orphanIds.add(Number(row.id));
        }
        const ids = [...orphanIds];
        if (!ids.length) continue;
        const table = `"${item.table}"`;
        const result = await postgres.query(`DELETE FROM ${table} WHERE id=ANY($1::bigint[]) RETURNING id`, [ids]);
        deleted += result.rows.length;
      }
      return deleted;
    }));
    if (total) {
      await identity.recordTenantAudit(tenantId, user, 'BERSIHKAN', 'audit-data',
        `Menghapus ${total} baris data menggantung`, ip);
    }
    return total;
  }

  async function dashboard(tenantId, filters = {}, user = {}) {
    const selected = await resolveYear(tenantId, filters.ta);
    const semester = ['ganjil', 'genap'].includes(filters.semester) ? filters.semester : '';
    const [current, annual, classes, values] = await Promise.all([
      students(tenantId, { ta: selected.selected && selected.selected.id, semester, statusSiswa: 'aktif' }, user),
      students(tenantId, { ta: selected.selected && selected.selected.id, statusSiswa: 'aktif' }, user),
      classesFor(tenantId, selected.selected && selected.selected.id),
      settings(tenantId)
    ]);
    const rules = statusRules(values);
    const distribution = rules.map(rule => ({
      ...rule, jumlah: current.rows.filter(row => row.status.label === rule.label).length
    }));
    const dini = { hari: 14, siaga: 20, waspada: 40, aktif: 1, ...parseJson(values.dini_config, {}) };
    const yearId = selected.selected ? Number(selected.selected.id) : null;
    const dashboardPermissions = await permissionsFor(tenantId, user);
    const eligibleClasses = user.role === 'wali_kelas'
      ? classes.filter(row => Number(row.wali_id) === Number(user.id)) : classes;
    const events = await inTenant(tenantId, async () => {
      const args = [yearId, semester || null];
      const waliClause = user.role === 'wali_kelas' ? 'AND s.kelas_id IN (SELECT id FROM kelas WHERE wali_id=$3)' : '';
      if (user.role === 'wali_kelas') args.push(Number(user.id));
      const rows = await postgres.query(
        `SELECT e.id,e.siswa_id,e.kategori_id,e.judul,e.jenis,e.poin,e.tanggal,e.jam,
           e.lokasi,e.keterangan,e.oleh_nama,e.created_at,s.nama AS siswa_nama,s.kelas_id,
           k.nama AS kelas_nama,kat.nama AS kategori_nama
         FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
         LEFT JOIN kelas k ON k.id=s.kelas_id
         LEFT JOIN kategori kat ON kat.id=e.kategori_id
         WHERE ($1::bigint IS NULL OR e.ta_id=$1) AND ($2::text IS NULL OR e.semester=$2)
           ${waliClause}
         ORDER BY e.tanggal DESC,e.id DESC`,
        args
      );
      const tukar = await postgres.query(
        `SELECT t.id,t.jadwal_id,t.tanggal,t.alasan,t.alasan_jenis,t.created_at,
           u.nama AS dari_nama,m.nama AS mapel_nama,k.nama AS kelas_nama
         FROM jadwal_tukar t JOIN users u ON u.id=t.dari_guru
         LEFT JOIN mapel m ON m.id=t.mapel_id
         LEFT JOIN jadwal j ON j.id=t.jadwal_id
         LEFT JOIN kelas k ON k.id=CAST(NULLIF(split_part(COALESCE(j.kelas_ids,''),',',1),'') AS BIGINT)
         WHERE t.ke_guru=$1 AND t.status='pending' AND t.jenis='tukar'
         ORDER BY t.created_at DESC,t.id DESC LIMIT 10`,
        [Number(user.id)]
      );
      const audit = await postgres.query(
        `SELECT id,nama,role,aksi,modul,detail,created_at FROM audit
         ORDER BY created_at DESC,id DESC LIMIT 150`
      );
      const followup = await postgres.query(
        'SELECT status,COUNT(*) AS jumlah FROM tindak_lanjut GROUP BY status'
      );
      const feedback = dashboardPermissions.feedback_admin
        && dashboardPermissions.feedback_admin.view
        ? await postgres.query("SELECT COUNT(*) AS jumlah FROM feedback WHERE status='baru'")
        : { rows: [{ jumlah: 0 }] };
      const storage = await postgres.query(
        `SELECT COUNT(*) AS file_count,COALESCE(SUM(ukuran),0) AS files_bytes,
           (SELECT COALESCE(SUM(pg_total_relation_size(format('%I.%I',schemaname,tablename))),0)
            FROM pg_catalog.pg_tables WHERE schemaname=current_schema()) AS db_bytes
         FROM uploads`
      );
      return {
        rows: rows.rows, tukar: tukar.rows, audit: audit.rows,
        followup: followup.rows, feedback: Number(feedback.rows[0].jumlah) || 0,
        storage: storage.rows[0]
      };
    });
    const annualPoints = await inTenant(tenantId, () => postgres.query(
      `SELECT siswa_id,SUM(poin) AS poin,COUNT(*) AS jml,MAX(tanggal) AS terakhir
       FROM kejadian WHERE jenis='pelanggaran' AND ($1::bigint IS NULL OR ta_id=$1)
       GROUP BY siswa_id`,
      [yearId]
    ));
    const pointByStudent = new Map(annualPoints.rows.map(row => [Number(row.siswa_id), row]));
    const early = annual.rows.map(student => {
      const points = pointByStudent.get(Number(student.id));
      const total = Number(points && points.poin) || 0;
      let level = '';
      if (['Kritis', 'Siaga', 'Waspada'].includes(student.status.label)) {
        level = student.status.label.toLowerCase();
      } else if (total >= Number(dini.waspada)) level = 'waspada';
      else if (total >= Number(dini.siaga)) level = 'siaga';
      if (!level || String(dini.aktif) === '0') return null;
      return {
        id: student.id, nama: student.nama, kelas: student.kelas_nama, poinTa: total,
        jmlTa: Number(points && points.jml) || 0,
        terakhir: points ? points.terakhir : null, level, status: student.status
      };
    }).filter(Boolean).sort((left, right) => right.poinTa - left.poinTa);
    const annualById = new Map(annual.rows.map(row => [Number(row.id), row]));
    const top = current.rows.filter(row => row.pel > 0)
      .sort((left, right) => right.pel - left.pel).slice(0, 10)
      .map((row, index) => ({ ...row, rank: index + 1 }));
    const monthly = new Map();
    const days = (dbm.HARI || ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'])
      .map(label => ({ label, jml: 0, poin: 0 }));
    const hours = new Map();
    const locations = new Map();
    const categories = new Map();
    for (const event of events.rows) {
      const month = String(event.tanggal || '').slice(0, 7);
      if (month) {
        const group = monthly.get(month) || { key: month, pel: 0, pres: 0, jml: 0 };
        if (event.jenis === 'prestasi') group.pres += Number(event.poin) || 0;
        else group.pel += Number(event.poin) || 0;
        group.jml++;
        monthly.set(month, group);
      }
      if (event.jenis !== 'pelanggaran') continue;
      const date = new Date(`${String(event.tanggal || '').slice(0, 10)}T00:00:00Z`);
      if (!Number.isNaN(date.getTime())) {
        const day = days[date.getUTCDay()];
        day.jml++;
        day.poin += Number(event.poin) || 0;
      }
      const hourMatch = /^(\d{2})/.exec(String(event.jam || ''));
      if (hourMatch && Number(hourMatch[1]) >= 0 && Number(hourMatch[1]) <= 23) {
        const hour = Number(hourMatch[1]);
        const row = hours.get(hour) || { hour, jml: 0, poin: 0 };
        row.jml++;
        row.poin += Number(event.poin) || 0;
        hours.set(hour, row);
      }
      const location = clean(event.lokasi) || 'Tidak dicatat';
      const locationRow = locations.get(location) || { label: location, jml: 0, poin: 0 };
      locationRow.jml++;
      locationRow.poin += Number(event.poin) || 0;
      locations.set(location, locationRow);
      const category = event.kategori_nama || event.judul || 'Lainnya';
      const categoryRow = categories.get(category) || { label: category, jml: 0, poin: 0 };
      categoryRow.jml++;
      categoryRow.poin += Number(event.poin) || 0;
      categories.set(category, categoryRow);
    }
    const topRows = rows => [...rows].sort((left, right) =>
      right.jml - left.jml || right.poin - left.poin);
    const byHour = [];
    for (let hour = 6; hour <= 18; hour++) byHour.push(hours.get(hour) || { hour, jml: 0, poin: 0 });
    const alerts = early.map(student => {
      const row = annualById.get(Number(student.id));
      return {
        id: student.id, nama: student.nama, kelas: student.kelas,
        pel: row ? row.pel : 0, pres: row ? row.pres : 0, bersih: row ? row.bersih : 0,
        status: student.status, sanksi: row && row.sanksi, level: student.level
      };
    });
    const sanctionCounts = new Map();
    for (const student of current.rows) {
      const label = student.sanksi ? student.sanksi.label : 'Belum ada rekomendasi';
      sanctionCounts.set(label, (sanctionCounts.get(label) || 0) + 1);
    }
    const followupStats = { selesai: 0, pemantauan: 0, lanjutan: 0, total: 0 };
    for (const row of events.followup) {
      const count = Number(row.jumlah) || 0;
      followupStats[row.status] = count;
      followupStats.total += count;
    }
    const waSettings = await settings(tenantId);
    const eventCount = kind => events.rows.filter(row => row.jenis === kind).length;
    return {
      filters: {
        taId: selected.selected ? Number(selected.selected.id) : null, semester
      },
      kpi: {
        siswa: current.rows.length, pelanggaran: eventCount('pelanggaran'),
        prestasi: eventCount('prestasi'),
        totalPel: current.rows.reduce((sum, row) => sum + row.pel, 0),
        totalPres: current.rows.reduce((sum, row) => sum + row.pres, 0),
        perluPerhatian: current.rows.filter(row => ['Kritis', 'Siaga', 'Waspada'].includes(row.status.label)).length,
        aman: (distribution.find(row => row.label === 'Aman') || {}).jumlah || 0,
        dini: early.length, kelas: eligibleClasses.length
      },
      distribusi: distribution, top, early,
      tren: [...monthly.values()].sort((left, right) => left.key.localeCompare(right.key)).slice(-8),
      perKelas: eligibleClasses.map(item => {
        const list = current.rows.filter(row => Number(row.kelas_id) === Number(item.id));
        return {
          id: item.id, nama: item.nama, wali: item.wali_nama || '-', jumlah: list.length,
          pel: list.reduce((sum, row) => sum + row.pel, 0),
          pres: list.reduce((sum, row) => sum + row.pres, 0),
          kritis: list.filter(row => ['Kritis', 'Siaga', 'Waspada'].includes(row.status.label)).length
        };
      }),
      pola: {
        total: events.rows.filter(row => row.jenis === 'pelanggaran').length,
        byDay: days, byHour,
        byLokasi: topRows(locations.values()).slice(0, 8),
        perKategori: topRows(categories.values()).slice(0, 8),
        jamRawan: topRows(byHour.filter(row => row.jml)).slice(0, 3),
        hariRawan: topRows(days.filter(row => row.jml)).slice(0, 3)
      },
      alerts,
      sanksiRekap: [...sanctionCounts.entries()].map(([label, jumlah]) => ({ label, jumlah }))
        .sort((left, right) => right.jumlah - left.jumlah),
      tindakStats: followupStats,
      terbaru: events.rows.slice(0, 12),
      riwayat: events.audit,
      tukar_masuk: events.tukar,
      feedback_baru: events.feedback,
      wa: {
        cooldown_jam: Number(waSettings.wa_cooldown_jam) || 0,
        gateway_aktif: String(waSettings.wa_aktif || '0') === '1'
      },
      rules, dini,
      storage: {
        file_count: Number(events.storage.file_count) || 0,
        files_bytes: Number(events.storage.files_bytes) || 0,
        db_bytes: Number(events.storage.db_bytes) || 0,
        used_bytes: (Number(events.storage.files_bytes) || 0) + (Number(events.storage.db_bytes) || 0),
        quota_mb: Math.max(50, Number(waSettings.storage_quota_mb) || 5120),
        quota_bytes: Math.max(50, Number(waSettings.storage_quota_mb) || 5120) * 1024 * 1024,
        sisa_bytes: Math.max(0,
          Math.max(50, Number(waSettings.storage_quota_mb) || 5120) * 1024 * 1024
          - (Number(events.storage.files_bytes) || 0) - (Number(events.storage.db_bytes) || 0)),
        max_upload_kb: Math.max(64, Number(waSettings.upload_max_kb) || 2048)
      }
    };
  }

  async function incidents(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const args = [
      year.selected ? Number(year.selected.id) : null,
      ['ganjil', 'genap'].includes(filters.semester) ? filters.semester : null,
      Number(filters.studentId) || null, Number(filters.classId) || null,
      ['pelanggaran', 'prestasi', 'campuran'].includes(filters.kind) ? filters.kind : null,
      clean(filters.from) || null, clean(filters.to) || null
    ];
    const where = [
      '($1::bigint IS NULL OR e.ta_id=$1)', '($2::text IS NULL OR e.semester=$2)',
      '($3::bigint IS NULL OR e.siswa_id=$3)', '($4::bigint IS NULL OR s.kelas_id=$4)',
      '($5::text IS NULL OR e.jenis=$5)', '($6::text IS NULL OR e.tanggal >= $6)',
      '($7::text IS NULL OR e.tanggal <= $7)'
    ];
    const search = clean(filters.q).toLowerCase();
    if (search) {
      args.push(`%${search}%`);
      where.push(`(lower(s.nama) LIKE $${args.length} OR lower(COALESCE(e.judul,'')) LIKE $${args.length}
        OR lower(COALESCE(e.keterangan,'')) LIKE $${args.length})`);
    }
    if (user.role === 'wali_kelas') {
      args.push(Number(user.id));
      where.push(`k.wali_id=$${args.length}`);
    }
    args.push(Math.max(1, Math.min(2000, Number(filters.limit) || 300)));
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT e.*,s.nama AS siswa_nama,s.nisn,s.nis,k.nama AS kelas_nama,kat.nama AS kategori_nama
       FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
       LEFT JOIN kelas k ON k.id=s.kelas_id LEFT JOIN kategori kat ON kat.id=e.kategori_id
       WHERE ${where.join(' AND ')} ORDER BY e.tanggal DESC,e.id DESC LIMIT $${args.length}`,
      args
    ));
    return { rows: result.rows, selectedYear: year.selected, years: year.rows };
  }

  async function saveIncident(tenantId, user, data = {}, ip = '') {
    const ids = [...new Set((Array.isArray(data.siswa_ids) ? data.siswa_ids : String(data.siswa_ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const single = Number(data.siswa_id) || 0;
    if (single && !ids.includes(single)) ids.push(single);
    if (!ids.length || ids.length > 200) throw new Error('Pilih 1 sampai 200 siswa.');
    const categoryIds = [...new Set((Array.isArray(data.kategori_ids) ? data.kategori_ids : String(data.kategori_ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const singleCategory = Number(data.kategori_id) || 0;
    if (singleCategory && !categoryIds.includes(singleCategory)) categoryIds.push(singleCategory);
    if (!categoryIds.length || categoryIds.length > 50) throw new Error('Pilih 1 sampai 50 kategori poin.');
    const date = clean(data.tanggal).slice(0, 10) || (dbm.today ? dbm.today() : now().slice(0, 10));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Tanggal kejadian tidak valid.');
    const time = /^\d{2}:\d{2}$/.test(String(data.jam || '')) ? String(data.jam) : '';
    const location = clean(data.lokasi || data.lokasi_manual).slice(0, 80);
    const description = clean(data.keterangan);
    const values = await settings(tenantId);
    const formConfig = parseJson(values.form_config, {});
    if (formConfig.wajib_keterangan && !description) throw new Error('Keterangan kronologi kejadian wajib diisi.');
    const year = await resolveYear(tenantId, data.ta_id);
    const yearId = year.selected ? Number(year.selected.id) : null;
    const semester = ['ganjil', 'genap'].includes(data.semester)
      ? data.semester : String(values.semester_aktif || 'ganjil');
    const inputTitle = clean(data.judul);
    const evidence = clean(data.bukti_url);
    const cooldown = Math.max(0, Number(values.input_cooldown_jam) || 0);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const [studentsResult, categoriesResult] = await Promise.all([
        postgres.query(
          `SELECT s.id,s.nama,s.kelas_id FROM siswa s WHERE s.id=ANY($1::bigint[])`,
          [ids]
        ),
        postgres.query(
          `SELECT id,nama,jenis,poin FROM kategori WHERE id=ANY($1::bigint[])`,
          [categoryIds]
        )
      ]);
      if (studentsResult.rows.length !== ids.length) throw new Error('Sebagian siswa tidak ditemukan.');
      if (categoriesResult.rows.length !== categoryIds.length) throw new Error('Sebagian kategori poin tidak ditemukan.');
      const categoryById = new Map(categoriesResult.rows.map(row => [Number(row.id), row]));
      const categories = categoryIds.map(id => categoryById.get(id));
      if (cooldown) {
        const recent = await postgres.query(
          `SELECT DISTINCT ON(e.siswa_id) e.siswa_id,e.created_at,e.oleh_nama,s.nama
           FROM kejadian e JOIN siswa s ON s.id=e.siswa_id
           WHERE e.siswa_id=ANY($1::bigint[]) ORDER BY e.siswa_id,e.id DESC`,
          [ids]
        );
        const blocked = recent.rows.filter(row => {
          if (!row.created_at) return false;
          const timestamp = new Date(String(row.created_at).replace(' ', 'T')).getTime();
          return Number.isFinite(timestamp) && timestamp + cooldown * 3600000 > Date.now();
        });
        if (blocked.length) {
          const names = blocked.map(row => row.nama).join(', ');
          const error = new Error(`Penguncian jeda input aktif selama ${cooldown} jam — siswa berikut baru saja dicatat: ${names}.`);
          error.statusCode = 429;
          throw error;
        }
      }
      const inserted = [];
      const totalPoints = categories.reduce((sum, category) => sum + (Number(category.poin) || 0), 0);
      const types = [...new Set(categories.map(category => category.jenis))];
      const kind = types.length === 1 ? types[0] : 'campuran';
      for (const student of studentsResult.rows) {
        let firstId = null;
        for (const category of categories) {
          const result = await postgres.query(
            `INSERT INTO kejadian(siswa_id,kategori_id,judul,jenis,poin,tanggal,keterangan,bukti_url,
             ta_id,semester,oleh,oleh_nama,created_at,jam,lokasi)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
            [student.id, category.id, inputTitle || category.nama, category.jenis,
              Number(category.poin) || 0, date, description, evidence, yearId, semester,
              Number(user.id), clean(user.nama), now(), time, location]
          );
          if (firstId === null) firstId = Number(result.rows[0].id);
        }
        const points = await postgres.query(
          `SELECT COALESCE(SUM(poin),0) AS poin FROM kejadian
           WHERE siswa_id=$1 AND jenis='pelanggaran'`,
          [student.id]
        );
        const sanction = dbm.sanksiOf
          ? dbm.sanksiOf(Number(points.rows[0].poin) || 0)
          : null;
        inserted.push({
          id: firstId, siswa: student.nama, siswa_id: Number(student.id), poin: totalPoints,
          jenis: kind, jumlah_kategori: categories.length,
          kategori: categories.map(category => category.nama).join(', '), sanksi: sanction
        });
      }
      const lineCount = inserted.length * categories.length;
      await identity.recordTenantAudit(
        tenantId, user, 'TAMBAH', 'kejadian',
        `${categories.map(category => `${category.nama} (${category.poin} poin)`).join(' + ')} — ${studentsResult.rows.map(student => student.nama).join(', ')}${location ? ` @ ${location}` : ''}`,
        ip
      );
      return {
        jumlah: inserted.length, baris: lineCount,
        id: inserted[0].id, poin: totalPoints, jenis: kind, jumlah_kategori: categories.length,
        kategori: categories.map(category => category.nama).join(', '),
        siswa: inserted.map(item => item.siswa).join(', '),
        sanksi: inserted[inserted.length - 1].sanksi, hasil: inserted
      };
    }));
  }

  async function deleteIncident(tenantId, user, id, ip = '') {
    const incidentId = Number(id);
    if (!Number.isSafeInteger(incidentId) || incidentId <= 0) {
      const error = new Error('Kejadian tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        `SELECT e.*,s.nama AS siswa_nama FROM kejadian e
         JOIN siswa s ON s.id=e.siswa_id WHERE e.id=$1 FOR UPDATE`, [incidentId]
      );
      const row = result.rows[0];
      if (!row) {
        const error = new Error('Kejadian tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const timestamp = now();
      const expires = new Date(Date.now() + (Number(dbm.TRASH_DAYS) || 30) * 86400000)
        .toISOString().slice(0, 10);
      await postgres.query(
        `INSERT INTO trash(tabel,ref_id,label,data,extra,oleh,oleh_nama,deleted_at,expired_at)
         VALUES('kejadian',$1,$2,$3,'',$4,$5,$6,$7)`,
        [row.id, `${row.siswa_nama} — ${row.judul}`.slice(0, 160), JSON.stringify(row),
          Number(user.id), clean(user.nama), timestamp, expires]
      );
      await postgres.query('DELETE FROM kejadian WHERE id=$1', [incidentId]);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'kejadian',
        `Menghapus kejadian ${row.jenis} ${row.poin} poin — ${row.siswa_nama}: ${row.judul} → Kotak Sampah`, ip
      );
      return { ok: true, ke_sampah: 1 };
    }));
  }

  async function deleteIncidents(tenantId, user, values, ip = '') {
    const ids = [...new Set((Array.isArray(values) ? values : String(values || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length || ids.length > 1000) throw new Error('Pilih 1 sampai 1000 riwayat terlebih dahulu.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        `SELECT e.*,s.nama AS siswa_nama,s.kelas_id FROM kejadian e
         JOIN siswa s ON s.id=e.siswa_id WHERE e.id=ANY($1::bigint[]) FOR UPDATE`, [ids]
      );
      const rows = result.rows;
      if (user.role === 'wali_kelas') {
        const owned = await postgres.query('SELECT id FROM kelas WHERE wali_id=$1', [Number(user.id)]);
        const allowed = new Set(owned.rows.map(row => Number(row.id)));
        if (rows.some(row => !allowed.has(Number(row.kelas_id)))) {
          const error = new Error('Sebagian riwayat milik kelas yang bukan Anda ampu.');
          error.statusCode = 403;
          throw error;
        }
      }
      const timestamp = now();
      const expires = new Date(Date.now() + (Number(dbm.TRASH_DAYS) || 30) * 86400000)
        .toISOString().slice(0, 10);
      for (const row of rows) {
        await postgres.query(
          `INSERT INTO trash(tabel,ref_id,label,data,extra,oleh,oleh_nama,deleted_at,expired_at)
           VALUES('kejadian',$1,$2,$3,'',$4,$5,$6,$7)`,
          [row.id, `${row.siswa_nama} — ${row.judul}`.slice(0, 160), JSON.stringify(row),
            Number(user.id), clean(user.nama), timestamp, expires]
        );
        await postgres.query('DELETE FROM kejadian WHERE id=$1', [row.id]);
      }
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'kejadian',
        `Hapus ${rows.length} riwayat kejadian → Kotak Sampah`, ip
      );
      return {
        ok: true, jumlah: rows.length,
        pesan: `${rows.length} riwayat dipindahkan ke Kotak Sampah.`
      };
    }));
  }

  async function trashList(tenantId) {
    return inTenant(tenantId, () => postgres.transaction(async () => {
      await postgres.query('DELETE FROM trash WHERE expired_at < $1', [today()]);
      const result = await postgres.query('SELECT * FROM trash ORDER BY id DESC');
      return result.rows.map(row => {
        let data;
        try {
          data = JSON.parse(row.data);
        } catch (_error) {
          throw new Error(`Data sampah #${row.id} tidak dapat dibaca.`);
        }
        const expiresAt = new Date(`${String(row.expired_at || '').slice(0, 10)}T23:59:59`);
        const remainingDays = Number.isNaN(expiresAt.getTime())
          ? 0 : Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 86400000));
        return { ...row, data, sisa_hari: remainingDays };
      });
    }));
  }

  async function restoreTrash(tenantId, user, id, ip = '') {
    const trashId = Number(id);
    if (!Number.isSafeInteger(trashId) || trashId <= 0) {
      const error = new Error('Data sampah tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    const allowedTables = new Set(dbm.TRASH_TABEL || []);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query('SELECT * FROM trash WHERE id=$1 FOR UPDATE', [trashId]);
      const record = result.rows[0];
      if (!record) {
        const error = new Error('Data sampah tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      if (!allowedTables.has(record.tabel)) throw new Error('Jenis data tidak diizinkan untuk dipulihkan.');
      let row;
      try {
        row = JSON.parse(record.data);
      } catch (_error) {
        throw new Error('Data sampah rusak dan tidak dapat dipulihkan.');
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error('Data sampah tidak memiliki format yang valid.');
      }
      if (record.tabel === 'kelas') {
        const duplicate = await postgres.query(
          'SELECT id FROM kelas WHERE lower(nama)=lower($1) LIMIT 1', [String(row.nama || '')]
        );
        if (duplicate.rows.length) {
          throw new Error(`Kelas "${row.nama}" sudah ada — ubah nama kelas tersebut dulu.`);
        }
      }
      if (record.tabel === 'siswa') {
        if (row.nisn) {
          const duplicate = await postgres.query('SELECT id FROM siswa WHERE nisn=$1 LIMIT 1', [row.nisn]);
          if (duplicate.rows.length) throw new Error('NISN siswa ini sudah dipakai siswa lain.');
        }
        if (row.nis) {
          const duplicate = await postgres.query('SELECT id FROM siswa WHERE nis=$1 LIMIT 1', [row.nis]);
          if (duplicate.rows.length) throw new Error('NIS siswa ini sudah dipakai siswa lain.');
        }
        if (row.kelas_id) {
          const classExists = await postgres.query('SELECT id FROM kelas WHERE id=$1', [row.kelas_id]);
          if (!classExists.rows.length) row.kelas_id = null;
        }
      }
      if (record.tabel === 'kejadian') {
        const student = await postgres.query('SELECT id FROM siswa WHERE id=$1', [row.siswa_id]);
        if (!student.rows.length) {
          throw new Error('Siswa pemilik kejadian ini sudah tidak ada — pulihkan siswanya terlebih dahulu.');
        }
      }
      const schema = schemaOf(tenantId);
      const columns = await postgres.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position`,
        [schema, record.tabel]
      );
      const columnSet = new Set(columns.rows.map(item => item.column_name));
      const keys = Object.keys(row).filter(key => columnSet.has(key));
      if (!keys.length || !keys.includes('id')) {
        throw new Error('Data tidak dapat dipulihkan (struktur tidak cocok).');
      }
      const quotedTable = `"${record.tabel}"`;
      const sqlColumns = keys.map(key => `"${key}"`).join(',');
      const placeholders = keys.map((_, index) => `$${index + 1}`).join(',');
      const updates = keys.filter(key => key !== 'id');
      const conflict = updates.length
        ? `DO UPDATE SET ${updates.map(key => `"${key}"=EXCLUDED."${key}"`).join(',')}`
        : 'DO NOTHING';
      await postgres.query(
        `INSERT INTO ${quotedTable}(${sqlColumns}) VALUES(${placeholders})
         ON CONFLICT("id") ${conflict}`,
        keys.map(key => row[key])
      );
      const maximum = await postgres.query(`SELECT COALESCE(MAX(id),0) AS id FROM ${quotedTable}`);
      const sequence = await postgres.query(
        'SELECT pg_get_serial_sequence($1,$2) AS name',
        [`${schema}.${record.tabel}`, 'id']
      );
      if (sequence.rows[0] && sequence.rows[0].name && Number(maximum.rows[0].id) > 0) {
        await postgres.query(
          'SELECT setval($1::regclass,$2,true)',
          [sequence.rows[0].name, Number(maximum.rows[0].id)]
        );
      }
      await postgres.query('DELETE FROM trash WHERE id=$1', [trashId]);
      await identity.recordTenantAudit(
        tenantId, user, 'PULIHKAN', 'sampah',
        `Memulihkan ${record.tabel}: ${record.label || `#${record.ref_id}`}`, ip
      );
      return { tabel: record.tabel, ref_id: record.ref_id, label: record.label };
    }));
  }

  async function purgeTrash(tenantId, user, id, ip = '') {
    const trashId = Number(id);
    if (!Number.isSafeInteger(trashId) || trashId <= 0) return false;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query('SELECT * FROM trash WHERE id=$1 FOR UPDATE', [trashId]);
      const record = result.rows[0];
      if (!record) return false;
      await postgres.query('DELETE FROM trash WHERE id=$1', [trashId]);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS PERMANEN', 'sampah',
        `${record.tabel}: ${record.label || `#${record.ref_id}`}`, ip
      );
      return true;
    }));
  }

  async function followUps(tenantId, filters = {}, user = {}) {
    const args = [];
    const where = ['1=1'];
    const studentId = Number(filters.studentId) || 0;
    const status = ['selesai', 'pemantauan', 'lanjutan'].includes(filters.status) ? filters.status : '';
    if (studentId) { args.push(studentId); where.push(`tl.siswa_id=$${args.length}`); }
    if (status) { args.push(status); where.push(`tl.status=$${args.length}`); }
    const search = clean(filters.q).toLowerCase();
    if (search) {
      args.push(`%${search}%`);
      where.push(`(lower(s.nama) LIKE $${args.length} OR lower(COALESCE(tl.hasil,'')) LIKE $${args.length}
        OR lower(tl.jenis) LIKE $${args.length} OR lower(COALESCE(k.nama,'')) LIKE $${args.length})`);
    }
    if (user.role === 'wali_kelas') {
      args.push(Number(user.id));
      where.push(`k.wali_id=$${args.length}`);
    }
    args.push(Math.max(1, Math.min(2000, Number(filters.limit) || 200)));
    return inTenant(tenantId, async () => {
      const [rows, stats] = await Promise.all([
        postgres.query(
          `SELECT tl.*,s.nama AS siswa_nama,s.nisn,k.nama AS kelas_nama
           FROM tindak_lanjut tl JOIN siswa s ON s.id=tl.siswa_id
           LEFT JOIN kelas k ON k.id=s.kelas_id WHERE ${where.join(' AND ')}
           ORDER BY tl.tanggal DESC,tl.id DESC LIMIT $${args.length}`, args
        ),
        postgres.query('SELECT status,COUNT(*) AS c FROM tindak_lanjut GROUP BY status')
      ]);
      const counts = { selesai: 0, pemantauan: 0, lanjutan: 0, total: 0 };
      for (const row of stats.rows) {
        counts[row.status] = Number(row.c) || 0;
        counts.total += Number(row.c) || 0;
      }
      return {
        rows: rows.rows, stats: counts,
        jenis: dbm.TL_JENIS || [], status_list: dbm.TL_STATUS || []
      };
    });
  }

  async function saveFollowUp(tenantId, user, data = {}, ip = '') {
    const ids = [...new Set((Array.isArray(data.siswa_ids) ? data.siswa_ids : String(data.siswa_ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const one = Number(data.siswa_id) || 0;
    if (one && !ids.includes(one)) ids.push(one);
    if (!ids.length || ids.length > 200) throw new Error('Pilih 1 sampai 200 siswa.');
    const kind = clean(data.jenis).slice(0, 100);
    if (!kind) throw new Error('Jenis pendekatan wajib dipilih.');
    const resultText = clean(data.hasil);
    if (resultText.length < 5) throw new Error('Hasil catatan / progress wajib diisi (minimal 5 karakter).');
    const status = ['selesai', 'pemantauan', 'lanjutan'].includes(data.status) ? data.status : 'pemantauan';
    let date = clean(data.tanggal).replace('T', ' ');
    if (!date) date = now().slice(0, 16);
    if (!/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$/.test(date)) {
      throw new Error('Tanggal tindak lanjut tidak valid.');
    }
    date = date.slice(0, 16);
    const nextAt = /^\d{4}-\d{2}-\d{2}$/.test(String(data.next_at || '').slice(0, 10))
      ? String(data.next_at).slice(0, 10) : null;
    const year = await resolveYear(tenantId, data.ta_id);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const students = await postgres.query(
        'SELECT id,nama FROM siswa WHERE id=ANY($1::bigint[])', [ids]
      );
      if (students.rows.length !== ids.length) throw new Error('Sebagian siswa tidak ditemukan.');
      const rows = [];
      for (const student of students.rows) {
        const result = await postgres.query(
          `INSERT INTO tindak_lanjut(siswa_id,tanggal,jenis,hasil,status,next_at,kejadian_id,oleh,oleh_nama,oleh_role,ta_id,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [student.id, date, kind, resultText, status, nextAt, Number(data.kejadian_id) || null,
            Number(user.id), clean(user.nama), clean(user.role),
            year.selected ? Number(year.selected.id) : null, now()]
        );
        rows.push({ id: Number(result.rows[0].id), siswa: student.nama });
      }
      await identity.recordTenantAudit(
        tenantId, user, 'TAMBAH', 'tindak_lanjut',
        `Catatan pembinaan ${kind} — ${students.rows.map(student => student.nama).join(', ')} (${status})`, ip
      );
      return {
        jumlah: rows.length, id: rows[0].id,
        siswa: rows.map(row => row.siswa).join(', '), hasil: rows
      };
    }));
  }

  async function deleteFollowUp(tenantId, user, id, ip = '') {
    const followUpId = Number(id);
    if (!Number.isSafeInteger(followUpId) || followUpId <= 0) throw new Error('Catatan tidak ditemukan.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        `SELECT tl.id,tl.jenis,s.nama FROM tindak_lanjut tl
         JOIN siswa s ON s.id=tl.siswa_id WHERE tl.id=$1 FOR UPDATE`, [followUpId]
      );
      const row = result.rows[0];
      if (!row) {
        const error = new Error('Catatan tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      await postgres.query('DELETE FROM tindak_lanjut WHERE id=$1', [followUpId]);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'tindak_lanjut',
        `Menghapus catatan pembinaan ${row.jenis} — ${row.nama}`, ip
      );
      return { ok: true };
    }));
  }

  async function users(tenantId) {
    return inTenant(tenantId, async () => {
      const [accounts, permissions] = await Promise.all([
        postgres.query(
          `SELECT id,nama,jabatan,username,role,roles,nip,phone,aktif,foto,created_at
           FROM users ORDER BY role,nama`
        ),
        postgres.query('SELECT role,feature,action,allowed FROM permissions')
      ]);
      const matrix = {};
      for (const role of dbm.ROLES || []) {
        matrix[role] = {};
        for (const feature of dbm.FEATURES || []) {
          matrix[role][feature.key] = { view: 0, write: 0, delete: 0 };
        }
      }
      for (const row of permissions.rows) {
        if (matrix[row.role] && matrix[row.role][row.feature]
          && Object.hasOwn(matrix[row.role][row.feature], row.action)) {
          matrix[row.role][row.feature][row.action] = Number(row.allowed) ? 1 : 0;
        }
      }
      for (const feature of dbm.FEATURES || []) {
        if (matrix.admin) matrix.admin[feature.key] = { view: 1, write: 1, delete: 1 };
      }
      const rows = accounts.rows.map(account => ({
        ...account, role_list: dbm.userRoleList(account), role_label: dbm.roleLabelOf(account)
      }));
      return {
        rows, perms: matrix,
        roles: (dbm.ROLES || []).map(role => ({ key: role, label: dbm.ROLE_LABEL[role] || role }))
      };
    });
  }

  async function usernames(tenantId) {
    const result = await inTenant(tenantId, () =>
      postgres.query('SELECT id,username FROM users')
    );
    return result.rows;
  }

  async function importUsers(tenantId, user, sourceRows, ip = '') {
    const rows = Array.isArray(sourceRows) ? sourceRows : [];
    if (rows.length > 2000) throw new Error('Impor dibatasi maksimal 2.000 baris.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const existing = await postgres.query('SELECT lower(username) AS username FROM users FOR UPDATE');
      const seen = new Set(existing.rows.map(row => String(row.username)));
      const inserted = [];
      for (const row of rows) {
        if (!row || row.error || row.skip) continue;
        const name = clean(row.nama);
        const username = clean(row.username).toLowerCase();
        if (!name || !username) continue;
        if (seen.has(username)) throw new Error(`Username ${username} sudah dipakai.`);
        const primary = (dbm.ROLES || []).includes(row.role) ? row.role : 'guru';
        const extra = [...new Set((Array.isArray(row.roles) ? row.roles : [])
          .filter(value => (dbm.ROLES || []).includes(value) && value !== primary))];
        const password = String(row.password || '');
        const hashed = hashPassword(password.length >= 6 ? password : 'sekolah123');
        const phone = row.phone ? normalizePhone(row.phone) : '';
        if (row.phone && !phone) throw new Error(`Nomor HP pengguna ${name} tidak valid.`);
        const result = await postgres.query(
          `INSERT INTO users(nama,jabatan,username,pass_hash,role,roles,nip,phone,aktif,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9) RETURNING id`,
          [name, clean(row.jabatan) || dbm.ROLE_LABEL[primary] || '',
            username, hashed, primary, extra.length ? JSON.stringify(extra) : '',
            clean(row.nip), phone, now()]
        );
        seen.add(username);
        inserted.push({ id: Number(result.rows[0].id), nama: name, username });
      }
      await identity.recordTenantAudit(
        tenantId, user, 'IMPORT', 'pengguna',
        `Import akun guru/pegawai: ${inserted.length} akun masuk`, ip
      );
      return { ok: true, masuk: inserted.length };
    }));
  }

  async function saveUser(tenantId, user, data = {}, ip = '') {
    const name = clean(data.nama);
    const username = clean(data.username);
    const role = (dbm.ROLES || []).includes(data.role) ? data.role : 'guru';
    const extraRoles = [...new Set((Array.isArray(data.roles) ? data.roles : String(data.roles || '').split(','))
      .map(value => clean(value)).filter(value => (dbm.ROLES || []).includes(value) && value !== role))];
    if (!name || !username) throw new Error('Nama dan username wajib diisi.');
    const password = String(data.password || '');
    if (!data.id && password.length < 6) throw new Error('Kata sandi minimal 6 karakter.');
    if (password && password.length < 6) throw new Error('Kata sandi minimal 6 karakter.');
    if (password && typeof hashPassword !== 'function') {
      throw new Error('Pengolah kata sandi PostgreSQL belum dikonfigurasi.');
    }
    const phone = data.phone ? normalizePhone(data.phone) : '';
    const active = data.aktif === 0 || data.aktif === '0' ? 0 : 1;
    const title = clean(data.jabatan) || dbm.ROLE_LABEL[role] || role;
    const rolesJson = extraRoles.length ? JSON.stringify(extraRoles) : '';
    const id = Number(data.id) || 0;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const duplicate = await postgres.query(
        'SELECT id FROM users WHERE lower(username)=lower($1) AND id<>$2 LIMIT 1',
        [username, id]
      );
      if (duplicate.rows.length) throw new Error('Username sudah digunakan pengguna lain.');
      if (id) {
        const currentResult = await postgres.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [id]);
        const current = currentResult.rows[0];
        if (!current) {
          const error = new Error('Pengguna tidak ditemukan.');
          error.statusCode = 404;
          throw error;
        }
        if (current.role === 'admin' && role !== 'admin') {
          const admins = await postgres.query(
            "SELECT id FROM users WHERE role='admin' AND aktif=1 FOR UPDATE"
          );
          if (admins.rows.length <= 1) throw new Error('Tidak dapat mengubah role Administrator terakhir.');
        }
        await postgres.query(
          `UPDATE users SET nama=$1,jabatan=$2,username=$3,role=$4,roles=$5,nip=$6,
           phone=$7,aktif=$8${password ? ',pass_hash=$9' : ''} WHERE id=$${password ? 10 : 9}`,
          password
            ? [name, title, username, role, rolesJson, clean(data.nip), phone, active, hashPassword(password), id]
            : [name, title, username, role, rolesJson, clean(data.nip), phone, active, id]
        );
        await identity.recordTenantAudit(
          tenantId, user, 'UBAH', 'pengguna',
          `Memperbarui akun ${name} (${[role, ...extraRoles].map(item => dbm.ROLE_LABEL[item] || item).join(' + ')})`, ip
        );
        return { ok: true, id };
      }
      const result = await postgres.query(
        `INSERT INTO users(nama,jabatan,username,pass_hash,role,roles,nip,phone,aktif,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9) RETURNING id`,
        [name, title, username, hashPassword(password), role, rolesJson,
          clean(data.nip), phone, now()]
      );
      const newId = Number(result.rows[0].id);
      await identity.recordTenantAudit(
        tenantId, user, 'TAMBAH', 'pengguna',
        `Menambah akun ${name} (${[role, ...extraRoles].map(item => dbm.ROLE_LABEL[item] || item).join(' + ')})`, ip
      );
      return { ok: true, id: newId };
    }));
  }

  async function deleteUsers(tenantId, user, values, ip = '') {
    const ids = [...new Set((Array.isArray(values) ? values : String(values || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length || ids.length > 1000) throw new Error('Pilih 1 sampai 1000 akun terlebih dahulu.');
    if (ids.includes(Number(user.id))) throw new Error('Akun yang sedang Anda gunakan tidak dapat dihapus.');
    const deleted = await inTenant(tenantId, () => postgres.transaction(async () => {
      const admins = await postgres.query(
        "SELECT id FROM users WHERE role='admin' AND aktif=1 FOR UPDATE"
      );
      const result = await postgres.query(
        'SELECT id,nama,role FROM users WHERE id=ANY($1::bigint[]) FOR UPDATE', [ids]
      );
      const rows = result.rows;
      const adminDeletes = rows.filter(account => account.role === 'admin').length;
      if (adminDeletes && admins.rows.length - adminDeletes < 1) {
        throw new Error('Minimal harus ada satu Administrator aktif.');
      }
      for (const account of rows) {
        await postgres.query('UPDATE kelas SET wali_id=NULL WHERE wali_id=$1', [account.id]);
        await postgres.query('DELETE FROM users WHERE id=$1', [account.id]);
      }
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'pengguna',
        `Hapus masal ${rows.length} akun: ${rows.map(account => account.nama).join(', ').slice(0, 180)}`, ip
      );
      return rows;
    }));
    if (identity.sessionDeleteTenantUser) {
      for (const account of deleted) {
        await identity.sessionDeleteTenantUser(tenantId, account.id);
      }
    }
    return {
      ok: true, jumlah: deleted.length,
      pesan: `${deleted.length} akun dihapus.`
    };
  }

  async function savePermission(tenantId, user, role, values, ip = '') {
    if (!(dbm.ROLES || []).includes(role) || role === 'admin') {
      throw new Error('Role tidak dapat diubah.');
    }
    const perms = values && typeof values === 'object' ? values : {};
    const result = await inTenant(tenantId, () => postgres.transaction(async () => {
      for (const feature of dbm.FEATURES || []) {
        for (const action of dbm.ACTIONS || []) {
          const allowed = perms[feature.key] && perms[feature.key][action] ? 1 : 0;
          await postgres.query(
            `INSERT INTO permissions(role,feature,action,allowed) VALUES($1,$2,$3,$4)
             ON CONFLICT(role,feature,action) DO UPDATE SET allowed=EXCLUDED.allowed`,
            [role, feature.key, action, allowed]
          );
        }
      }
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'pengguna',
        `Mengubah matriks hak akses role ${dbm.ROLE_LABEL[role] || role}`, ip
      );
      const rows = await postgres.query(
        'SELECT feature,action,allowed FROM permissions WHERE role=$1', [role]
      );
      return Object.fromEntries(rows.rows.map(row => [
        row.feature, { ...(perms[row.feature] || {}), [row.action]: Number(row.allowed) ? 1 : 0 }
      ]));
    }));
    return { ok: true, perms: result };
  }

  async function saveProfile(tenantId, user, data = {}, ip = '') {
    const name = clean(data.nama);
    const username = clean(data.username);
    if (!name) throw new Error('Nama lengkap wajib diisi.');
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
      throw new Error('Username 3–32 karakter (huruf, angka, titik, garis bawah, strip).');
    }
    const phone = data.phone ? normalizePhone(data.phone) : (user.phone || '');
    if (data.phone && !phone) throw new Error('Nomor HP tidak valid.');
    const photo = data.foto === undefined ? (user.foto || '') : clean(data.foto);
    const newPassword = String(data.password || '');
    if (newPassword) {
      if (typeof verifyPassword !== 'function' || typeof hashPassword !== 'function') {
        throw new Error('Verifikasi kata sandi PostgreSQL belum dikonfigurasi.');
      }
      if (!await verifyPassword(String(data.password_lama || ''), user.pass_hash)) {
        throw new Error('Kata sandi saat ini tidak sesuai.');
      }
      if (newPassword.length < 6) throw new Error('Kata sandi baru minimal 6 karakter.');
      if (newPassword !== String(data.password_ulang || newPassword)) {
        throw new Error('Konfirmasi kata sandi baru tidak sama.');
      }
    }
    const saved = await inTenant(tenantId, () => postgres.transaction(async () => {
      const duplicate = await postgres.query(
        'SELECT id FROM users WHERE lower(username)=lower($1) AND id<>$2 LIMIT 1',
        [username, Number(user.id)]
      );
      if (duplicate.rows.length) throw new Error('Username sudah digunakan pengguna lain.');
      await postgres.query(
        `UPDATE users SET nama=$1,username=$2,phone=$3,foto=$4${newPassword ? ',pass_hash=$5' : ''}
         WHERE id=$${newPassword ? 6 : 5}`,
        newPassword
          ? [name, username, phone, photo, hashPassword(newPassword), Number(user.id)]
          : [name, username, phone, photo, Number(user.id)]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'profil',
        `Memperbarui profil sendiri${newPassword ? ' (kata sandi diubah)' : ''}`, ip
      );
      const result = await postgres.query(
        `SELECT id,nama,username,role,jabatan,nip,phone,foto FROM users WHERE id=$1`,
        [Number(user.id)]
      );
      return result.rows[0];
    }));
    if (!saved) {
      const error = new Error('Pengguna tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return {
      ok: true,
      user: {
        ...saved, role_label: dbm.ROLE_LABEL[saved.role] || saved.role,
        phone: saved.phone || '', foto: saved.foto || ''
      }
    };
  }

  async function journals(tenantId, filters = {}, user = {}) {
    const year = await resolveYear(tenantId, filters.ta);
    const args = [
      year.selected ? Number(year.selected.id) : null,
      clean(filters.date) || null, Number(filters.categoryId) || null,
      ['pelanggaran', 'prestasi'].includes(filters.kind) ? filters.kind : null
    ];
    const where = [
      '($1::bigint IS NULL OR j.ta_id=$1)', '($2::text IS NULL OR j.tanggal=$2)',
      '($3::bigint IS NULL OR j.kategori_id=$3)', '($4::text IS NULL OR j.jenis=$4)'
    ];
    const search = clean(filters.q).toLowerCase();
    if (search) {
      args.push(`%${search}%`);
      where.push(`(lower(COALESCE(s.nama,'')) LIKE $${args.length}
        OR lower(COALESCE(j.keterangan,'')) LIKE $${args.length}
        OR lower(COALESCE(j.lokasi,'')) LIKE $${args.length})`);
    }
    if (user.role === 'wali_kelas') {
      args.push(Number(user.id));
      where.push(`k.wali_id=$${args.length}`);
    }
    const limit = Math.max(1, Math.min(2000, Number(filters.limit) || 200));
    args.push(limit);
    const settingsRow = year.settings;
    const journalConfig = parseJson(settingsRow.jurnal_config, {});
    const locations = parseJson(settingsRow.lokasi_list, dbm.LOKASI_DEFAULT || []);
    return inTenant(tenantId, async () => {
      const queryRows = async date => {
        const queryArgs = [...args];
        let queryWhere = [...where];
        if (date) {
          queryArgs.splice(1, 1, date);
          queryWhere[1] = 'j.tanggal=$2';
        }
        queryArgs[queryArgs.length - 1] = Math.max(1, Math.min(2000, Number(filters.limit) || 200));
        return postgres.query(
          `SELECT j.*,s.nama AS siswa_nama,k.nama AS kelas_nama,kat.nama AS kategori_nama
           FROM jurnal j LEFT JOIN siswa s ON s.id=j.siswa_id
           LEFT JOIN kelas k ON k.id=s.kelas_id LEFT JOIN kategori kat ON kat.id=j.kategori_id
           WHERE ${queryWhere.join(' AND ')}
           ORDER BY j.tanggal DESC,j.jam DESC,j.id DESC LIMIT $${queryArgs.length}`,
          queryArgs
        );
      };
      const [allRows, todayRows] = await Promise.all([
        queryRows(filters.date || null), queryRows(today())
      ]);
      return {
        rows: allRows.rows, hari_ini: todayRows.rows, tanggal: today(),
        lokasi: Array.isArray(locations) ? locations : (dbm.LOKASI_DEFAULT || []),
        config: journalConfig, selectedYear: year.selected, years: year.rows,
        ringkas: {
          total: allRows.rows.length, hari_ini: todayRows.rows.length,
          pelanggaran: todayRows.rows.filter(row => row.jenis === 'pelanggaran').length,
          prestasi: todayRows.rows.filter(row => row.jenis === 'prestasi').length
        }
      };
    });
  }

  async function saveJournal(tenantId, user, data = {}, ip = '') {
    const studentIds = [...new Set((Array.isArray(data.siswa_ids) ? data.siswa_ids : String(data.siswa_ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const oneStudent = Number(data.siswa_id) || 0;
    if (oneStudent && !studentIds.includes(oneStudent)) studentIds.push(oneStudent);
    if (!studentIds.length || studentIds.length > 200) throw new Error('Pilih 1 sampai 200 siswa.');
    const categoryIds = [...new Set((Array.isArray(data.kategori_ids) ? data.kategori_ids : String(data.kategori_ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const oneCategory = Number(data.kategori_id) || 0;
    if (oneCategory && !categoryIds.includes(oneCategory)) categoryIds.push(oneCategory);
    if (!categoryIds.length || categoryIds.length > 50) {
      throw new Error('Kategori poin wajib dipilih agar temuan langsung tercatat pada poin siswa.');
    }
    const values = await settings(tenantId);
    const config = parseJson(values.jurnal_config, {});
    const students = await inTenant(tenantId, () => postgres.query(
      'SELECT id,nama FROM siswa WHERE id=ANY($1::bigint[])', [studentIds]
    ));
    if (!students.rows.length) throw new Error('Siswa tidak ditemukan.');
    if (students.rows.length !== studentIds.length) throw new Error('Sebagian siswa tidak ditemukan.');
    const categoriesResult = await inTenant(tenantId, () => postgres.query(
      'SELECT id,nama,jenis,poin FROM kategori WHERE id=ANY($1::bigint[])', [categoryIds]
    ));
    if (categoriesResult.rows.length !== categoryIds.length) {
      throw new Error('Sebagian kategori poin tidak ditemukan.');
    }
    const categories = categoryIds.map(id =>
      categoriesResult.rows.find(row => Number(row.id) === id)
    );
    const points = categories.reduce((sum, category) => sum + (Number(category.poin) || 0), 0);
    const kinds = [...new Set(categories.map(category => category.jenis))];
    const kind = kinds.length === 1 ? kinds[0] : 'campuran';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(data.tanggal || '')) ? String(data.tanggal) : today();
    const time = /^\d{2}:\d{2}$/.test(String(data.jam || '')) ? String(data.jam) : now().slice(11, 16);
    const location = clean(data.lokasi || data.lokasi_manual).slice(0, 80);
    if (config.wajib_lokasi && !location) throw new Error('Lokasi temuan wajib diisi.');
    const description = clean(data.keterangan);
    if (config.wajib_keterangan && !description) throw new Error('Keterangan temuan wajib diisi.');
    const year = await resolveYear(tenantId, data.ta_id);
    const semester = ['ganjil', 'genap'].includes(data.semester)
      ? data.semester : String(values.semester_aktif || 'ganjil');
    const evidence = clean(data.bukti_url);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const results = [];
      let lineCount = 0;
      for (const student of students.rows) {
        let firstIncidentId = null;
        for (const category of categories) {
          let incidentId = null;
          if (config.auto_poin) {
            const insertedIncident = await postgres.query(
              `INSERT INTO kejadian(siswa_id,kategori_id,judul,jenis,poin,tanggal,keterangan,bukti_url,
               ta_id,semester,oleh,oleh_nama,created_at,jam,lokasi)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
              [student.id, category.id, category.nama, category.jenis, Number(category.poin) || 0,
                date, description, evidence, year.selected ? Number(year.selected.id) : null,
                semester, Number(user.id), clean(user.nama), now(), time, location]
            );
            incidentId = Number(insertedIncident.rows[0].id);
            if (firstIncidentId === null) firstIncidentId = incidentId;
          }
          await postgres.query(
            `INSERT INTO jurnal(tanggal,jam,siswa_id,kategori_id,jenis,poin,lokasi,keterangan,kejadian_id,
             petugas,petugas_role,petugas_id,ta_id,created_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [date, time, student.id, category.id, category.jenis, Number(category.poin) || 0,
              location, description, incidentId, clean(user.nama), clean(user.role), Number(user.id),
              year.selected ? Number(year.selected.id) : null, now()]
          );
          lineCount += 1;
        }
        const pointsResult = await postgres.query(
          `SELECT COALESCE(SUM(poin),0) AS points FROM kejadian
           WHERE siswa_id=$1 AND jenis='pelanggaran'`, [student.id]
        );
        const pointSum = Number(pointsResult.rows[0].points) || 0;
        const sanction = dbm.sanksiOf ? dbm.sanksiOf(pointSum) : null;
        results.push({
          kejadian_id: firstIncidentId, siswa: student.nama, siswa_id: Number(student.id),
          poin: points, jenis: kind, jumlah_kategori: categories.length,
          kategori: categories.map(category => category.nama).join(', '), sanksi: sanction
        });
      }
      await identity.recordTenantAudit(
        tenantId, user, 'TAMBAH', 'jurnal',
        `${categories.map(category => `${category.nama} (${category.poin} poin)`).join(' + ')} — ${students.rows.map(student => student.nama).join(', ')} @ ${location || 'lokasi tidak dicatat'}`,
        ip
      );
      return {
        jumlah: results.length, baris: lineCount, hasil: results,
        kejadian_id: results[0].kejadian_id, poin: points, jenis: kind,
        jumlah_kategori: categories.length,
        kategori: categories.map(category => category.nama).join(', '),
        siswa: results.map(row => row.siswa).join(', '),
        sanksi: results[results.length - 1].sanksi
      };
    }));
  }

  async function studentDetail(tenantId, id) {
    const year = await resolveYear(tenantId);
    const result = await inTenant(tenantId, async () => {
      const [student, events, followups, classHistory] = await Promise.all([
        postgres.query(
          `SELECT s.*,s.status AS status_siswa,k.nama AS kelas_nama,k.tingkat,k.jurusan,
             u.nama AS wali_nama,u.nip AS wali_nip,t.nama AS ta_nama
           FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
           LEFT JOIN users u ON u.id=k.wali_id
           LEFT JOIN tahun_ajaran t ON t.id=s.tahun_ajaran_id WHERE s.id=$1`,
          [Number(id)]
        ),
        postgres.query(
          `SELECT e.*,kat.nama AS kategori_nama,t.nama AS ta_nama,
             (SELECT k2.nama FROM siswa_kelas sk JOIN kelas k2 ON k2.id=sk.kelas_id
              WHERE sk.siswa_id=e.siswa_id AND sk.ta_id=e.ta_id) AS kelas_saat_itu
           FROM kejadian e LEFT JOIN kategori kat ON kat.id=e.kategori_id
           LEFT JOIN tahun_ajaran t ON t.id=e.ta_id
           WHERE e.siswa_id=$1 ORDER BY e.tanggal DESC,e.id DESC`,
          [Number(id)]
        ),
        postgres.query('SELECT * FROM tindak_lanjut WHERE siswa_id=$1 ORDER BY tanggal DESC,id DESC', [Number(id)]),
        postgres.query(
          `SELECT sk.*,k.nama AS kelas_nama,k.tingkat,k.jurusan,t.nama AS ta_nama
           FROM siswa_kelas sk LEFT JOIN kelas k ON k.id=sk.kelas_id
           LEFT JOIN tahun_ajaran t ON t.id=sk.ta_id
           WHERE sk.siswa_id=$1 ORDER BY sk.ta_id DESC`,
          [Number(id)]
        )
      ]);
      return { student: student.rows[0] || null, events: events.rows, followups: followups.rows, classHistory: classHistory.rows };
    });
    if (!result.student) return null;
    const totals = await inTenant(tenantId, () => postgres.query(
      `SELECT COALESCE(SUM(poin) FILTER (WHERE jenis='pelanggaran'),0) AS pel,
         COALESCE(SUM(poin) FILTER (WHERE jenis='prestasi'),0) AS pres
       FROM kejadian WHERE siswa_id=$1`,
      [Number(id)]
    ));
    const settingsRow = year.settings;
    const student = decorateStudent({
      ...result.student, pel: totals.rows[0].pel, pres: totals.rows[0].pres,
      riwayat_kelas: result.classHistory
    }, statusRules(settingsRow), sanctions(settingsRow));
    const perCategory = {};
    for (const row of result.events) {
      const key = row.kategori_nama || row.judul || '-';
      perCategory[key] = perCategory[key] || {
        nama: key, jenis: row.jenis, poin: row.poin, jumlah: 0
      };
      perCategory[key].jumlah++;
    }
    return {
      siswa: student, riwayat: result.events,
      perKat: Object.values(perCategory), pembinaan: result.followups
    };
  }

  async function waStudents(tenantId, requestedIds) {
    const ids = [...new Set((Array.isArray(requestedIds) ? requestedIds : [])
      .map(value => Number(value)).filter(value => Number.isSafeInteger(value) && value > 0))];
    if (!ids.length) return [];
    const values = await settings(tenantId);
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT s.*,s.status AS status_siswa,k.nama AS kelas_nama,k.tingkat,k.jurusan,
         u.nama AS wali_nama,u.nip AS wali_nip,t.nama AS ta_nama,
         COALESCE((SELECT SUM(e.poin) FROM kejadian e
           WHERE e.siswa_id=s.id AND e.jenis='pelanggaran'),0) AS pel,
         COALESCE((SELECT SUM(e.poin) FROM kejadian e
           WHERE e.siswa_id=s.id AND e.jenis='prestasi'),0) AS pres
       FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
       LEFT JOIN users u ON u.id=k.wali_id
       LEFT JOIN tahun_ajaran t ON t.id=s.tahun_ajaran_id
       WHERE s.id=ANY($1::bigint[]) ORDER BY s.id`,
      [ids]
    ));
    return result.rows.map(row => decorateStudent(row, statusRules(values), sanctions(values)));
  }

  async function publicStudentCheck(tenantId, name, dateOfBirth) {
    const values = await settings(tenantId);
    if (String(values.portal_aktif === undefined ? '1' : values.portal_aktif) !== '1') {
      return { status: 403, error: 'Portal cek poin sedang dinonaktifkan oleh sekolah.' };
    }

    const normalizedName = String(name || '').toLowerCase()
      .replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    const matches = await inTenant(tenantId, () => postgres.query(
      `SELECT id,nama,tanggal_lahir FROM siswa
       WHERE status='aktif' ORDER BY id`
    ));
    const target = matches.rows.find(row =>
      String(row.tanggal_lahir || '').slice(0, 10) === String(dateOfBirth || '').slice(0, 10)
      && String(row.nama || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
        === normalizedName
    );
    if (!target) {
      return { status: 404, error: 'Data siswa tidak ditemukan. Periksa kembali penulisan nama lengkap dan tanggal lahir.' };
    }

    const detail = await studentDetail(tenantId, target.id);
    const student = detail.siswa;
    const categories = {};
    for (const row of detail.riwayat) {
      const key = (row.jenis === 'prestasi' ? '+' : '-') + (row.kategori_nama || row.judul || 'Lainnya');
      categories[key] = categories[key] || {
        nama: row.kategori_nama || row.judul,
        jenis: row.jenis,
        poin: row.poin,
        jumlah: 0
      };
      categories[key].jumlah++;
    }
    return {
      ok: true,
      sekolah: {
        nama: values.sekolah_nama, alamat: values.sekolah_alamat, telp: values.sekolah_telp,
        email: values.sekolah_email, website: values.sekolah_website, npsn: values.sekolah_npsn,
        kepala: values.kepala_nama, kepala_nip: values.kepala_nip, logo: values.logo,
        tempat: values.print_tempat
      },
      siswa: {
        id: student.id, nama: student.nama, kelas: student.kelas_nama,
        nis: student.nis, nisn: student.nisn, gender: student.gender,
        tanggal_lahir: student.tanggal_lahir, wali_nama: student.wali_nama,
        pel: student.pel, pres: student.pres, bersih: student.bersih,
        status: student.status_siswa
      },
      peringkat: Object.values(categories),
      riwayat: detail.riwayat.map(row => ({
        id: row.id, tanggal: row.tanggal, judul: row.judul, jenis: row.jenis,
        poin: row.poin, kategori: row.kategori_nama, keterangan: row.keterangan,
        bukti_url: row.bukti_url, semester: row.semester, ta_nama: row.ta_nama || ''
      })),
      rules: statusRules(values)
    };
  }

  async function issueStudentLetter(tenantId, user, sourceId, kind, paper, ip = '') {
    const studentId = Number(sourceId);
    if (!Number.isSafeInteger(studentId) || studentId <= 0) return null;
    const studentDetailResult = await studentDetail(tenantId, studentId);
    if (!studentDetailResult) return null;
    const values = await settings(tenantId);
    const letterType = ['panggilan', 'sp1', 'sp2', 'sp3'].includes(kind) ? kind : 'panggilan';
    const history = studentDetailResult.riwayat.filter(row => row.jenis === 'pelanggaran');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const count = await postgres.query(
        'SELECT COUNT(*) AS jumlah FROM surat_log WHERE jenis=$1', [letterType]
      );
      const roman = { panggilan: 'I', sp1: 'I', sp2: 'II', sp3: 'III' }[letterType] || 'I';
      const number = `${String(Number(count.rows[0].jumlah) + 1).padStart(3, '0')}/SP-${roman}/${new Date().getFullYear()}`;
      await postgres.query(
        `INSERT INTO surat_log(siswa_id,nama,jenis,nomor,poin,oleh,oleh_nama,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [studentId, studentDetailResult.siswa.nama, letterType, number,
          Number(studentDetailResult.siswa.pel) || 0, Number(user.id) || null,
          clean(user.nama), now()]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'CETAK', 'laporan',
        `Surat ${letterType} untuk ${studentDetailResult.siswa.nama} (${number})`, ip
      );
      return {
        settings: values, siswa: studentDetailResult.siswa, riwayat: history,
        jenis: letterType, nomor: number, paper, rules: statusRules(values)
      };
    }));
  }

  async function saveStudent(tenantId, user, data = {}, ip = '') {
    const name = clean(data.nama);
    const classId = Number(data.kelas_id) || 0;
    if (!name) throw new Error('Nama siswa wajib diisi.');
    if (!classId) throw new Error('Kelas wajib dipilih.');
    const validStatus = ['aktif', 'lulus', 'nonaktif', 'pindah'];
    const id = Number(data.id) || 0;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const classRow = await postgres.query('SELECT id,tahun_ajaran_id FROM kelas WHERE id=$1', [classId]);
      if (!classRow.rows[0]) throw new Error('Kelas tidak ditemukan.');
      if (clean(data.nisn)) {
        const sameNisn = await postgres.query(
          'SELECT id,nama FROM siswa WHERE id<>$1 AND nisn=$2 LIMIT 1',
          [id, clean(data.nisn)]
        );
        if (sameNisn.rows[0]) throw new Error(`NISN ${clean(data.nisn)} sudah dipakai oleh ${sameNisn.rows[0].nama}.`);
      }
      if (clean(data.nis)) {
        const sameNis = await postgres.query(
          'SELECT id,nama FROM siswa WHERE id<>$1 AND nis=$2 LIMIT 1',
          [id, clean(data.nis)]
        );
        if (sameNis.rows[0]) throw new Error(`NIS ${clean(data.nis)} sudah dipakai oleh ${sameNis.rows[0].nama}.`);
      }
      let studentId;
      if (id) {
        const existing = await postgres.query('SELECT id FROM siswa WHERE id=$1', [id]);
        if (!existing.rows[0]) throw new Error('Siswa tidak ditemukan.');
        await postgres.query(
          `UPDATE siswa SET nama=$1,nis=$2,nisn=$3,kelas_id=$4,gender=$5,tanggal_lahir=$6,parent_phone=$7
           WHERE id=$8`,
          [name, clean(data.nis), clean(data.nisn), classId, data.gender === 'P' ? 'P' : 'L',
            data.tanggal_lahir || null, clean(data.parent_phone), id]
        );
        if (validStatus.includes(String(data.status || ''))) {
          await postgres.query('UPDATE siswa SET status=$1 WHERE id=$2', [String(data.status), id]);
        }
        studentId = id;
      } else {
        const inserted = await postgres.query(
          `INSERT INTO siswa(nama,nis,nisn,kelas_id,gender,tanggal_lahir,parent_phone,status,tahun_ajaran_id,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,'aktif',$8,$9) RETURNING id`,
          [name, clean(data.nis), clean(data.nisn), classId, data.gender === 'P' ? 'P' : 'L',
            data.tanggal_lahir || null, clean(data.parent_phone),
            classRow.rows[0].tahun_ajaran_id || null, now()]
        );
        studentId = Number(inserted.rows[0].id);
      }
      const year = await resolveYear(tenantId);
      const yearId = year.active ? Number(year.active.id) : null;
      if (yearId) {
        await postgres.query(
          `INSERT INTO siswa_kelas(siswa_id,kelas_id,ta_id,created_at) VALUES($1,$2,$3,$4)
           ON CONFLICT(siswa_id,ta_id) DO UPDATE SET kelas_id=EXCLUDED.kelas_id`,
          [studentId, classId, yearId, now()]
        );
      }
      await identity.recordTenantAudit(tenantId, user, id ? 'UBAH' : 'TAMBAH', 'siswa',
        `${id ? 'Memperbarui' : 'Menambah'} siswa ${name}`, ip);
      return { id: studentId };
    }));
  }

  async function importStudents(tenantId, user, source, ip = '') {
    const rows = Array.isArray(source) ? source : [];
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const year = await resolveYear(tenantId);
      const yearId = year.selected ? Number(year.selected.id) : null;
      let insertedCount = 0;
      let skipped = 0;
      for (const row of rows) {
        if (!row || row.error || row.skip || !row.kelas_id) {
          skipped++;
          continue;
        }
        const name = clean(row.nama);
        const classId = Number(row.kelas_id);
        if (!name || !Number.isSafeInteger(classId) || classId <= 0) {
          skipped++;
          continue;
        }
        const classroom = await postgres.query(
          `SELECT id FROM kelas
           WHERE id=$1 AND ($2::bigint IS NULL OR tahun_ajaran_id=$2 OR tahun_ajaran_id IS NULL)`,
          [classId, yearId]
        );
        if (!classroom.rows[0]) {
          throw new Error(`Kelas tujuan siswa "${name}" tidak ditemukan pada tahun pelajaran aktif.`);
        }
        const nis = clean(row.nis);
        const nisn = clean(row.nisn);
        const dob = clean(row.tanggal_lahir);
        const phone = clean(row.parent_phone);
        const normalizedPhone = phone ? normalizePhone(phone) : '';
        const parsedDob = dob ? new Date(`${dob}T00:00:00.000Z`) : null;
        if (dob && (!/^\d{4}-\d{2}-\d{2}$/.test(dob)
          || Number.isNaN(parsedDob.getTime()) || parsedDob.toISOString().slice(0, 10) !== dob)) {
          skipped++;
          continue;
        }
        if (phone && !normalizedPhone) {
          skipped++;
          continue;
        }
        const duplicate = await postgres.query(
          `SELECT id FROM siswa WHERE ($1<>'' AND nis=$1) OR ($2<>'' AND nisn=$2)
           OR (lower(trim(nama))=lower(trim($3)) AND kelas_id=$4) LIMIT 1`,
          [nis, nisn, name, classId]
        );
        if (duplicate.rows.length) {
          skipped++;
          continue;
        }
        const inserted = await postgres.query(
          `INSERT INTO siswa(nama,nis,nisn,kelas_id,gender,tanggal_lahir,parent_phone,status,tahun_ajaran_id,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,'aktif',$8,$9) RETURNING id`,
          [name, nis, nisn, classId, row.gender === 'P' ? 'P' : 'L',
            dob, normalizedPhone, yearId, now()]
        );
        if (yearId) {
          await postgres.query(
            `INSERT INTO siswa_kelas(siswa_id,kelas_id,ta_id,created_at) VALUES($1,$2,$3,$4)
             ON CONFLICT(siswa_id,ta_id) DO UPDATE SET kelas_id=EXCLUDED.kelas_id`,
            [Number(inserted.rows[0].id), classId, yearId, now()]
          );
        }
        insertedCount++;
      }
      await identity.recordTenantAudit(
        tenantId, user, 'IMPORT', 'siswa',
        `Import data siswa: ${insertedCount} baris masuk`, ip
      );
      return { ok: true, masuk: insertedCount, dilewati: skipped };
    }));
  }

  async function bulkStudents(tenantId, user, ids, action, targetClassId, ip = '') {
    const studentIds = [...new Set((ids || []).map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!studentIds.length) {
      const error = new Error('Pilih minimal satu siswa terlebih dahulu.');
      error.statusCode = 400;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        'SELECT id,nama,kelas_id FROM siswa WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [studentIds]
      );
      const rows = result.rows;
      if (!rows.length) {
        const error = new Error('Siswa yang dipilih tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      if (user.role === 'wali_kelas') {
        const assigned = await postgres.query(
          'SELECT id FROM kelas WHERE wali_id=$1', [Number(user.id)]
        );
        const allowedClasses = new Set(assigned.rows.map(row => Number(row.id)));
        if (rows.some(row => !allowedClasses.has(Number(row.kelas_id)))) {
          const error = new Error('Sebagian siswa berada di kelas yang bukan Anda ampu.');
          error.statusCode = 403;
          throw error;
        }
      }
      if (action === 'kelas') {
        const classId = Number(targetClassId) || 0;
        const target = classId
          ? await postgres.query('SELECT id,nama,tahun_ajaran_id FROM kelas WHERE id=$1', [classId])
          : { rows: [] };
        if (!target.rows[0]) throw new Error('Pilih kelas tujuan terlebih dahulu.');
        const year = await resolveYear(tenantId);
        const yearId = Number(target.rows[0].tahun_ajaran_id || (year.active && year.active.id)) || null;
        for (const student of rows) {
          await postgres.query('UPDATE siswa SET kelas_id=$1 WHERE id=$2', [classId, student.id]);
          if (yearId) {
            await postgres.query(
              `INSERT INTO siswa_kelas(siswa_id,kelas_id,ta_id,created_at) VALUES($1,$2,$3,$4)
               ON CONFLICT(siswa_id,ta_id) DO UPDATE SET kelas_id=EXCLUDED.kelas_id`,
              [student.id, classId, yearId, now()]
            );
          }
        }
        await identity.recordTenantAudit(
          tenantId, user, 'UBAH', 'siswa',
          `Pindah kelas masal: ${rows.length} siswa → ${target.rows[0].nama}`, ip
        );
        return {
          ok: true, jumlah: rows.length,
          pesan: `${rows.length} siswa dipindahkan ke ${target.rows[0].nama}.`
        };
      }
      if (action !== 'delete') throw new Error('Aksi masal tidak dikenali.');
      let trashCount = 0;
      for (const student of rows) {
        const full = await postgres.query('SELECT * FROM siswa WHERE id=$1', [student.id]);
        for (const table of ['kejadian', 'tindak_lanjut', 'jurnal']) {
          const childRows = await postgres.query(
            `SELECT * FROM "${table}" WHERE siswa_id=$1 ORDER BY id`, [student.id]
          );
          for (const child of childRows.rows) {
            const label = `${student.nama} — ${child.judul || child.jenis || child.keterangan || ''}`;
            await addTrashRecord(user, table, child, label);
            await postgres.query(`DELETE FROM "${table}" WHERE id=$1`, [child.id]);
            trashCount++;
          }
        }
        await addTrashRecord(user, 'siswa', full.rows[0], student.nama);
        await postgres.query('DELETE FROM siswa WHERE id=$1', [student.id]);
        trashCount++;
      }
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'siswa',
        `Hapus masal ${rows.length} siswa → Kotak Sampah`, ip
      );
      return {
        ok: true, jumlah: rows.length, ke_sampah: trashCount,
        pesan: `${rows.length} siswa dipindahkan ke Kotak Sampah (dapat dipulihkan dalam 30 hari).`
      };
    }));
  }

  async function deleteStudent(tenantId, user, id, ip = '') {
    const result = await bulkStudents(tenantId, user, [id], 'delete', null, ip);
    return { ok: true, ke_sampah: result.ke_sampah };
  }

  async function saveClass(tenantId, user, data = {}, normalizeLevel, ip = '') {
    const name = clean(data.nama);
    if (!name) throw new Error('Nama kelas wajib diisi.');
    const id = Number(data.id) || 0;
    const targetHours = data.target_jam === undefined || clean(data.target_jam) === ''
      ? null : Math.round(Number(data.target_jam));
    if (targetHours !== null && (!Number.isFinite(targetHours) || targetHours < 0 || targetHours > 80)) {
      throw new Error('Target jam pelajaran kelas harus antara 0 dan 80 jam (0 = ikut standar sekolah).');
    }
    const settingsRow = await settings(tenantId);
    const level = normalizeLevel(data.tingkat, name, settingsRow);
    const waliId = Number(data.wali_id) || null;
    const major = clean(data.jurusan);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      if (id) {
        const existing = await postgres.query('SELECT id FROM kelas WHERE id=$1', [id]);
        if (!existing.rows[0]) throw new Error('Kelas tidak ditemukan.');
        await postgres.query(
          'UPDATE kelas SET nama=$1,tingkat=$2,jurusan=$3,wali_id=$4,target_jam=$5 WHERE id=$6',
          [name, level, major, waliId, targetHours, id]
        );
        await identity.recordTenantAudit(tenantId, user, 'UBAH', 'kelas',
          `Memperbarui kelas ${name}${targetHours ? ` (target ${targetHours} jam/pekan)` : ''}`, ip);
        return { id };
      }
      const year = await resolveYear(tenantId, data.tahun_ajaran_id);
      const yearId = year.selected ? Number(year.selected.id) : null;
      const order = await postgres.query(
        'SELECT COALESCE(MAX(urut),0) AS max FROM kelas WHERE tahun_ajaran_id IS NOT DISTINCT FROM $1::bigint',
        [yearId]
      );
      const inserted = await postgres.query(
        `INSERT INTO kelas(nama,tingkat,jurusan,wali_id,urut,created_at,tahun_ajaran_id,target_jam)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [name, level, major, waliId, Number(order.rows[0].max || 0) + 1, now(), yearId, targetHours]
      );
      const classId = Number(inserted.rows[0].id);
      await identity.recordTenantAudit(tenantId, user, 'TAMBAH', 'kelas',
        `Menambah kelas ${name} (tingkat ${level})`, ip);
      return { id: classId };
    }));
  }

  async function importClasses(tenantId, user, source, ip = '') {
    const rows = Array.isArray(source) ? source : [];
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const year = await resolveYear(tenantId);
      const yearId = year.selected ? Number(year.selected.id) : null;
      const levelResult = await yearList(tenantId);
      const levels = new Set(levelResult.tingkat.list.map(value => String(value).toLowerCase()));
      const order = await postgres.query(
        'SELECT COALESCE(MAX(urut),0) AS max FROM kelas WHERE tahun_ajaran_id IS NOT DISTINCT FROM $1::bigint',
        [yearId]
      );
      let nextOrder = Number(order.rows[0].max || 0);
      let insertedCount = 0;
      let skipped = 0;
      for (const row of rows) {
        if (!row || row.error || row.skip) {
          skipped++;
          continue;
        }
        const name = clean(row.nama);
        const level = clean(row.tingkat);
        if (!name || !levels.has(level.toLowerCase())) {
          skipped++;
          continue;
        }
        const duplicate = await postgres.query(
          `SELECT id FROM kelas
           WHERE lower(trim(nama))=lower(trim($1))
             AND (tahun_ajaran_id=$2 OR tahun_ajaran_id IS NULL) LIMIT 1`,
          [name, yearId]
        );
        if (duplicate.rows.length) {
          skipped++;
          continue;
        }
        const waliId = Number(row.wali_id) || null;
        if (waliId) {
          const wali = await postgres.query(
            "SELECT id FROM users WHERE id=$1 AND role='wali_kelas' AND aktif=1", [waliId]
          );
          if (!wali.rows.length) {
            skipped++;
            continue;
          }
        }
        await postgres.query(
          `INSERT INTO kelas(nama,tingkat,jurusan,wali_id,urut,created_at,tahun_ajaran_id)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [name, level, clean(row.jurusan), waliId, ++nextOrder, now(), yearId]
        );
        insertedCount++;
      }
      await identity.recordTenantAudit(
        tenantId, user, 'IMPORT', 'kelas',
        `Import data kelas: ${insertedCount} baris masuk`, ip
      );
      return { ok: true, masuk: insertedCount, dilewati: skipped };
    }));
  }

  async function deleteClass(tenantId, user, id, ip = '') {
    const classId = Number(id);
    if (!Number.isSafeInteger(classId) || classId <= 0) {
      const error = new Error('Kelas tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query('SELECT * FROM kelas WHERE id=$1 FOR UPDATE', [classId]);
      const classroom = result.rows[0];
      if (!classroom) {
        const error = new Error('Kelas tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const activeStudents = await postgres.query(
        "SELECT COUNT(*) AS jumlah FROM siswa WHERE kelas_id=$1 AND status='aktif'", [classId]
      );
      const count = Number(activeStudents.rows[0].jumlah) || 0;
      if (count) throw new Error(`Kelas masih memiliki ${count} siswa aktif. Pindahkan siswa terlebih dahulu.`);
      await addTrashRecord(user, 'kelas', classroom, classroom.nama);
      await postgres.query('DELETE FROM kelas WHERE id=$1', [classId]);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'kelas', `Menghapus kelas ${classroom.nama} → Kotak Sampah`, ip
      );
      return { ok: true };
    }));
  }

  async function deleteClasses(tenantId, user, ids, ip = '') {
    const classIds = [...new Set((ids || []).map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!classIds.length) {
      const error = new Error('Pilih minimal satu kelas terlebih dahulu.');
      error.statusCode = 400;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        'SELECT * FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [classIds]
      );
      const classes = result.rows;
      if (classes.length !== classIds.length) {
        const error = new Error('Satu atau beberapa kelas tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const usage = await postgres.query(
        `SELECT kelas_id,COUNT(*) AS jumlah FROM siswa
         WHERE kelas_id=ANY($1::bigint[]) AND status='aktif' GROUP BY kelas_id`,
        [classIds]
      );
      if (usage.rows.length) {
        const counts = new Map(usage.rows.map(row => [Number(row.kelas_id), Number(row.jumlah)]));
        const usedClasses = classes.filter(row => counts.has(Number(row.id)));
        const detail = usedClasses.map(row => `${row.nama} (${counts.get(Number(row.id))} siswa aktif)`).join(', ');
        throw new Error(`Kelas masih memiliki siswa aktif: ${detail}. Pindahkan siswa terlebih dahulu.`);
      }
      for (const classroom of classes) {
        await addTrashRecord(user, 'kelas', classroom, classroom.nama);
        await postgres.query('DELETE FROM kelas WHERE id=$1', [classroom.id]);
        await identity.recordTenantAudit(
          tenantId, user, 'HAPUS', 'kelas', `Menghapus kelas ${classroom.nama} → Kotak Sampah`, ip
        );
      }
      return {
        ok: true, dihapus: classes.length,
        pesan: `${classes.length} kelas dipindahkan ke Kotak Sampah.`
      };
    }));
  }

  async function saveCategory(tenantId, user, data = {}, ip = '') {
    const name = clean(data.nama);
    if (!name) throw new Error('Nama kategori wajib diisi.');
    const kind = data.jenis === 'prestasi' ? 'prestasi' : 'pelanggaran';
    const points = Math.max(0, Math.round(Number(data.poin) || 0));
    if (!points) throw new Error('Poin harus lebih dari 0.');
    const description = clean(data.keterangan);
    const id = Number(data.id) || 0;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      if (id) {
        const existing = await postgres.query('SELECT * FROM kategori WHERE id=$1', [id]);
        const previous = existing.rows[0];
        if (!previous) throw new Error('Kategori tidak ditemukan.');
        if (previous.auto_key && kind !== 'pelanggaran') {
          throw new Error('Kategori otomatis dari absensi harus tetap berjenis pelanggaran — hanya besaran poinnya yang dapat diubah.');
        }
        await postgres.query(
          'UPDATE kategori SET nama=$1,jenis=$2,poin=$3,keterangan=$4,aktif=$5 WHERE id=$6',
          [name, kind, points, description, data.aktif === 0 || data.aktif === '0' ? 0 : 1, id]
        );
      } else {
        const order = await postgres.query('SELECT COALESCE(MAX(urut),0) AS max FROM kategori');
        const inserted = await postgres.query(
          'INSERT INTO kategori(nama,jenis,poin,keterangan,aktif,urut) VALUES($1,$2,$3,$4,1,$5) RETURNING id',
          [name, kind, points, description, Number(order.rows[0].max || 0) + 1]
        );
        const newId = Number(inserted.rows[0].id);
        await identity.recordTenantAudit(tenantId, user, 'TAMBAH', 'kategori',
          `Menambah kategori ${kind} ${name} (${points} poin)`, ip);
        return { id: newId };
      }
      await identity.recordTenantAudit(tenantId, user, 'UBAH', 'kategori',
        `Memperbarui kategori ${name}`, ip);
      return { id };
    }));
  }

  async function importCategories(tenantId, user, source, ip = '') {
    const rows = Array.isArray(source) ? source : [];
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const maximum = await postgres.query('SELECT COALESCE(MAX(urut),0) AS max FROM kategori');
      let order = Number(maximum.rows[0].max || 0);
      let insertedCount = 0;
      let skipped = 0;
      for (const row of rows) {
        if (!row || row.error || row.skip) {
          skipped++;
          continue;
        }
        const name = clean(row.nama);
        const kind = row.jenis === 'prestasi' ? 'prestasi' : 'pelanggaran';
        const points = Math.round(Number(row.poin) || 0);
        if (!name || points <= 0) {
          skipped++;
          continue;
        }
        const duplicate = await postgres.query(
          'SELECT id FROM kategori WHERE lower(trim(nama))=lower(trim($1)) AND jenis=$2 LIMIT 1',
          [name, kind]
        );
        if (duplicate.rows.length) {
          skipped++;
          continue;
        }
        await postgres.query(
          'INSERT INTO kategori(nama,jenis,poin,keterangan,aktif,urut) VALUES($1,$2,$3,$4,1,$5)',
          [name, kind, Math.min(1000, points), clean(row.keterangan), ++order]
        );
        insertedCount++;
      }
      await identity.recordTenantAudit(
        tenantId, user, 'IMPORT', 'kategori',
        `Import kategori poin: ${insertedCount} baris masuk${skipped ? `, ${skipped} dilewati` : ''}`,
        ip
      );
      return { ok: true, masuk: insertedCount, dilewati: skipped };
    }));
  }

  async function deleteCategory(tenantId, user, id, ip = '') {
    const categoryId = Number(id);
    if (!Number.isSafeInteger(categoryId) || categoryId <= 0) {
      const error = new Error('Kategori tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        'SELECT * FROM kategori WHERE id=$1 FOR UPDATE', [categoryId]
      );
      const category = result.rows[0];
      if (!category) {
        const error = new Error('Kategori tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      if (category.auto_key) {
        throw new Error('Kategori otomatis dari absensi tidak dapat dihapus — ubah besaran poinnya saja agar sinkronisasi absensi tetap berjalan.');
      }
      await postgres.query('DELETE FROM kategori WHERE id=$1', [categoryId]);
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'kategori', `Menghapus kategori ${category.nama}`, ip
      );
      return { ok: true };
    }));
  }

  async function deleteCategories(tenantId, user, ids, ip = '') {
    const categoryIds = [...new Set((ids || []).map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!categoryIds.length) {
      const error = new Error('Pilih minimal satu kategori terlebih dahulu.');
      error.statusCode = 400;
      throw error;
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        'SELECT * FROM kategori WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [categoryIds]
      );
      const rows = result.rows;
      if (!rows.length) {
        const error = new Error('Kategori tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const automatic = rows.filter(row => row.auto_key);
      if (automatic.length) {
        throw new Error(
          `Kategori otomatis tidak dapat dihapus: ${automatic.map(row => row.nama).join(', ')}. Ubah poinnya saja.`
        );
      }
      await postgres.query('DELETE FROM kategori WHERE id=ANY($1::bigint[])', [rows.map(row => row.id)]);
      const names = rows.map(row => row.nama).join(', ');
      await identity.recordTenantAudit(
        tenantId, user, 'HAPUS', 'kategori', `Hapus ${rows.length} kategori masal: ${names}`, ip
      );
      return {
        ok: true, jumlah: rows.length, pesan: `${rows.length} kategori dihapus.`
      };
    }));
  }

  async function dumpAll(tenantId, redactSettings = rows => rows) {
    const data = await inTenant(tenantId, async () => {
      const output = {};
      const tables = await postgres.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema=current_schema() AND table_type='BASE TABLE'
           AND table_name NOT IN ('sesi','tenant_backup_snapshot')
         ORDER BY table_name`
      );
      for (const { table_name: table } of tables.rows) {
        if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('Nama tabel backup tidak valid.');
        output[table] = (await postgres.query(`SELECT * FROM "${table}"`)).rows;
      }
      return output;
    });
    if (Array.isArray(data.settings)) data.settings = redactSettings('settings', data.settings);
    return {
      app: 'tata-tertib-sekolah', versi: 2, dibuat: now(),
      jumlah: Object.fromEntries(Object.entries(data).map(([key, rows]) => [key, rows.length])),
      tabel: data
    };
  }

  async function validateBackup(payload, tenantId = null) {
    if (!payload || payload.app !== 'tata-tertib-sekolah'
      || !payload.tabel || typeof payload.tabel !== 'object' || Array.isArray(payload.tabel)) {
      throw new Error('Berkas bukan backup aplikasi ini (penanda "app" tidak sesuai).');
    }
    const tables = await postgres.withSchema('tenant_template', async () => {
      const result = await postgres.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema=current_schema() AND table_type='BASE TABLE'
           AND table_name NOT IN ('sesi','tenant_backup_snapshot')`
      );
      return result.rows.map(row => row.table_name);
    });
    const submitted = Object.keys(payload.tabel);
    const unknown = submitted.filter(table => !tables.includes(table));
    if (unknown.length) throw new Error(`Backup memuat tabel yang tidak didukung: ${unknown.slice(0, 5).join(', ')}.`);
    let submittedRows = 0;
    for (const table of submitted) {
      if (!Array.isArray(payload.tabel[table])) throw new Error(`Data tabel ${table} harus berupa daftar.`);
      submittedRows += payload.tabel[table].length;
      if (payload.tabel[table].some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error(`Ada baris backup ${table} yang tidak valid.`);
      }
    }
    if (submittedRows > 1_000_000) throw new Error('Backup melebihi batas 1.000.000 baris.');
    if (tenantId) {
      const targetTables = await inTenant(tenantId, async () => {
        const result = await postgres.query(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema=current_schema() AND table_type='BASE TABLE'
             AND table_name NOT IN ('sesi','tenant_backup_snapshot')`
        );
        return new Set(result.rows.map(row => row.table_name));
      });
      const missing = submitted.filter(table => !targetTables.has(table));
      if (missing.length) throw new Error(`Schema tenant belum memiliki tabel: ${missing.slice(0, 5).join(', ')}.`);
    }
    return submittedRows;
  }

  async function restoreAll(tenantId, payload, user, ip = '') {
    await validateBackup(payload, tenantId);
    const tables = await inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema=current_schema() AND table_type='BASE TABLE'
           AND table_name NOT IN ('sesi','tenant_backup_snapshot')
         ORDER BY table_name`
      );
      return result.rows.map(row => row.table_name);
    });
    const snapshot = await dumpAll(tenantId);
    const result = await inTenant(tenantId, async () => postgres.transaction(async () => {
      await postgres.query(
        `CREATE TABLE IF NOT EXISTS tenant_backup_snapshot (
           id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
           created_at TEXT NOT NULL,
           payload JSONB NOT NULL
         )`
      );
      await postgres.query(
        'INSERT INTO tenant_backup_snapshot(created_at,payload) VALUES($1,$2::jsonb)',
        [now(), JSON.stringify(snapshot)]
      );
      await postgres.query(
        `DELETE FROM tenant_backup_snapshot WHERE id NOT IN
         (SELECT id FROM tenant_backup_snapshot ORDER BY id DESC LIMIT 3)`
      );
      for (const table of tables.slice().reverse()) {
        if (Array.isArray(payload.tabel[table])) await postgres.query(`DELETE FROM "${table}"`);
      }
      let total = 0;
      for (const table of tables) {
        const rows = payload.tabel[table];
        if (!Array.isArray(rows) || !rows.length) continue;
        const columnsResult = await postgres.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position`,
          [table]
        );
        const allowed = new Set(columnsResult.rows.map(row => row.column_name));
        if (!allowed.size) throw new Error(`Tabel backup ${table} tidak ditemukan pada schema tenant.`);
        for (const row of rows) {
          const entries = Object.entries(row).filter(([key, value]) => allowed.has(key) && value !== undefined);
          if (!entries.length) throw new Error(`Baris backup ${table} tidak memiliki kolom yang dikenal.`);
          const names = entries.map(([key]) => `"${key}"`).join(',');
          const placeholders = entries.map((_, index) => `$${index + 1}`).join(',');
          await postgres.query(
            `INSERT INTO "${table}" (${names}) VALUES (${placeholders})`,
            entries.map(([, value]) => value)
          );
          total++;
        }
        if (allowed.has('id')) {
          await postgres.query(
            `SELECT setval(pg_get_serial_sequence($1,'id'),COALESCE(MAX(id),1),COUNT(*)>0)
             FROM "${table}"`,
            [`${schemaOf(tenantId)}.${table}`]
          );
        }
      }
      return { total };
    }));
    await identity.recordTenantAudit(
      tenantId, user, 'RESTORE', 'pengaturan',
      `Memulihkan database dari berkas JSON (${result.total} baris)`, ip
    );
    return { ...result, snapshot: 'tersimpan' };
  }

  async function resetPreview(tenantId, requestedYear) {
    const yearId = Number(requestedYear) || 0;
    const year = await inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT id,nama FROM tahun_ajaran WHERE id=$1', [yearId]);
      return result.rows[0] || null;
    });
    if (!year) {
      const error = new Error('Tahun pelajaran tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    return inTenant(tenantId, async () => {
      const count = async (table, where = '', values = []) => {
        const result = await postgres.query(`SELECT COUNT(*) AS count FROM "${table}"${where}`, values);
        return Number(result.rows[0].count) || 0;
      };
      return {
        ta: year,
        jumlah: {
          kejadian: await count('kejadian', ' WHERE ta_id=$1', [yearId]),
          jurnal: await count('jurnal', ' WHERE ta_id=$1', [yearId]),
          tindak_lanjut: await count('tindak_lanjut', ' WHERE ta_id=$1', [yearId]),
          surat_log: await count('surat_log'),
          wa_log: await count('wa_log'),
          siswa: await count('siswa', " WHERE status='aktif'")
        }
      };
    });
  }

  async function resetYear(tenantId, user, requestedYear, requestedScopes, ip = '') {
    const yearId = Number(requestedYear) || 0;
    if (!Number.isSafeInteger(yearId) || yearId <= 0) {
      const error = new Error('Tahun pelajaran tidak ditemukan.');
      error.statusCode = 404;
      throw error;
    }
    const allowed = new Set((dbm.RESET_SCOPE || []).map(item => item.key));
    const scopes = [...new Set((Array.isArray(requestedScopes) ? requestedScopes : [])
      .map(clean).filter(Boolean))];
    if (!scopes.length) throw new Error('Pilih minimal satu bagian data yang akan direset.');
    const unknown = scopes.filter(scope => !allowed.has(scope));
    if (unknown.length) throw new Error(`Bagian reset tidak dikenal: ${unknown.join(', ')}.`);

    return inTenant(tenantId, () => postgres.transaction(async () => {
      const yearResult = await postgres.query(
        'SELECT id,nama FROM tahun_ajaran WHERE id=$1 FOR UPDATE', [yearId]
      );
      const year = yearResult.rows[0];
      if (!year) {
        const error = new Error('Tahun pelajaran tidak ditemukan.');
        error.statusCode = 404;
        throw error;
      }
      const snapshot = await dumpAll(tenantId);
      await postgres.query(
        `CREATE TABLE IF NOT EXISTS tenant_backup_snapshot (
           id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
           created_at TEXT NOT NULL,
           payload JSONB NOT NULL
         )`
      );
      await postgres.query(
        'INSERT INTO tenant_backup_snapshot(created_at,payload) VALUES($1,$2::jsonb)',
        [now(), JSON.stringify(snapshot)]
      );
      await postgres.query(
        `DELETE FROM tenant_backup_snapshot WHERE id NOT IN
         (SELECT id FROM tenant_backup_snapshot ORDER BY id DESC LIMIT 3)`
      );

      let total = 0;
      const remove = async (table, where = '', values = []) => {
        const result = await postgres.query(`DELETE FROM "${table}"${where}`, values);
        total += Number(result.rowCount) || 0;
      };
      if (scopes.includes('kejadian')) await remove('kejadian', ' WHERE ta_id=$1', [yearId]);
      if (scopes.includes('jurnal')) await remove('jurnal', ' WHERE ta_id=$1', [yearId]);
      if (scopes.includes('tindak_lanjut')) await remove('tindak_lanjut', ' WHERE ta_id=$1', [yearId]);
      if (scopes.includes('surat_log')) await remove('surat_log');
      if (scopes.includes('wa_log')) await remove('wa_log');

      await identity.recordTenantAudit(
        tenantId, user, 'RESET', 'pengaturan',
        `Reset data tahun pelajaran ${year.nama || yearId} (${scopes.join(', ')}) — ${total} baris dihapus`,
        ip
      );
      return { total, snapshot: 'tersimpan', scopes };
    }));
  }

  async function mobileNavigation(tenantId) {
    const values = await settings(tenantId);
    const stored = parseJson(values.bottom_nav, {});
    const roles = (dbm.ROLES || []).map(role => ({ key: role, label: dbm.ROLE_LABEL[role] }));
    const config = Object.fromEntries((dbm.ROLES || []).map(role => [
      role, Array.isArray(stored[role]) ? stored[role] : (dbm.BOTTOM_NAV_DEFAULT[role] || [])
    ]));
    return {
      roles,
      features: (dbm.FEATURES || []).map(feature => ({
        key: feature.key, label: feature.label, grup: feature.grup
      })),
      nav: navFor(values),
      config,
      defaults: dbm.BOTTOM_NAV_DEFAULT,
      max: dbm.BOTTOM_NAV_MAX
    };
  }

  async function setMobileNavigation(tenantId, user, role, keys, ip = '') {
    if (!(dbm.ROLES || []).includes(role)) throw new Error('Role tidak dikenal.');
    if (!Array.isArray(keys) || !keys.length) {
      throw new Error('Pilih minimal satu menu untuk navigasi bawah.');
    }
    const unknown = keys.filter(key => !(dbm.FEATURES || []).some(feature => feature.key === key));
    if (unknown.length) throw new Error(`Menu tidak dikenal: ${unknown.join(', ')}.`);
    if (keys.length > Number(dbm.BOTTOM_NAV_MAX)) {
      throw new Error(`Maksimal ${dbm.BOTTOM_NAV_MAX} tombol navigasi bawah.`);
    }
    const values = await settings(tenantId);
    const stored = parseJson(values.bottom_nav, {});
    stored[role] = [...new Set(keys)];
    await inTenant(tenantId, () => postgres.transaction(async () => {
      const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES('bottom_nav',$1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [JSON.stringify(stored), tenantCode.rows[0].tenant_kode]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'nav_mobile',
        `Navigasi bawah role ${dbm.ROLE_LABEL[role]}: ${stored[role].join(' → ')}`, ip
      );
    }));
    return mobileNavigation(tenantId);
  }

  async function resetMobileNavigation(tenantId, user, role, ip = '') {
    if (!(dbm.ROLES || []).includes(role)) throw new Error('Role tidak dikenal.');
    const values = await settings(tenantId);
    const stored = parseJson(values.bottom_nav, {});
    stored[role] = dbm.BOTTOM_NAV_DEFAULT[role] || [];
    await inTenant(tenantId, () => postgres.transaction(async () => {
      const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES('bottom_nav',$1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [JSON.stringify(stored), tenantCode.rows[0].tenant_kode]
      );
      await identity.recordTenantAudit(
        tenantId, user, 'UBAH', 'nav_mobile',
        `Navigasi bawah role ${dbm.ROLE_LABEL[role]} dikembalikan ke bawaan`, ip
      );
    }));
    return mobileNavigation(tenantId);
  }

  async function saveSettingValues(tenantId, user, values, ip = '', action = 'UBAH PENGATURAN') {
    const entries = Object.entries(values || {}).map(([key, value]) => [
      clean(key), value === null || value === undefined ? '' : String(value)
    ]);
    if (!entries.length) return;
    await inTenant(tenantId, () => postgres.transaction(async () => {
      const tenantCode = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
      if (!tenantCode.rows[0]) throw new Error('Pengaturan sekolah belum memiliki kode tenant.');
      for (const [key, value] of entries) {
        if (!/^[a-z][a-z0-9_]{0,100}$/.test(key)) throw new Error('Nama pengaturan tidak valid.');
        await postgres.query(
          `INSERT INTO settings(key,value,tenant_kode) VALUES($1,$2,$3)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
          [key, value, tenantCode.rows[0].tenant_kode]
        );
      }
      await identity.recordTenantAudit(tenantId, user, action, 'pengaturan',
        `Memperbarui pengaturan: ${entries.map(([key]) => key).join(', ')}`, ip);
    }));
  }

  return Object.freeze({
    settings, years, resolveYear, bootstrap, master, classesFor, categoriesFor, categories, importCatalogs,
    subjectImportCatalogs, subjectRows, scheduleSettings, saveScheduleSettings, scheduleMatrix,
    saveSubject, deleteSubject, importSubjects,
    levelSettings, saveLevelSettings, applyLevelSettings,
    addUpload, uploadList, deleteUploads,
    students, dashboard, incidents, saveIncident, deleteIncident, deleteIncidents,
    trashList, restoreTrash, purgeTrash,
    followUps, saveFollowUp, deleteFollowUp,
    journals, saveJournal, users, usernames, importUsers, saveUser, deleteUsers, savePermission,
    saveProfile, settingsView, saveSettings, saveSettingValues, saveNavigation, setActiveYear,
    yearList, saveYear, yearImpact, deleteYear, yearPromotionPreview, promoteYear,
    students, reportRows, studentOptions, detection, activityHistory, deleteActivityHistory,
    analytics, disciplineCalendar, setupChecklist, orphanData, deleteOrphans,
    studentDetail, waStudents, publicStudentCheck, issueStudentLetter, saveStudent, importStudents, bulkStudents, deleteStudent,
    saveClass, importClasses, deleteClass, deleteClasses,
    saveCategory, importCategories, deleteCategory, deleteCategories, dumpAll,
    validateBackup, restoreAll, resetPreview, resetYear,
    mobileNavigation, setMobileNavigation, resetMobileNavigation
  });
}

module.exports = { createPostgresTenantData };
