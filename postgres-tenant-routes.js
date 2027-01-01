'use strict';

module.exports = function mountPostgresTenantRoutes(api) {
  const { get, post, del, json, fail, readBody, contextOf, tenantData, controlPlane, dbm,
    parseDOB, normalizePhone, ipOf, identity, sendFile, sendHtml, doc,
    parseBackupPayload, telegramBackup, whatsapp, lib } = api;
  const postgresFeedback = api.postgresFeedback;
  const feedbackSchema = api.feedbackSchema;
  const userImportPreview = api.importUsersPreview;
  const studentImportPreview = api.importStudentPreview;
  const classImportPreview = api.importClassPreview;
  const categoryImportPreview = api.importCategoryPreview;
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const bool = value => value === true || value === 1 || value === '1' || value === 'on' || value === 'true';
  const today = typeof api.today === 'function'
    ? api.today : () => new Date().toISOString().slice(0, 10);
  const backupInFlight = new Set();

  async function authorized(req, res, requirements) {
    const context = contextOf(req);
    if (!context || !context.user) {
      fail(res, 401, 'Sesi sekolah berakhir. Silakan masuk kembali.');
      return null;
    }
    if (context.scope !== 'tenant') {
      fail(res, 400, 'Panel Super Admin tidak memakai endpoint akun sekolah.');
      return null;
    }
    if (!context.tenant) {
      fail(res, 404, 'Data sekolah tidak ditemukan.');
      return null;
    }
    const settings = await controlPlane.settings();
    if (bool(settings.maintenance_aktif)) {
      fail(res, 503, settings.maintenance_pesan || 'Sistem sedang dalam pemeliharaan.');
      return null;
    }
    const suspended = ['nonaktif', 'ditangguhkan'].includes(String(context.tenant.status || ''));
    const expired = Number(context.tenant.lifetime) !== 1 && context.tenant.aktif_sampai
      && String(context.tenant.aktif_sampai) < today();
    if (suspended || expired) {
      fail(res, 402, 'Masa aktif layanan sekolah sudah berakhir (akun ditangguhkan). Silakan perpanjang melalui menu Info & Layanan.');
      return null;
    }
    const roles = dbm.userRoleList(context.user);
    for (const { feature, action } of requirements) {
      if (await controlPlane.tenantFeatureAllowed(context.tenant.id, feature)
        && await controlPlane.tenantCan(context.tenant.id, roles, feature, action)) {
        return { ...context, roles };
      }
    }
    fail(res, 403, 'Anda tidak memiliki izin untuk mengakses fitur ini.');
    return null;
  }

  async function authorizedAdmin(req, res, requirements) {
    const context = await authorized(req, res, requirements);
    if (!context) return null;
    if (context.user.role !== 'admin') {
      fail(res, 403, 'Menu ini hanya untuk Administrator.');
      return null;
    }
    return context;
  }

  async function respondWithServiceError(res, error) {
    if (error && error.code) {
      console.error('[tenant-postgres] request failed:', error.code);
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    if (error && Number(error.statusCode) >= 400 && Number(error.statusCode) < 500) {
      return fail(res, Number(error.statusCode), error.message || 'Permintaan tidak valid.');
    }
    return fail(res, 400, error && error.message ? error.message : 'Permintaan tidak valid.');
  }

  function audit(context, action, description, ip) {
    if (!identity || typeof identity.recordTenantAudit !== 'function') return Promise.resolve();
    return identity.recordTenantAudit(context.tenant.id, context.user, action, 'pengaturan', description, ip);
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

  function importWorkbook(res, sheet, rows, widths, filename) {
    const buffer = lib.xlsxBuffer(sheet, rows, widths);
    return sendFile(res, buffer,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename);
  }

  async function previewImport(req, res, feature, parser, catalogLoader = tenantData.importCatalogs) {
    const context = await authorized(req, res, [{ feature, action: 'write' }]);
    if (!context) return;
    if (typeof parser !== 'function') return fail(res, 503, 'Parser impor PostgreSQL belum tersedia.');
    const body = await readBody(req);
    const encoded = String(body.base64 || '');
    if (!encoded || encoded.length > 14 * 1024 * 1024) {
      return fail(res, 400, 'Berkas kosong atau melebihi batas ukuran impor.');
    }
    try {
      const buffer = Buffer.from(encoded, 'base64');
      if (!buffer.length) return fail(res, 400, 'Berkas tidak terbaca.');
      const catalogs = await catalogLoader(context.tenant.id);
      const rows = parser(buffer, String(body.filename || 'import.xlsx'), catalogs);
      if (!rows.length) return fail(res, 400, 'Tidak ada baris data yang terdeteksi pada berkas.');
      return json(res, 200, {
        ok: true, rows, total: rows.length,
        siap: rows.filter(row => !row.error && !row.skip).length
      });
    } catch (error) { return respondWithServiceError(res, error); }
  }

  async function commitImport(req, res, feature, method) {
    const context = await authorized(req, res, [{ feature, action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData[method](
        context.tenant.id, context.user, body.rows, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  }

  async function backup(context) {
    return tenantData.dumpAll(context.tenant.id,
      (table, rows) => telegramBackup.redactSettingRows(table, rows));
  }

  async function archive(context) {
    const dump = await backup(context);
    const files = [{ name: 'database.json', data: JSON.stringify(dump, null, 1) }];
    for (const [table, rows] of Object.entries(dump.tabel)) {
      if (rows.length) files.push({ name: `data/${table}.csv`, data: Buffer.from('\ufeff' + csvOf(rows), 'utf8') });
    }
    const uploads = dump.tabel.uploads || [];
    files.push({
      name: 'media.json',
      data: JSON.stringify({
        jumlah: uploads.length,
        berkas: uploads.map(row => ({
          id: row.id, filename: row.filename, url: row.url, ukuran: row.ukuran,
          jenis: row.jenis, ref_tabel: row.ref_tabel, ref_id: row.ref_id, created_at: row.created_at
        }))
      }, null, 1)
    });
    return { dump, buffer: lib.zip(files) };
  }

  async function telegramConfig(tenantId) {
    const settings = await tenantData.settings(tenantId);
    const token = String(settings.backup_telegram_bot_token || '').trim();
    return {
      settings, token, token_set: Boolean(token), token_masked: telegramBackup.maskSecret(token),
      chat_id: String(settings.backup_telegram_chat_id || '').trim(),
      auto: String(settings.backup_telegram_auto || '0') === '1',
      jam: telegramBackup.safeSchedule(settings.backup_telegram_jam || telegramBackup.DEFAULT_SCHEDULE),
      terakhir: String(settings.backup_telegram_terakhir || ''),
      status: String(settings.backup_telegram_status || ''),
      error: String(settings.backup_telegram_error || '')
    };
  }

  function publicTelegramConfig(config) {
    const { token, settings, ...safe } = config;
    return safe;
  }

  get('/api/tingkat', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...(await tenantData.levelSettings(context.tenant.id)) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/tingkat', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveLevelSettings(
        context.tenant.id, context.user, body, bool(body.terapkan), ipOf(req)
      );
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/tingkat/terapkan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...(await tenantData.applyLevelSettings(
        context.tenant.id, context.user, ipOf(req)
      )) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/files', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'berkas', action: 'view' }]);
    if (!context) return;
    try {
      const [rows, view] = await Promise.all([
        tenantData.uploadList(context.tenant.id, {
          jenis: query.jenis || '', q: query.q || '', limit: 500
        }),
        tenantData.settingsView(context.tenant.id)
      ]);
      return json(res, 200, {
        ok: true, rows, storage: view.storage, jenis: ['bukti', 'logo', 'foto', 'lain']
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/files/delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'berkas', action: 'delete' }]);
    if (!context) return;
    const body = await readBody(req);
    const ids = [].concat(body.ids || body.id || []).map(Number).filter(Boolean);
    if (!ids.length) return fail(res, 400, 'Pilih minimal satu berkas.');
    try {
      const result = await tenantData.deleteUploads(
        context.tenant.id, context.user, ids, ipOf(req)
      );
      const view = await tenantData.settingsView(context.tenant.id);
      return json(res, 200, { ok: true, ...result, storage: view.storage });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  async function runScheduledBackup(tenant) {
    const tenantId = Number(tenant && tenant.id);
    if (!tenantId) return { skipped: true };
    const config = await telegramConfig(tenantId);
    if (!config.auto || !config.token || !config.chat_id) return { skipped: true };
    let marker;
    try {
      marker = telegramBackup.dueMarker(
        config.auto, config.jam, config.settings.backup_telegram_last_attempt, new Date()
      );
    } catch (error) {
      await tenantData.saveSettingValues(tenantId, null, {
        backup_telegram_status: 'gagal', backup_telegram_error: error.message
      }, '', 'GAGAL BACKUP TELEGRAM');
      return { skipped: true, error: error.message };
    }
    if (!marker) return { skipped: true };
    const lock = `${tenantId}:${marker}`;
    if (backupInFlight.has(lock)) return { skipped: true };
    backupInFlight.add(lock);
    await tenantData.saveSettingValues(tenantId, null, {
      backup_telegram_last_attempt: marker
    }, '', 'MULAI BACKUP TELEGRAM');
    const filename = `Backup_${String(config.settings.sekolah_nama || tenant.nama || tenant.kode || 'Sekolah')
      .replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60)}_${marker.replace(/\D/g, '')}.zip`;
    try {
      const { buffer } = await archive({ tenant });
      await telegramBackup.sendDocument(
        config.token, config.chat_id, buffer, filename, `Backup otomatis ${tenant.nama || tenant.kode} ${marker}`
      );
      await tenantData.saveSettingValues(tenantId, null, {
        backup_telegram_terakhir: today(), backup_telegram_status: 'sukses',
        backup_telegram_error: ''
      }, '', 'BACKUP TELEGRAM');
      return { sent: true, filename };
    } catch (error) {
      await tenantData.saveSettingValues(tenantId, null, {
        backup_telegram_status: 'gagal', backup_telegram_error: error.message
      }, '', 'GAGAL BACKUP TELEGRAM');
      return { sent: false, error: error.message };
    } finally {
      backupInFlight.delete(lock);
    }
  }

  post('/api/backup/telegram', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Pengaturan backup Telegram hanya dapat diubah Administrator.');
    const body = await readBody(req);
    const current = await telegramConfig(context.tenant.id);
    const token = String(body.bot_token || '').trim();
    const chat = body.chat_id === undefined ? current.chat_id : String(body.chat_id || '').trim();
    let schedule;
    try {
      schedule = telegramBackup.parseSchedule(
        body.jam === undefined ? current.jam : body.jam
      ).join(', ');
    } catch (error) { return fail(res, 400, error.message); }
    const auto = body.auto === undefined ? current.auto : bool(body.auto);
    if (token.length > 256) return fail(res, 400, 'Bot token terlalu panjang.');
    if (token && !telegramBackup.isValidToken(token)) return fail(res, 400, 'Format Bot Token Telegram tidak valid.');
    if (chat.length > 128) return fail(res, 400, 'Chat ID terlalu panjang.');
    if (auto && (!(token || current.token_set) || !chat)) {
      return fail(res, 400, 'Token bot dan Chat ID wajib diisi sebelum backup otomatis diaktifkan.');
    }
    const values = {
      backup_telegram_chat_id: chat,
      backup_telegram_jam: schedule,
      backup_telegram_auto: auto ? '1' : '0'
    };
    if (token) values.backup_telegram_bot_token = token;
    try {
      await tenantData.saveSettingValues(context.tenant.id, context.user, values, ipOf(req), 'UBAH BACKUP TELEGRAM');
      return json(res, 200, {
        ok: true, telegram: publicTelegramConfig(await telegramConfig(context.tenant.id)),
        pesan: 'Konfigurasi backup Telegram disimpan.'
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/backup/telegram/uji', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Uji Telegram hanya dapat dilakukan Administrator.');
    const body = await readBody(req);
    const config = await telegramConfig(context.tenant.id);
    try {
      await telegramBackup.testConnection(
        String(body.bot_token || '').trim() || config.token,
        String(body.chat_id || '').trim() || config.chat_id
      );
      await audit(context, 'UJI BACKUP TELEGRAM', 'Pesan uji berhasil dikirim', ipOf(req));
      return json(res, 200, { ok: true, pesan: 'Pesan uji berhasil dikirim ke Telegram.' });
    } catch (error) {
      await audit(context, 'GAGAL UJI BACKUP TELEGRAM', error.message, ipOf(req));
      return fail(res, 400, error.message);
    }
  });

  post('/api/backup/telegram/kirim', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Pengiriman backup Telegram hanya dapat dilakukan Administrator.');
    const config = await telegramConfig(context.tenant.id);
    if (!config.token || !config.chat_id) return fail(res, 400, 'Simpan Token Bot dan Chat ID sebelum mengirim backup.');
    const stamp = telegramBackup.partsAt().stamp;
    const schoolName = String(config.settings.sekolah_nama || context.tenant.nama || context.tenant.kode || 'Sekolah')
      .replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60);
    const filename = `Backup_${schoolName}_${stamp}.zip`;
    try {
      const { buffer } = await archive(context);
      await telegramBackup.sendDocument(
        config.token, config.chat_id, buffer, filename, `Backup sekolah ${today()}`
      );
      await tenantData.saveSettingValues(context.tenant.id, context.user, {
        backup_telegram_terakhir: today(), backup_telegram_status: 'sukses',
        backup_telegram_error: ''
      }, ipOf(req), 'BACKUP TELEGRAM');
      return json(res, 200, { ok: true, pesan: 'Arsip backup sekolah terkirim ke Telegram.' });
    } catch (error) {
      await tenantData.saveSettingValues(context.tenant.id, context.user, {
        backup_telegram_status: 'gagal', backup_telegram_error: error.message
      }, ipOf(req), 'GAGAL BACKUP TELEGRAM');
      return fail(res, 400, error.message);
    }
  });

  get('/api/backup/json', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    try {
      const dump = await backup(context);
      const total = Object.values(dump.jumlah).reduce((sum, count) => sum + count, 0);
      await audit(context, 'BACKUP', `Mengunduh backup database JSON (${total} baris)`, ipOf(req));
      const filename = `backup-tata-tertib-${telegramBackup.partsAt().date}.json`;
      return sendFile(res, Buffer.from(JSON.stringify(dump, null, 1), 'utf8'),
        'application/json', filename);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/backup/zip', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      const { dump, buffer } = await archive(context);
      const total = Object.values(dump.jumlah).reduce((sum, count) => sum + count, 0);
      await audit(context, 'EKSPOR DATABASE', `Mengunduh arsip ZIP database (${total} baris)`, ipOf(req));
      return sendFile(res, buffer, 'application/zip',
        `backup-tata-tertib-${telegramBackup.partsAt().stamp}.zip`);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/backup/info', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      const dump = await backup(context);
      const total = Object.values(dump.jumlah).reduce((sum, count) => sum + count, 0);
      const settings = await tenantData.settings(context.tenant.id);
      const token = String(settings.backup_telegram_bot_token || '').trim();
      return json(res, 200, {
        ok: true, jumlah: dump.jumlah, total,
        ukuran_kb: Math.round(Buffer.byteLength(JSON.stringify(dump)) / 1024),
        telegram: {
          token_set: Boolean(token), token_masked: telegramBackup.maskSecret(token),
          chat_id: String(settings.backup_telegram_chat_id || '').trim(),
          auto: String(settings.backup_telegram_auto || '0') === '1',
          jam: telegramBackup.safeSchedule(settings.backup_telegram_jam || telegramBackup.DEFAULT_SCHEDULE),
          terakhir: String(settings.backup_telegram_terakhir || ''),
          status: String(settings.backup_telegram_status || ''),
          error: String(settings.backup_telegram_error || '')
        }
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/backup/restore', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Restore database hanya dapat dilakukan Administrator.');
    const body = await readBody(req);
    if (!body || typeof body.base64 !== 'string' || body.base64.length > 70 * 1024 * 1024) {
      return fail(res, 413, 'Berkas backup kosong atau melebihi batas ukuran.');
    }
    try {
      const payload = parseBackupPayload(body);
      const restored = await tenantData.restoreAll(context.tenant.id, payload, context.user, ipOf(req));
      await controlPlane.revokeTenantSessions(context.tenant.id);
      return json(res, 200, {
        ok: true, total: restored.total, snapshot: restored.snapshot,
        pesan: `Database dipulihkan (${restored.total} baris). Silakan masuk kembali.`
      });
    } catch (error) {
      return respondWithServiceError(res, error);
    }
  });

  get('/api/dashboard', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'dashboard', action: 'view' }]);
    if (!context) return;
    try {
      const data = await tenantData.dashboard(context.tenant.id, {
        ta: query.ta, semester: query.semester
      }, context.user);
      return json(res, 200, { ok: true, ...data });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/siswa-options', async (req, res, query) => {
    const context = await authorized(req, res, [
      { feature: 'kejadian', action: 'view' }, { feature: 'kejadian', action: 'write' },
      { feature: 'jurnal', action: 'view' }, { feature: 'jurnal', action: 'write' },
      { feature: 'tindak_lanjut', action: 'view' }, { feature: 'tindak_lanjut', action: 'write' }
    ]);
    if (!context) return;
    try {
      const result = await tenantData.studentOptions(context.tenant.id, {
        all: String(query.all || '') === '1', q: query.q,
        kelasId: Number(query.kelas) || null, limit: query.limit
      }, context.user);
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/deteksi', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'deteksi', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.detection(context.tenant.id, query.ta, context.user);
      return json(res, 200, {
        ok: true, dini: result.dini, list: result.list,
        riwayat: result.riwayat, total: result.total
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/riwayat', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'dashboard', action: 'view' }]);
    if (!context) return;
    try {
      const rows = await tenantData.activityHistory(context.tenant.id, {
        ta: query.ta, limit: query.limit
      }, context.user);
      return json(res, 200, { ok: true, rows, total: rows.length });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/riwayat/hapus-massal', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'dashboard', action: 'view' }]);
    if (!context) return;
    const body = await readBody(req);
    let items = Array.isArray(body.items) ? body.items : String(body.items || '').split(',')
      .map(value => {
        const [source, id] = value.split(':');
        return { sumber: source, id: Number(id) };
      });
    items = items.map(item => ({
      sumber: clean(item.sumber), id: Number(item.id)
    })).filter(item => item.id && ['jurnal', 'kejadian'].includes(item.sumber));
    if (!items.length) return fail(res, 400, 'Pilih minimal satu riwayat terlebih dahulu.');
    try {
      const roles = context.roles;
      const permissions = {};
      for (const [feature, action] of [['kejadian', 'delete'], ['jurnal', 'write']]) {
        permissions[feature] = await controlPlane.tenantFeatureAllowed(context.tenant.id, feature)
          && await controlPlane.tenantCan(context.tenant.id, roles, feature, action);
      }
      const result = await tenantData.deleteActivityHistory(
        context.tenant.id, context.user, items, permissions, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/analitik', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'analitik', action: 'view' }]);
    if (!context) return;
    try {
      const pola = await tenantData.analytics(context.tenant.id, {
        ta: query.ta, semester: query.semester, from: query.from, to: query.to
      }, context.user);
      return json(res, 200, {
        ok: true, pola,
        filters: {
          taId: pola.selectedYear ? Number(pola.selectedYear.id) : null,
          semester: pola.semester
        }
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/kalender', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'kalender', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.disciplineCalendar(context.tenant.id, {
        ta: query.ta, semester: query.semester, bulan: query.bulan, kelas: query.kelas
      }, context.user);
      return json(res, 200, {
        ok: true, ...result,
        filters: {
          taId: result.selectedYear ? Number(result.selectedYear.id) : null,
          semester: ['ganjil', 'genap'].includes(query.semester) ? query.semester : ''
        }
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/setup-checklist', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Menu ini hanya untuk Administrator.');
    try {
      return json(res, 200, { ok: true, ...await tenantData.setupChecklist(context.tenant.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/audit-data', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Menu ini hanya untuk Administrator.');
    try {
      return json(res, 200, {
        ok: true, checks: await tenantData.orphanData(context.tenant.id),
        tabel: (dbm.ORPHAN_CHECKS || []).map(check => ({
          key: check.key, tabel: check.tabel, label: check.label
        }))
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/audit-data/delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    if (!context.roles.includes('admin')) return fail(res, 403, 'Menu ini hanya untuk Administrator.');
    const body = await readBody(req);
    try {
      const jumlah = await tenantData.deleteOrphans(
        context.tenant.id, context.user, Array.isArray(body.items) ? body.items : [], ipOf(req)
      );
      return json(res, 200, {
        ok: true, jumlah, gagal: [],
        pesan: `${jumlah} baris data menggantung dihapus.`
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/kejadian', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'kejadian', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.incidents(context.tenant.id, {
        ta: query.ta, semester: query.semester, studentId: query.siswa,
        classId: query.kelas, kind: query.jenis, from: query.from, to: query.to, q: query.q
      }, context.user);
      return json(res, 200, {
        ok: true, rows: result.rows, total: result.rows.length,
        filters: {
          taId: result.selectedYear ? Number(result.selectedYear.id) : null,
          semester: ['ganjil', 'genap'].includes(query.semester) ? query.semester : ''
        }
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/kejadian/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kejadian', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveIncident(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  if (typeof del === 'function') {
    del('/api/kejadian/:id', async (req, res, _query, params) => {
      const context = await authorized(req, res, [{ feature: 'kejadian', action: 'delete' }]);
      if (!context) return;
      try {
        const result = await tenantData.deleteIncident(
          context.tenant.id, context.user, params.id, ipOf(req)
        );
        return json(res, 200, result);
      } catch (error) { return respondWithServiceError(res, error); }
    });
  }

  post('/api/kejadian/bulk-delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kejadian', action: 'delete' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.deleteIncidents(
        context.tenant.id, context.user, body.ids, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/trash', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'sampah', action: 'view' }]);
    if (!context) return;
    try {
      const rows = await tenantData.trashList(context.tenant.id);
      return json(res, 200, {
        ok: true, rows, total: rows.length,
        ringkas: {
          siswa: rows.filter(row => row.tabel === 'siswa').length,
          kelas: rows.filter(row => row.tabel === 'kelas').length,
          kejadian: rows.filter(row => row.tabel === 'kejadian').length,
          lainnya: rows.filter(row => !['siswa', 'kelas', 'kejadian'].includes(row.tabel)).length
        },
        hari_simpan: dbm.TRASH_DAYS
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/trash/restore', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'sampah', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const ids = (Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return fail(res, 400, 'Pilih minimal satu data terlebih dahulu.');
    const restored = [];
    const failures = [];
    for (const id of [...new Set(ids)]) {
      try {
        restored.push(await tenantData.restoreTrash(
          context.tenant.id, context.user, id, ipOf(req)
        ));
      } catch (error) {
        if (error && error.code) return respondWithServiceError(res, error);
        failures.push(error.message);
      }
    }
    return json(res, 200, {
      ok: true, dipulihkan: restored.length, gagal: failures,
      pesan: `${restored.length} data dipulihkan${failures.length ? `, ${failures.length} gagal` : ''}.`
    });
  });

  post('/api/trash/delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'sampah', action: 'delete' }]);
    if (!context) return;
    const body = await readBody(req);
    const ids = (Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return fail(res, 400, 'Pilih minimal satu data terlebih dahulu.');
    let deleted = 0;
    try {
      for (const id of [...new Set(ids)]) {
        if (await tenantData.purgeTrash(context.tenant.id, context.user, id, ipOf(req))) deleted++;
      }
    } catch (error) {
      return respondWithServiceError(res, error);
    }
    return json(res, 200, {
      ok: true, jumlah: deleted, pesan: `${deleted} data dihapus permanen.`
    });
  });

  get('/api/tindak-lanjut', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'tindak_lanjut', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.followUps(context.tenant.id, {
        studentId: query.siswa, status: query.status || 'all', q: query.q
      }, context.user);
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/tindak-lanjut/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'tindak_lanjut', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveFollowUp(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  if (typeof del === 'function') {
    del('/api/tindak-lanjut/:id', async (req, res, _query, params) => {
      const context = await authorized(req, res, [{ feature: 'tindak_lanjut', action: 'delete' }]);
      if (!context) return;
      try {
        const result = await tenantData.deleteFollowUp(
          context.tenant.id, context.user, params.id, ipOf(req)
        );
        return json(res, 200, result);
      } catch (error) { return respondWithServiceError(res, error); }
    });
  }

  get('/api/jurnal', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'jurnal', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.journals(context.tenant.id, {
        ta: query.ta, date: query.tanggal, q: query.q,
        categoryId: query.kategori, kind: query.jenis
      }, context.user);
      return json(res, 200, {
        ok: true, rows: result.rows, hari_ini: result.hari_ini,
        tanggal: result.tanggal, lokasi: result.lokasi, config: result.config,
        filters: {
          taId: result.selectedYear ? Number(result.selectedYear.id) : null,
          semester: ['ganjil', 'genap'].includes(query.semester) ? query.semester : ''
        },
        ringkas: result.ringkas
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/users', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...await tenantData.users(context.tenant.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/settings', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, await tenantData.settingsView(context.tenant.id));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/storage', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'berkas', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.settingsView(context.tenant.id);
      return json(res, 200, { ok: true, storage: result.storage });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/settings/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveSettings(
        context.tenant.id, context.user, body.data || {}, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/settings/nav', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveNavigation(
        context.tenant.id, context.user, body.nav || {}, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/portal-slug', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    const slug = clean(context.tenant.portal_slug) || clean(context.tenant.slug);
    const suffix = clean(api.portalSuffix) || 'portal-siswa';
    const path = slug ? `/${slug}/${suffix}` : '';
    return json(res, 200, {
      ok: true, slug, path,
      url: path && typeof api.appBaseUrl === 'function' ? api.appBaseUrl(req) + path : '',
      portal_aktif: Number(context.tenant.portal_aktif) !== 0
    });
  });

  post('/api/portal-slug', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await controlPlane.setPortalSlug(
        context.tenant.id, body.slug, context.user.nama
      );
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'UBAH', 'pengaturan',
        `Slug portal publik: ${result.oldPath || '-'} → ${result.path}`, ipOf(req)
      );
      return json(res, 200, {
        ok: true, slug: result.slug, path: result.path,
        url: typeof api.appBaseUrl === 'function' ? api.appBaseUrl(req) + result.path : '',
        lama: result.oldPath,
        pesan: `Slug portal disimpan: ${result.path}`
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/nav-mobile', async (req, res) => {
    const context = await authorizedAdmin(req, res, [{ feature: 'nav_mobile', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...await tenantData.mobileNavigation(context.tenant.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/nav-mobile', async (req, res) => {
    const context = await authorizedAdmin(req, res, [{ feature: 'nav_mobile', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const role = String(body.role || '');
    const keys = (Array.isArray(body.keys) ? body.keys : String(body.keys || '').split(','))
      .map(key => String(key || '').trim()).filter(Boolean);
    try {
      const result = await tenantData.setMobileNavigation(
        context.tenant.id, context.user, role, keys, ipOf(req)
      );
      return json(res, 200, {
        ok: true, pesan: `Navigasi bawah role ${dbm.ROLE_LABEL[role]} disimpan.`,
        config: result.config
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/nav-mobile/reset', async (req, res) => {
    const context = await authorizedAdmin(req, res, [{ feature: 'nav_mobile', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const role = String(body.role || '');
    try {
      const result = await tenantData.resetMobileNavigation(
        context.tenant.id, context.user, role, ipOf(req)
      );
      return json(res, 200, {
        ok: true, pesan: `Navigasi bawah role ${dbm.ROLE_LABEL[role]} dikembalikan ke susunan bawaan.`,
        config: result.config
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/wa/siswa/:id', async (req, res, _query, params) => {
    const context = await authorized(req, res, [{ feature: 'kejadian', action: 'view' }]);
    if (!context) return;
    try {
      const id = Number(params.id) || 0;
      const students = await tenantData.waStudents(context.tenant.id, [id]);
      const student = students[0];
      if (!student) return fail(res, 404, 'Siswa tidak ditemukan.');
      if (!student.parent_phone) return fail(res, 400, 'Nomor HP orang tua belum diisi untuk siswa ini.');
      const { values, gateway } = await whatsapp.config(context.tenant.id);
      const lastMap = await whatsapp.lastMap(context.tenant.id);
      const lock = whatsapp.lockOf(student.id, lastMap, gateway.cooldownJam);
      if (lock) {
        return fail(res, 429,
          `Pesan untuk ${student.nama} sudah dikirim pada ${lock.terakhir} — tombol dikunci sampai ${lock.sampai} (± ${lock.sisa_jam} jam lagi).`);
      }
      const message = whatsapp.studentMessage(student, values.sekolah_nama, context.user.nama, gateway.template);
      const outcome = await whatsapp.send(student.parent_phone, message, gateway, context.tenant.id);
      await whatsapp.addLog(context.tenant.id, {
        siswaId: student.id, nama: student.nama, phone: student.parent_phone,
        jenis: 'peringatan', pesan: message, oleh: context.user.id, olehNama: context.user.nama,
        status: outcome.status, sumber: gateway.aktif ? 'gateway' : 'manual',
        error: outcome.error, taId: student.tahun_ajaran_id
      });
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'WA', 'kejadian',
        `Kirim peringatan WhatsApp ke orang tua ${student.nama} (${outcome.status})`, ipOf(req)
      );
      return json(res, 200, {
        ok: true, phone: student.parent_phone, pesan: message,
        status: outcome.status, error: outcome.error || '',
        wa_url: `https://wa.me/${student.parent_phone}?text=${encodeURIComponent(message)}`,
        cooldown_jam: gateway.cooldownJam
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/wa/status', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'view' }]);
    if (!context) return;
    try {
      const { gateway } = await whatsapp.config(context.tenant.id);
      const lastMap = await whatsapp.lastMap(context.tenant.id);
      const ids = String(query.ids || '').split(',').map(Number)
        .filter(id => Number.isSafeInteger(id) && id > 0);
      const locks = {};
      for (const id of ids) locks[id] = whatsapp.lockOf(id, lastMap, gateway.cooldownJam);
      return json(res, 200, {
        ok: true, locks, cooldown_jam: gateway.cooldownJam, gateway_aktif: gateway.aktif
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/wa/massal', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kejadian', action: 'view' }]);
    if (!context) return;
    const body = await readBody(req);
    const ids = (Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return fail(res, 400, 'Pilih minimal satu siswa terlebih dahulu.');
    try {
      const { values, gateway } = await whatsapp.config(context.tenant.id);
      const students = await tenantData.waStudents(context.tenant.id, ids);
      const byId = new Map(students.map(student => [Number(student.id), student]));
      const lastMap = await whatsapp.lastMap(context.tenant.id);
      const sent = [], locked = [], noPhone = [], failed = [], links = [];
      for (const id of ids) {
        const student = byId.get(id);
        if (!student) continue;
        if (!student.parent_phone) { noPhone.push(student.nama); continue; }
        const lock = whatsapp.lockOf(id, lastMap, gateway.cooldownJam);
        if (lock) {
          locked.push({ nama: student.nama, sampai: lock.sampai, terakhir: lock.terakhir });
          continue;
        }
        const message = whatsapp.studentMessage(
          student, values.sekolah_nama, context.user.nama,
          String(body.template || '').trim() || gateway.template
        );
        const outcome = await whatsapp.send(student.parent_phone, message, gateway, context.tenant.id);
        await whatsapp.addLog(context.tenant.id, {
          siswaId: student.id, nama: student.nama, phone: student.parent_phone,
          jenis: 'massal', pesan: message, oleh: context.user.id, olehNama: context.user.nama,
          status: outcome.status, sumber: gateway.aktif ? 'gateway' : 'manual',
          error: outcome.error, taId: student.tahun_ajaran_id
        });
        lastMap.set(id, dbm.now());
        if (outcome.status === 'gagal') failed.push({ nama: student.nama, error: outcome.error });
        else sent.push(student.nama);
        links.push({
          nama: student.nama, phone: student.parent_phone,
          url: `https://wa.me/${student.parent_phone}?text=${encodeURIComponent(message)}`
        });
      }
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'WA', 'siswa',
        `Kirim peringatan WhatsApp masal: ${sent.length} terkirim, ${locked.length} terkunci jeda, ${noPhone.length} tanpa nomor`,
        ipOf(req)
      );
      return json(res, 200, {
        ok: true, terkirim: sent, terkunci: locked, tanpa_nomor: noPhone,
        gagal: failed, tautan: links, gateway_aktif: gateway.aktif,
        cooldown_jam: gateway.cooldownJam,
        pesan: `${sent.length} pesan diproses${locked.length ? `, ${locked.length} masih terkunci jeda ${gateway.cooldownJam} jam` : ''}${noPhone.length ? `, ${noPhone.length} siswa tanpa nomor HP` : ''}.`
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/wa/log', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'view' }]);
    if (!context) return;
    try {
      const [{ gateway }, rows] = await Promise.all([
        whatsapp.config(context.tenant.id),
        whatsapp.logs(context.tenant.id, query.limit)
      ]);
      return json(res, 200, { ok: true, rows, cooldown_jam: gateway.cooldownJam });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/wa/pengaturan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try { return json(res, 200, await whatsapp.settingsView(context.tenant.id)); }
    catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/wa/pengaturan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await whatsapp.saveSettings(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/wa/uji', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const phone = String(body.phone || '').replace(/[^\d]/g, '');
    if (!phone) return fail(res, 400, 'Nomor tujuan wajib diisi.');
    try {
      const { gateway: saved } = await whatsapp.config(context.tenant.id);
      const active = body.aktif === undefined ? saved.aktif : isOn(body.aktif);
      const config = {
        ...saved, aktif: active,
        url: body.url === undefined ? saved.url : clean(body.url),
        token: clean(body.token) || saved.token,
        header: body.header === undefined ? saved.header : clean(body.header),
        prefix: body.prefix === undefined ? saved.prefix : String(body.prefix || ''),
        payload: body.payload === undefined ? saved.payload : String(body.payload || ''),
        provider: ['fonnte', 'generik'].includes(clean(body.provider).toLowerCase())
          ? clean(body.provider).toLowerCase() : saved.provider
      };
      if (!config.aktif || !config.url) {
        return fail(res, 400, 'Gateway belum aktif/dikonfigurasi — isi URL & token lalu aktifkan.');
      }
      const result = await whatsapp.send(
        phone, String(body.pesan || 'Uji koneksi WhatsApp Gateway dari aplikasi tata tertib.'),
        config, context.tenant.id
      );
      return json(res, result.status === 'gagal' ? 400 : 200, {
        ok: result.status !== 'gagal', status: result.status, error: result.error || '',
        pesan: result.status === 'gagal' ? result.error : 'Pesan uji terkirim.'
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/feedback', async (req, res, query) => {
    const context = await authorized(req, res, [
      { feature: 'feedback', action: 'view' },
      { feature: 'feedback_admin', action: 'view' }
    ]);
    if (!context) return;
    if (!postgresFeedback || typeof feedbackSchema !== 'function') {
      return fail(res, 503, 'Layanan masukan PostgreSQL belum tersedia.');
    }
    try {
      const semua = await controlPlane.tenantFeatureAllowed(context.tenant.id, 'feedback_admin')
        && await controlPlane.tenantCan(context.tenant.id, context.roles, 'feedback_admin', 'view');
      const schema = feedbackSchema(context.tenant.id);
      const options = {
        schema, userId: semua ? 0 : Number(context.user.id),
        status: query.status || 'all', jenis: query.jenis || 'all',
        q: String(query.q || '').trim(), limit: Number(query.limit) || 300
      };
      const [rows, stats] = await Promise.all([
        postgresFeedback.list(options), postgresFeedback.stats(schema)
      ]);
      return json(res, 200, {
        ok: true, rows, semua,
        jenis: dbm.FEEDBACK_JENIS || [],
        status_list: dbm.FEEDBACK_STATUS || [],
        stats
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/feedback', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'feedback', action: 'write' }]);
    if (!context) return;
    if (!postgresFeedback || typeof feedbackSchema !== 'function') {
      return fail(res, 503, 'Layanan masukan PostgreSQL belum tersedia.');
    }
    const body = await readBody(req);
    try {
      const year = await tenantData.resolveYear(context.tenant.id);
      const id = await postgresFeedback.add({
        schema: feedbackSchema(context.tenant.id), user: context.user, data: body,
        taId: year.selected ? Number(year.selected.id) : null
      });
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'TAMBAH', 'feedback',
        `Masukan/kendala baru (#${id}): ${String(body.judul || body.pesan || '').slice(0, 60)}`,
        ipOf(req)
      );
      return json(res, 200, {
        ok: true, id, pesan: 'Terima kasih! Masukan & kendala Anda sudah terkirim ke pengelola.'
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/feedback/status', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'feedback_admin', action: 'write' }]);
    if (!context) return;
    if (!postgresFeedback || typeof feedbackSchema !== 'function') {
      return fail(res, 503, 'Layanan masukan PostgreSQL belum tersedia.');
    }
    const body = await readBody(req);
    const id = Number(body.id) || 0;
    const allowedStatuses = (dbm.FEEDBACK_STATUS || []).map(status => status.key);
    const status = allowedStatuses.includes(body.status) ? body.status : 'dibaca';
    try {
      const updated = await postgresFeedback.update({
        schema: feedbackSchema(context.tenant.id), id, status,
        reply: body.balasan, user: context.user
      });
      if (!updated) return fail(res, 404, 'Masukan tidak ditemukan.');
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'UBAH', 'feedback',
        `Status masukan #${id} → ${status}`, ipOf(req)
      );
      return json(res, 200, { ok: true, pesan: 'Status masukan diperbarui.' });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/feedback/delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'feedback_admin', action: 'delete' }]);
    if (!context) return;
    if (!postgresFeedback || typeof feedbackSchema !== 'function') {
      return fail(res, 503, 'Layanan masukan PostgreSQL belum tersedia.');
    }
    const body = await readBody(req);
    const ids = (Array.isArray(body.ids) ? body.ids : String(body.ids || body.id || '').split(','))
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return fail(res, 400, 'Pilih minimal satu masukan.');
    try {
      const deleted = await postgresFeedback.remove({ schema: feedbackSchema(context.tenant.id), ids });
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'HAPUS', 'feedback',
        `Hapus ${deleted} masukan/kendala`, ipOf(req)
      );
      return json(res, 200, {
        ok: true, jumlah: deleted, pesan: `${deleted} masukan dihapus.`
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/settings/tahun', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.setActiveYear(
        context.tenant.id, context.user, body.ta, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/tahun', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...await tenantData.yearList(context.tenant.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/reset-ta/preview', async (req, res, query) => {
    const context = await authorizedAdmin(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      const resolved = await tenantData.resolveYear(context.tenant.id, query.ta);
      if (!resolved.selected) return fail(res, 404, 'Tahun pelajaran tidak ditemukan.');
      const preview = await tenantData.resetPreview(context.tenant.id, resolved.selected.id);
      return json(res, 200, {
        ok: true, ta_id: Number(resolved.selected.id), ta: preview.ta,
        tahun: resolved.rows, scope: dbm.RESET_SCOPE, jumlah: preview.jumlah
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/reset-ta', async (req, res) => {
    const context = await authorizedAdmin(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    if (String(body.konfirmasi || '').trim().toUpperCase() !== 'RESET') {
      return fail(res, 400, 'Ketik kata RESET pada kolom konfirmasi untuk melanjutkan.');
    }
    try {
      const resolved = await tenantData.resolveYear(context.tenant.id, body.ta_id);
      if (!resolved.selected) return fail(res, 400, 'Tahun pelajaran tidak ditemukan.');
      const scopes = Array.isArray(body.scope) ? body.scope : String(body.scope || '').split(',');
      const result = await tenantData.resetYear(
        context.tenant.id, context.user, resolved.selected.id, scopes, ipOf(req)
      );
      return json(res, 200, {
        ok: true, ...result,
        pesan: `${result.total} baris data tahun pelajaran direset. Snapshot tersimpan.`
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/tahun/:id/dampak', async (req, res, _query, params) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...await tenantData.yearImpact(context.tenant.id, params.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/tahun/delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const id = Number(body.id) || 0;
    if (!id) return fail(res, 400, 'Tahun pelajaran tidak dipilih.');
    try {
      const result = await tenantData.deleteYear(context.tenant.id, context.user, id, {
        paksa: bool(body.paksa)
      }, ipOf(req));
      const years = await tenantData.yearList(context.tenant.id);
      return json(res, 200, {
        ok: true, rows: years.rows, ...result,
        pesan: `Tahun pelajaran ${result.nama} dihapus` +
          (result.totalData ? ` beserta ${result.hapus} baris data terkait` : '') + '.'
      });
    } catch (error) {
      if (error && error.dampak) {
        return fail(res, error.statusCode || 409, error.message, { dampak: error.dampak });
      }
      return respondWithServiceError(res, error);
    }
  });

  get('/api/tahun/kenaikan/preview', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'view' }]);
    if (!context) return;
    try {
      const preview = await tenantData.yearPromotionPreview(
        context.tenant.id, query.dari, query.ke
      );
      return json(res, 200, { ok: true, preview });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/tahun/kenaikan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const hasil = await tenantData.promoteYear(
        context.tenant.id, context.user, body.dari, body.ke, ipOf(req)
      );
      const years = await tenantData.yearList(context.tenant.id);
      return json(res, 200, { ok: true, hasil, rows: years.rows });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/tahun/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengaturan', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveYear(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/jadwal/pengaturan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, { ok: true, ...await tenantData.scheduleSettings(context.tenant.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/jadwal/pengaturan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveScheduleSettings(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, {
        ok: true, config: result.config, pesan: 'Pengaturan jadwal & absensi disimpan.'
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/jadwal', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, {
        ok: true, ...(await tenantData.scheduleMatrix(context.tenant.id, query.ta))
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/mapel', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.subjectRows(context.tenant.id, query.ta);
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/mapel/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveSubject(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, {
        ...result, pesan: `Mata pelajaran ${String(body.nama || '').trim()} disimpan.`
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  if (typeof del === 'function') {
    del('/api/mapel/:id', async (req, res, query, params) => {
      const context = await authorized(req, res, [{ feature: 'jadwal', action: 'delete' }]);
      if (!context) return;
      try {
        const result = await tenantData.deleteSubject(
          context.tenant.id, context.user, params.id,
          query.dry === '1' || query.dry === 'true', ipOf(req)
        );
        if (query.dry === '1' || query.dry === 'true') {
          const { ok, ...impact } = result;
          return json(res, 200, { ok, dampak: impact });
        }
        const { ok, mapel, ...impact } = result;
        return json(res, 200, {
          ok, dampak: { mapel, ...impact },
          pesan: `${mapel || 'Mata pelajaran'} dihapus beserta ${Number(impact.slot) || 0} slot jadwal dan riwayat absensinya.`
        });
      } catch (error) { return respondWithServiceError(res, error); }
    });
  }

  get('/api/mapel/template.xlsx', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    const rows = [
      [{ v: 'TEMPLATE IMPOR MATA PELAJARAN', bold: true }],
      [],
      ['KODE', 'NAMA MAPEL', 'KELOMPOK', 'MAKS JAM/HARI', 'GURU PENGAMPU (USERNAME, PISAH KOMA)']
        .map(value => ({ v: value, bold: true })),
      ['MTK', 'Matematika', 'Umum', 5, 'guru'],
      ['BIN', 'Bahasa Indonesia', 'Umum', 5, 'guru, wali1']
    ];
    const buffer = lib.xlsxBuffer('MAPEL', rows, [12, 30, 18, 14, 34]);
    if (identity && typeof identity.recordTenantAudit === 'function') {
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'EXPORT', 'jadwal',
        'Unduh template impor mata pelajaran', ipOf(req)
      );
    }
    return sendFile(res, buffer,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'template-mata-pelajaran.xlsx');
  });

  post('/api/mapel/import/preview', (req, res) =>
    previewImport(req, res, 'jadwal', api.importSubjectPreview,
      tenantData.subjectImportCatalogs));

  post('/api/mapel/import/commit', (req, res) =>
    commitImport(req, res, 'jadwal', 'importSubjects'));

  get('/api/users-template.xlsx', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'view' }]);
    if (!context) return;
    const rows = [
      [{ v: 'TEMPLATE IMPORT AKUN GURU / PEGAWAI', bold: true }],
      [{ v: 'Role yang dikenali: Administrator, Kepala Sekolah, Guru BK, Guru Kesiswaan, Wali Kelas, Guru Mata Pelajaran, Guru Umum, Tenaga Administrasi (TU).' }],
      [{ v: 'Kata sandi kosong = otomatis "sekolah123" (sampaikan ke pegawai agar segera diubah di menu Profil Akun).' }],
      [{ v: 'NO', bold: true }, { v: 'NAMA', bold: true }, { v: 'JABATAN', bold: true }, { v: 'USERNAME', bold: true },
        { v: 'ROLE', bold: true }, { v: 'NIP', bold: true }, { v: 'NO HP', bold: true }, { v: 'KATA SANDI', bold: true }],
      [1, 'Wawan Setiawan, S.Pd.', 'Guru Umum / Guru Piket', 'wawan', 'Guru Umum', '199401182019011006', '081234567890', ''],
      [2, 'Lina Herlina', 'Staf Tata Usaha', 'lina', 'Tenaga Administrasi (TU)', '199507212020012007', '081234567891', 'rahasia123']
    ];
    const buffer = lib.xlsxBuffer('Akun Guru', rows, [5, 30, 26, 18, 28, 22, 18, 18]);
    return sendFile(
      res, buffer, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'template-import-akun-guru.xlsx'
    );
  });

  post('/api/users/import/preview', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'write' }]);
    if (!context) return;
    if (typeof userImportPreview !== 'function') {
      return fail(res, 503, 'Parser impor akun PostgreSQL belum tersedia.');
    }
    const body = await readBody(req);
    try {
      const buffer = Buffer.from(String(body.base64 || ''), 'base64');
      if (!buffer.length) return fail(res, 400, 'Berkas tidak terbaca.');
      const rows = userImportPreview(
        buffer, String(body.filename || 'import.xlsx'),
        await tenantData.usernames(context.tenant.id)
      );
      return json(res, 200, {
        ok: true, rows, total: rows.length,
        siap: rows.filter(row => !row.error && !row.skip).length
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/users/import/commit', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.importUsers(
        context.tenant.id, context.user, body.rows, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/users/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveUser(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/profile/save', async (req, res) => {
    const context = contextOf(req);
    if (!context || !context.user) return fail(res, 401, 'Sesi berakhir. Silakan masuk kembali.');
    if (context.scope !== 'tenant' || !context.tenant) {
      return fail(res, 400, 'Profil akun sekolah tidak tersedia pada sesi ini.');
    }
    const body = await readBody(req);
    try {
      const result = await tenantData.saveProfile(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  if (typeof del === 'function') {
    del('/api/users/:id', async (req, res, _query, params) => {
      const context = await authorized(req, res, [{ feature: 'pengguna', action: 'delete' }]);
      if (!context) return;
      try {
        const result = await tenantData.deleteUsers(
          context.tenant.id, context.user, [params.id], ipOf(req)
        );
        return json(res, 200, { ok: true, jumlah: result.jumlah });
      } catch (error) { return respondWithServiceError(res, error); }
    });
  }

  post('/api/users/bulk-delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'delete' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.deleteUsers(
        context.tenant.id, context.user, body.ids, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/permissions', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'pengguna', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.savePermission(
        context.tenant.id, context.user, String(body.role || ''), body.perms || {}, ipOf(req)
      );
      return json(res, 200, result);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/jurnal/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jurnal', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveJournal(
        context.tenant.id, context.user, body, ipOf(req)
      );
      return json(res, 200, { ok: true, ...result });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/master', async (req, res) => {
    const context = await authorized(req, res, [
      ...['siswa', 'kejadian', 'jurnal', 'kelas', 'laporan'].map(feature => ({ feature, action: 'view' }))
    ]);
    if (!context) return;
    try {
      const data = await tenantData.master(context.tenant.id);
      json(res, 200, {
        ok: true, kelas: data.kelas, kategori: data.kategori, wali: data.wali,
        tahun: data.tahun, lokasi: data.lokasi, sanksi: data.sanksi,
        tingkat: data.tingkat, tl_jenis: data.tl_jenis, tl_status: data.tl_status
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/laporan/rekap', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'laporan', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, {
        ok: true, ...(await tenantData.reportRows(context.tenant.id, query, context.user))
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/surat/:id', async (req, res, query, params) => {
    const context = await authorized(req, res, [{ feature: 'laporan', action: 'view' }]);
    if (!context) return;
    try {
      const letter = await tenantData.issueStudentLetter(
        context.tenant.id, context.user, params.id, query.jenis, query.paper || '', ipOf(req)
      );
      if (!letter) return fail(res, 404, 'Siswa tidak ditemukan.');
      return sendHtml(res, doc.suratHTML({
        ...letter, paper: letter.paper || letter.settings.print_paper
      }));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/rekap/print', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'laporan', action: 'view' }]);
    if (!context) return;
    try {
      const [report, settings, years, classes] = await Promise.all([
        tenantData.reportRows(context.tenant.id, query, context.user),
        tenantData.settings(context.tenant.id),
        tenantData.yearList(context.tenant.id),
        tenantData.classesFor(context.tenant.id, query.ta)
      ]);
      const classroom = classes.find(row => Number(row.id) === Number(query.kelas)) || null;
      const year = years.rows.find(row => Number(row.id) === Number(report.filters.taId)) || {};
      const html = doc.rekapHTML({
        settings, rows: report.rows, kelas: classroom, filters: report.filters,
        ta: year, semester: report.filters.semester,
        paper: query.paper || settings.print_paper, user: context.user
      });
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'CETAK', 'laporan',
        `Cetak rekapitulasi poin (${report.rows.length} siswa)`, ipOf(req)
      );
      return sendHtml(res, html);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/export/rekap.xlsx', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'laporan', action: 'view' }]);
    if (!context) return;
    try {
      const [report, settings, years] = await Promise.all([
        tenantData.reportRows(context.tenant.id, query, context.user),
        tenantData.settings(context.tenant.id),
        tenantData.yearList(context.tenant.id)
      ]);
      const ta = (years.rows.find(row => Number(row.id) === Number(report.filters.taId)) || {}).nama || '';
      const headers = ['NO', 'NISN', 'NAMA MURID', 'KELAS', 'PEL', 'PRES', 'TOTAL', 'STATUS', 'KETERANGAN'];
      const rows = [
        [{ v: settings.sekolah_nama || '', bold: true }],
        [{ v: 'REKAPITULASI POIN KEDISIPLINAN SISWA' }],
        [{ v: `Tahun Pelajaran ${ta} — ${report.filters.semester === 'genap' ? 'Semester Genap' : 'Semester Ganjil'}` }],
        [],
        headers.map(value => ({ v: value, bold: true }))
      ];
      for (const student of report.rows) {
        rows.push([
          student.no, student.nisn || '-', student.nama, student.kelas_nama || '-',
          student.pel, student.pres, student.bersih, student.status.label, student.keterangan
        ]);
      }
      rows.push([]);
      rows.push([{ v: `Dicetak: ${lib.stampID(dbm.now())} oleh ${context.user.nama}` }]);
      const buffer = lib.xlsxBuffer('Rekap Poin', rows, [6, 14, 28, 14, 8, 8, 8, 14, 60]);
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'EXPORT', 'laporan',
        `Ekspor Excel rekap poin (${report.rows.length} siswa)`, ipOf(req)
      );
      return sendFile(res, buffer,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        `rekap-poin-${ta.replace(/\//g, '-')}.xlsx`);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/export/rekap.doc', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'laporan', action: 'view' }]);
    if (!context) return;
    try {
      const [report, settings, years] = await Promise.all([
        tenantData.reportRows(context.tenant.id, query, context.user),
        tenantData.settings(context.tenant.id),
        tenantData.yearList(context.tenant.id)
      ]);
      const ta = (years.rows.find(row => Number(row.id) === Number(report.filters.taId)) || {}).nama || '';
      const html = doc.rekapWord({
        settings, rows: report.rows, ta, semester: report.filters.semester, user: context.user
      });
      await identity.recordTenantAudit(
        context.tenant.id, context.user, 'EXPORT', 'laporan',
        `Ekspor Word rekap poin (${report.rows.length} siswa)`, ipOf(req)
      );
      return sendFile(res, Buffer.from(html, 'utf8'), 'application/msword',
        `rekap-poin-${ta.replace(/\//g, '-')}.doc`);
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/form-master', async (req, res) => {
    const context = await authorized(req, res, [
      { feature: 'kejadian', action: 'view' }, { feature: 'kejadian', action: 'write' },
      { feature: 'jurnal', action: 'view' }, { feature: 'jurnal', action: 'write' }
    ]);
    if (!context) return;
    try {
      const data = await tenantData.master(context.tenant.id);
      json(res, 200, {
        ok: true, kategori: data.kategori, lokasi: data.lokasi, sanksi: data.sanksi,
        kelas: data.kelas, tingkat: data.tingkat,
        form_config: data.form_config, jurnal_config: data.jurnal_config
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/kelas', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kelas', action: 'view' }]);
    if (!context) return;
    try {
      const [year, rows, master] = await Promise.all([
        tenantData.resolveYear(context.tenant.id),
        tenantData.classesFor(context.tenant.id),
        tenantData.master(context.tenant.id)
      ]);
      json(res, 200, {
        ok: true, rows, wali: master.wali, tingkat: master.tingkat,
        tahun: year.active
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/kelas-template.xlsx', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kelas', action: 'view' }]);
    if (!context) return;
    const rows = [
      [{ v: 'TEMPLATE IMPORT DATA KELAS', bold: true }],
      [],
      ['NAMA KELAS', 'TINGKAT', 'JURUSAN', 'WALI KELAS'],
      ['X TKJ 2', 'X', 'Teknik Komputer & Jaringan', ''],
      ['XI AKL 2', 'XI', 'Akuntansi & Keuangan Lembaga', '']
    ];
    return importWorkbook(res, 'Kelas', rows, [18, 10, 32, 28], 'template-import-kelas.xlsx');
  });

  post('/api/kelas/import/preview', (req, res) =>
    previewImport(req, res, 'kelas', classImportPreview));

  post('/api/kelas/import/commit', (req, res) =>
    commitImport(req, res, 'kelas', 'importClasses'));

  post('/api/kelas/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kelas', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const master = await tenantData.master(context.tenant.id);
      const levels = master.tingkat.list;
      const normalizeLevel = (raw, name) => {
        const value = String(raw || '').trim();
        const match = levels.find(level => String(level).toLowerCase() === value.toLowerCase());
        if (match) return match;
        const flat = [];
        for (let index = 1; index <= 12; index++) {
          flat.push(dbm.romanOf(index), String(index));
        }
        const position = flat.findIndex(level => level.toLowerCase() === value.toLowerCase());
        if (position >= 0 && Math.floor(position / 2) < levels.length) {
          return levels[Math.floor(position / 2)];
        }
        const fromName = /\b(XII|XI|IX|X|VIII|VII|VI|IV|V|III|II|I)\b/i.exec(String(name || ''));
        if (fromName) {
          const found = levels.find(level => String(level).toLowerCase() === fromName[1].toLowerCase());
          if (found) return found;
        }
        return levels[0] || 'X';
      };
      const result = await tenantData.saveClass(
        context.tenant.id, context.user, body, normalizeLevel, ipOf(req)
      );
      json(res, 200, { ok: true, ...(body.id ? {} : { id: result.id }) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  del('/api/kelas/:id', async (req, res, _query, params) => {
    const context = await authorized(req, res, [{ feature: 'kelas', action: 'delete' }]);
    if (!context) return;
    try {
      return json(res, 200, await tenantData.deleteClass(
        context.tenant.id, context.user, params.id, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/kelas/bulk-delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kelas', action: 'delete' }]);
    if (!context) return;
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(',');
    try {
      return json(res, 200, await tenantData.deleteClasses(
        context.tenant.id, context.user, ids, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  del('/api/kategori/:id', async (req, res, _query, params) => {
    const context = await authorized(req, res, [{ feature: 'kategori', action: 'delete' }]);
    if (!context) return;
    try {
      return json(res, 200, await tenantData.deleteCategory(
        context.tenant.id, context.user, params.id, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/kategori/bulk-delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kategori', action: 'delete' }]);
    if (!context) return;
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(',');
    try {
      return json(res, 200, await tenantData.deleteCategories(
        context.tenant.id, context.user, ids, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/kategori', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kategori', action: 'view' }]);
    if (!context) return;
    try {
      json(res, 200, { ok: true, rows: await tenantData.categories(context.tenant.id) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/kategori-template.xlsx', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kategori', action: 'view' }]);
    if (!context) return;
    const rows = [
      [{ v: 'TEMPLATE IMPORT KATEGORI POIN', bold: true }],
      [],
      ['NAMA KATEGORI', 'JENIS', 'POIN', 'KETERANGAN'],
      ['Terlambat masuk kelas', 'Pelanggaran', 5, 'Datang setelah bel masuk'],
      ['Juara 1 Lomba Akademik', 'Prestasi', 40, 'Tingkat kabupaten/provinsi/nasional']
    ];
    return importWorkbook(
      res, 'Kategori Poin', rows, [36, 16, 10, 50], 'template-import-kategori-poin.xlsx'
    );
  });

  post('/api/kategori/import/preview', (req, res) =>
    previewImport(req, res, 'kategori', categoryImportPreview));

  post('/api/kategori/import/commit', (req, res) =>
    commitImport(req, res, 'kategori', 'importCategories'));

  post('/api/kategori/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kategori', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await tenantData.saveCategory(
        context.tenant.id, context.user, body, ipOf(req)
      );
      json(res, 200, { ok: true, ...(body.id ? {} : { id: result.id }) });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/siswa', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.students(context.tenant.id, {
        ta: query.ta, semester: query.semester, kelasId: Number(query.kelas) || null,
        q: String(query.q || '').trim(), statusKey: query.status || 'all',
        statusSiswa: query.status_siswa || 'aktif'
      }, context.user);
      json(res, 200, {
        ok: true, rows: result.rows, total: result.rows.length,
        filters: {
          taId: result.selectedYear ? Number(result.selectedYear.id) : null,
          semester: ['ganjil', 'genap'].includes(query.semester) ? query.semester : ''
        }
      });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  get('/api/siswa-template.xlsx', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'view' }]);
    if (!context) return;
    const rows = [
      [{ v: 'TEMPLATE IMPORT DATA SISWA', bold: true }],
      [],
      ['NO', 'NAMA', 'NIS', 'NISN', 'KELAS', 'JENIS KELAMIN', 'TANGGAL LAHIR', 'HP ORANG TUA'],
      [1, 'Ahmad Fauzan', '20241001', '00700001', 'X TKJ 1', 'L', '2009-07-12', '081234567890'],
      [2, 'Nabila Putri', '20241002', '00700002', 'X TKJ 1', 'P', '2009-03-04', '081234567891']
    ];
    return importWorkbook(
      res, 'Siswa', rows, [5, 30, 14, 14, 16, 16, 16, 20], 'template-import-siswa.xlsx'
    );
  });

  post('/api/siswa/import/preview', (req, res) =>
    previewImport(req, res, 'siswa', studentImportPreview));

  post('/api/siswa/import/commit', (req, res) =>
    commitImport(req, res, 'siswa', 'importStudents'));

  get('/api/siswa/:id', async (req, res, query, params) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'view' }]);
    if (!context) return;
    try {
      const detail = await tenantData.studentDetail(context.tenant.id, params.id);
      if (!detail) return fail(res, 404, 'Siswa tidak ditemukan.');
      json(res, 200, { ok: true, ...detail });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/siswa/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const phone = body.parent_phone ? normalizePhone(body.parent_phone) : '';
    if (body.parent_phone && !phone) {
      return fail(res, 400, 'Nomor HP orang tua tidak valid (contoh: 0812-3456-7890).');
    }
    try {
      const result = await tenantData.saveStudent(context.tenant.id, context.user, {
        ...body, tanggal_lahir: parseDOB(body.tanggal_lahir), parent_phone: phone
      }, ipOf(req));
      json(res, 200, { ok: true, id: result.id });
    } catch (error) { return respondWithServiceError(res, error); }
  });

  post('/api/siswa/bulk', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    if (String(body.aksi || '') === 'delete') {
      const deleteContext = await authorized(req, res, [{ feature: 'siswa', action: 'delete' }]);
      if (!deleteContext) return;
    }
    const ids = Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(',');
    try {
      return json(res, 200, await tenantData.bulkStudents(
        context.tenant.id, context.user, ids, String(body.aksi || ''), body.kelas_id, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  del('/api/siswa/:id', async (req, res, _query, params) => {
    const context = await authorized(req, res, [{ feature: 'siswa', action: 'delete' }]);
    if (!context) return;
    try {
      return json(res, 200, await tenantData.deleteStudent(
        context.tenant.id, context.user, params.id, ipOf(req)
      ));
    } catch (error) { return respondWithServiceError(res, error); }
  });

  return Object.freeze({ runScheduledBackup });
};
