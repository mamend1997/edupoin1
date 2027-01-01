'use strict';

module.exports = function mountPostgresSuperBackupRoutes(api) {
  const {
    get, post, json, fail, readBody, guardSuper, controlPlane, tenantData,
    postgres, telegramBackup, sendFile, lib, unzipEntries, env = {}
  } = api;
  const maxEncodedBytes = 70 * 1024 * 1024;

  function auditName(req) {
    const context = api.contextOf(req);
    return String(context && context.user && context.user.nama || 'Super Admin');
  }

  function csvOf(rows) {
    if (!rows.length) return '';
    const columns = Object.keys(rows[0]);
    const escape = value => {
      const text = value === undefined || value === null ? '' : String(value);
      return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    return [columns.join(','), ...rows.map(row => columns.map(column => escape(row[column])).join(','))].join('\r\n');
  }

  function totalRows(dump) {
    return Object.values(dump && dump.tabel || {}).reduce(
      (sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0
    );
  }

  async function createArchive() {
    const control = await controlPlane.dumpControlPlane(
      (table, rows) => telegramBackup.redactSettingRows(table, rows)
    );
    const files = [
      { name: 'README.txt', data: `Backup platform EduPoin\nDibuat: ${control.dibuat}\n` },
      { name: 'saas/database.json', data: JSON.stringify(control, null, 1) }
    ];
    const tenants = await controlPlane.tenantList();
    let rows = totalRows(control);
    for (const tenant of tenants) {
      const dump = await tenantData.dumpAll(tenant.id,
        (table, items) => telegramBackup.redactSettingRows(table, items));
      dump.tenant = { id: Number(tenant.id), kode: tenant.kode, nama: tenant.nama, slug: tenant.slug };
      const baseName = `sekolah/${Number(tenant.id)}-${String(tenant.kode).replace(/[^a-zA-Z0-9_-]/g, '')}-${String(tenant.slug || '').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
      files.push({ name: `${baseName}/database.json`, data: JSON.stringify(dump, null, 1) });
      for (const [table, tableRows] of Object.entries(dump.tabel)) {
        if (tableRows.length) files.push({
          name: `${baseName}/data/${table}.csv`,
          data: Buffer.from('\ufeff' + csvOf(tableRows), 'utf8')
        });
      }
      rows += totalRows(dump);
    }
    return { buffer: lib.zip(files), rows, tenants: tenants.length };
  }

  async function telegramConfig() {
    const settings = await controlPlane.settings();
    const token = String(env.TELEGRAM_BOT_TOKEN || settings.telegram_bot_token || '').trim();
    return {
      token, token_set: Boolean(token), token_masked: telegramBackup.maskSecret(token),
      chat: String(env.TELEGRAM_CHAT_ID || settings.telegram_chat_id || '').trim(),
      auto: String(settings.telegram_auto || '0') === '1',
      jam: telegramBackup.safeSchedule(settings.telegram_jam || '02:00', '02:00'),
      terakhir: String(settings.telegram_terakhir || '')
    };
  }

  function publicTelegram(config) {
    const { token, ...safe } = config;
    return safe;
  }

  function parseSystemBackup(body) {
    const encoded = String(body && body.base64 || '').replace(/^data:[^,]*,/, '');
    if (!encoded || Buffer.byteLength(encoded) > maxEncodedBytes) {
      throw new Error('Berkas backup kosong atau melebihi batas ukuran.');
    }
    const buffer = Buffer.from(encoded, 'base64');
    if (!buffer.length) throw new Error('Berkas backup tidak terbaca.');
    if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
      const payload = JSON.parse(buffer.toString('utf8'));
      if (!payload || payload.app !== 'tata-tertib-platform' || !payload.tabel) {
        throw new Error('Berkas bukan backup control plane platform ini.');
      }
      return { control: payload, tenants: [] };
    }
    const entries = unzipEntries(buffer, {
      maxEntries: 10000, maxEntryBytes: 128 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024
    });
    const names = Object.keys(entries);
    const controlName = names.find(name => /(^|\/)saas\/database\.json$/i.test(name));
    if (!controlName) throw new Error('Arsip sistem tidak memuat saas/database.json.');
    const control = JSON.parse(entries[controlName].toString('utf8'));
    if (!control || control.app !== 'tata-tertib-platform' || !control.tabel) {
      throw new Error('Berkas backup bukan control plane platform ini.');
    }
    const tenants = [];
    for (const name of names.filter(item => /^sekolah\/[^/]+\/database\.json$/i.test(item))) {
      const payload = JSON.parse(entries[name].toString('utf8'));
      if (!payload || payload.app !== 'tata-tertib-sekolah' || !payload.tenant
        || !payload.tenant.kode || !payload.tabel) {
        throw new Error(`Backup sekolah ${name} tidak memiliki identitas tenant yang valid.`);
      }
      tenants.push(payload);
    }
    return { control, tenants };
  }

  async function restoreSystem(req, body, bufferLength) {
    const parsed = parseSystemBackup(body);
    const tenantKeys = new Set();
    for (const payload of parsed.tenants) {
      const key = String(payload.tenant.kode);
      if (tenantKeys.has(key)) throw new Error(`Backup memuat data sekolah ganda untuk kode ${key}.`);
      tenantKeys.add(key);
      await tenantData.validateBackup(payload);
    }
    const previousControl = await controlPlane.dumpControlPlane();
    const previousTenants = await controlPlane.tenantList();
    const previousByCode = new Map();
    for (const tenant of previousTenants) {
      previousByCode.set(String(tenant.kode), {
        tenant, dump: await tenantData.dumpAll(tenant.id)
      });
    }
    const createdSchemas = [];
    const changedTenants = [];
    let controlChanged = false;
    let restoredRows = 0;
    try {
      const controlResult = await controlPlane.restoreControlPlane(parsed.control, auditName(req), api.ipOf(req));
      restoredRows += controlResult.rowCount;
      controlChanged = true;
      const restoredTenants = await controlPlane.tenantList();
      for (const payload of parsed.tenants) {
        const target = restoredTenants.find(item =>
          Number(item.id) === Number(payload.tenant.id)
          || String(item.kode) === String(payload.tenant.kode)
        );
        if (!target) throw new Error(`Tenant dengan kode ${payload.tenant.kode} tidak ada pada backup control plane.`);
        const schema = postgres.schemaForTenantId(target.id);
        const schemaExists = await postgres.query(
          'SELECT 1 FROM information_schema.schemata WHERE schema_name=$1', [schema]
        );
        if (!schemaExists.rowCount) {
          await postgres.ensureTenantSchema(target.id);
          createdSchemas.push(Number(target.id));
        }
        const tenantResult = await tenantData.restoreAll(target.id, payload, null, api.ipOf(req));
        restoredRows += tenantResult.total;
        changedTenants.push({ id: Number(target.id), kode: String(target.kode) });
      }
      await controlPlane.backupLog(
        'restore', 'system-backup.zip', bufferLength, 'sukses',
        `Control plane dan ${changedTenants.length} tenant dipulihkan`, 'manual', auditName(req)
      );
      return {
        tenants: changedTenants.length,
        baris: restoredRows,
        pesan: `Database platform dan ${changedTenants.length} sekolah dipulihkan. Semua sesi platform dihapus.`
      };
    } catch (error) {
      const rollbackErrors = [];
      for (const item of changedTenants.slice().reverse()) {
        const old = previousByCode.get(item.kode);
        if (!old) continue;
        try { await tenantData.restoreAll(old.tenant.id, old.dump, null, ''); }
        catch (rollbackError) { rollbackErrors.push(`tenant ${item.kode}: ${rollbackError.message}`); }
      }
      if (controlChanged) {
        try { await controlPlane.restoreControlPlane(previousControl, 'Pemulihan otomatis', ''); }
        catch (rollbackError) { rollbackErrors.push(`control plane: ${rollbackError.message}`); }
      }
      for (const tenantId of createdSchemas) {
        try { await postgres.dropTenantSchema(tenantId); }
        catch (rollbackError) { rollbackErrors.push(`schema tenant_${tenantId}: ${rollbackError.message}`); }
      }
      if (rollbackErrors.length) {
        throw new Error(`${error.message} Pemulihan otomatis juga gagal: ${rollbackErrors.join('; ')}`);
      }
      throw error;
    }
  }

  get('/api/super/backup', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    try {
      const [tenants, log, settings, sizes] = await Promise.all([
        controlPlane.tenantList(), controlPlane.backupLogList(), controlPlane.settings(),
        controlPlane.databaseSizes()
      ]);
      const token = String(env.TELEGRAM_BOT_TOKEN || settings.telegram_bot_token || '').trim();
      return json(res, 200, {
        ok: true, log,
        telegram: {
          token_set: Boolean(token), token_masked: telegramBackup.maskSecret(token),
          chat: String(env.TELEGRAM_CHAT_ID || settings.telegram_chat_id || '').trim(),
          auto: String(settings.telegram_auto || '0') === '1',
          jam: telegramBackup.safeSchedule(settings.telegram_jam || '02:00', '02:00'),
          terakhir: String(settings.telegram_terakhir || '')
        },
        ringkas: {
          sekolah: tenants.length, ukuran_db: sizes.tenants, ukuran_saas: sizes.platform
        },
        tenants: tenants.map(tenant => ({
          id: tenant.id, kode: tenant.kode, nama: tenant.nama,
          db_size: sizes.byTenant[tenant.id] || 0, db_file: `tenant_${tenant.id}`
        }))
      });
    } catch (error) {
      console.error('[postgres-super-backup] summary failed:', error.code || error.message);
      return fail(res, 503, 'Ringkasan backup PostgreSQL sementara tidak tersedia.');
    }
  });

  get('/api/super/backup/zip', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    try {
      const archive = await createArchive();
      const filename = `Backup_Platform_${telegramBackup.partsAt().stamp}.zip`;
      await controlPlane.backupLog('zip', filename, archive.buffer.length, 'sukses',
        'Unduh backup sistem PostgreSQL', 'manual', auditName(req));
      return sendFile(res, archive.buffer, 'application/zip', filename);
    } catch (error) {
      console.error('[postgres-super-backup] export failed:', error.code || error.message);
      return fail(res, 503, 'Backup sistem PostgreSQL tidak dapat dibuat.');
    }
  });

  post('/api/super/backup/telegram', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    const body = await readBody(req);
    const current = await telegramConfig();
    const token = String(body.telegram_bot_token || '').trim();
    const chat = body.telegram_chat_id === undefined
      ? current.chat : String(body.telegram_chat_id || '').trim();
    let jam;
    try {
      jam = telegramBackup.parseSchedule(
        body.telegram_jam === undefined ? current.jam : body.telegram_jam
      ).join(', ');
    } catch (error) { return fail(res, 400, error.message); }
    const auto = body.telegram_auto === undefined ? current.auto : (
      body.telegram_auto === true || body.telegram_auto === 1
      || body.telegram_auto === '1' || body.telegram_auto === 'true'
    );
    if (token.length > 256) return fail(res, 400, 'Bot token terlalu panjang.');
    if (token && !telegramBackup.isValidToken(token)) return fail(res, 400, 'Format Bot Token Telegram tidak valid.');
    if (chat.length > 128) return fail(res, 400, 'Chat ID terlalu panjang.');
    if (auto && (!(token || current.token_set) || !chat)) {
      return fail(res, 400, 'Token bot dan Chat ID wajib diisi sebelum backup otomatis diaktifkan.');
    }
    const values = {
      telegram_chat_id: chat, telegram_jam: jam, telegram_auto: auto ? '1' : '0'
    };
    if (token) values.telegram_bot_token = token;
    try {
      await controlPlane.setSettings(values, {
        oleh: auditName(req), aksi: 'UBAH BACKUP', modul: 'backup',
        detail: 'Konfigurasi backup Telegram'
      });
      return json(res, 200, {
        ok: true, telegram: publicTelegram(await telegramConfig()),
        pesan: 'Konfigurasi backup Telegram disimpan.'
      });
    } catch (error) { return fail(res, 400, error.message); }
  });

  post('/api/super/backup/telegram/uji', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    const body = await readBody(req);
    const config = await telegramConfig();
    try {
      await telegramBackup.testConnection(
        String(body.telegram_bot_token || '').trim() || config.token,
        String(body.telegram_chat_id || '').trim() || config.chat
      );
      await controlPlane.recordAudit(auditName(req), 'UJI BACKUP', 'backup', 'Pesan uji berhasil dikirim');
      return json(res, 200, { ok: true, pesan: 'Pesan uji berhasil dikirim ke Telegram.' });
    } catch (error) { return fail(res, 400, error.message); }
  });

  post('/api/super/backup/kirim', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    const config = await telegramConfig();
    if (!config.token || !config.chat) {
      return fail(res, 400, 'Simpan Token Bot dan Chat ID sebelum mengirim backup.');
    }
    const filename = `Backup_Platform_${telegramBackup.partsAt().stamp}.zip`;
    try {
      const archive = await createArchive();
      await telegramBackup.sendDocument(
        config.token, config.chat, archive.buffer, filename,
        `Backup platform ${new Date().toISOString()}`
      );
      await controlPlane.setSettings({ telegram_terakhir: new Date().toISOString() }, {
        oleh: auditName(req), aksi: 'BACKUP TELEGRAM', modul: 'backup'
      });
      await controlPlane.backupLog('telegram', filename, archive.buffer.length, 'sukses',
        'Terkirim ke Telegram', 'manual', auditName(req));
      return json(res, 200, { ok: true, pesan: 'Arsip sistem terkirim ke Telegram.' });
    } catch (error) {
      await controlPlane.backupLog('telegram', filename, 0, 'gagal', error.message,
        'manual', auditName(req));
      return fail(res, 400, error.message);
    }
  });

  get('/api/super/backup/sql', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    try {
      const control = await controlPlane.dumpControlPlane(
        (table, rows) => telegramBackup.redactSettingRows(table, rows)
      );
      const tenants = await controlPlane.tenantList();
      const entries = [{ schema: 'public', tables: control.tabel }];
      for (const tenant of tenants) {
        const dump = await tenantData.dumpAll(tenant.id,
          (table, rows) => telegramBackup.redactSettingRows(table, rows));
        entries.push({ schema: postgres.schemaForTenantId(tenant.id), tables: dump.tabel });
      }
      const quote = value => `"${String(value).replace(/"/g, '""')}"`;
      const literal = value => value === null || value === undefined
        ? 'NULL'
        : typeof value === 'number' ? String(value)
          : typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE')
            : `'${String(value).replace(/'/g, "''")}'`;
      const lines = [
        '-- Data-only PostgreSQL backup; schema must be installed from application migrations.',
        `-- dibuat: ${control.dibuat}`, 'BEGIN;'
      ];
      for (const entry of entries) {
        for (const [table, rows] of Object.entries(entry.tables)) {
          lines.push(`DELETE FROM ${quote(entry.schema)}.${quote(table)};`);
          for (const row of rows) {
            const columns = Object.keys(row);
            lines.push(`INSERT INTO ${quote(entry.schema)}.${quote(table)} (${columns.map(quote).join(',')}) VALUES (${columns.map(key => literal(row[key])).join(',')});`);
          }
          if (rows.length && Object.hasOwn(rows[0], 'id')) {
            lines.push(`SELECT setval(pg_get_serial_sequence('${entry.schema}.${table}','id'),COALESCE((SELECT MAX(id) FROM ${quote(entry.schema)}.${quote(table)}),1),EXISTS(SELECT 1 FROM ${quote(entry.schema)}.${quote(table)}));`);
          }
        }
      }
      lines.push('COMMIT;');
      const buffer = Buffer.from(lines.join('\n'), 'utf8');
      const filename = `Database_Platform_${telegramBackup.partsAt().date.replace(/-/g, '')}.sql`;
      await controlPlane.backupLog('sql', filename, buffer.length, 'sukses',
        'Ekspor data-only PostgreSQL', 'manual', auditName(req));
      return sendFile(res, buffer, 'application/sql', filename);
    } catch (error) {
      console.error('[postgres-super-backup] sql export failed:', error.code || error.message);
      return fail(res, 503, 'Ekspor SQL PostgreSQL tidak dapat dibuat.');
    }
  });

  post('/api/super/backup/restore', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    const body = await readBody(req);
    try {
      const size = Buffer.byteLength(String(body && body.base64 || ''));
      if (!size || size > maxEncodedBytes) throw new Error('Berkas backup kosong atau melebihi batas ukuran.');
      const result = await restoreSystem(req, body, size);
      return json(res, 200, { ok: true, ...result });
    } catch (error) {
      await controlPlane.backupLog('restore', String(body && body.filename || ''), 0, 'gagal',
        error.message, 'manual', auditName(req));
      return fail(res, 400, error.message);
    }
  });

  return Object.freeze({ createArchive });
};
