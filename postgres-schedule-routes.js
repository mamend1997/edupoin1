'use strict';

module.exports = function mountPostgresScheduleRoutes(api) {
  const {
    get, post, del, json, fail, readBody, contextOf, controlPlane, tenantData,
    scheduleData, calendarData, calendarDocuments, identity, dbm, lib, ipOf, today
  } = api;
  if (!scheduleData || typeof scheduleData.saveSlot !== 'function') {
    throw new TypeError('Service rute jadwal PostgreSQL belum dipasang.');
  }
  if (!calendarData || typeof calendarData.list !== 'function'
    || typeof calendarData.document !== 'function') {
    throw new TypeError('Service kalender akademik PostgreSQL belum dipasang.');
  }
  if (!calendarDocuments || typeof calendarDocuments.printHtml !== 'function'
    || typeof calendarDocuments.excelBuffer !== 'function'
    || typeof calendarDocuments.wordHtml !== 'function'
    || !identity || typeof identity.recordTenantAudit !== 'function') {
    throw new TypeError('Generator dokumen kalender PostgreSQL belum dipasang.');
  }
  const routeOptions = { postgresTenant: true };
  const bool = value => value === true || value === 1 || value === '1' || value === 'true';
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const err = (res, error) => {
    if (error && error.code) {
      console.error('[schedule-postgres] request failed:', error.code);
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    const status = Number(error && error.statusCode);
    if (status >= 400 && status < 500) return fail(res, status, error.message || 'Permintaan tidak valid.', {
      ...(error && error.konflik ? { konflik: error.konflik } : {}),
      ...(error && error.butuh_konfirmasi ? { butuh_konfirmasi: true, jenis: 'peringatan' } : {})
    });
    return fail(res, 400, error && error.message ? error.message : 'Permintaan tidak valid.');
  };
  const getContext = req => contextOf(req);

  async function authorized(req, res, requirements) {
    const context = getContext(req);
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
    const tenant = context.tenant;
    const expired = Number(tenant.lifetime) !== 1 && tenant.aktif_sampai
      && String(tenant.aktif_sampai) < (api.today ? api.today() : new Date().toISOString().slice(0, 10));
    if (['nonaktif', 'ditangguhkan'].includes(String(tenant.status || '')) || expired) {
      fail(res, 402, 'Masa aktif layanan sekolah sudah berakhir (akun ditangguhkan). Silakan perpanjang melalui menu Info & Layanan.');
      return null;
    }
    const roles = dbm.userRoleList(context.user);
    for (const requirement of requirements) {
      if (await controlPlane.tenantFeatureAllowed(tenant.id, requirement.feature)
        && await controlPlane.tenantCan(tenant.id, roles, requirement.feature, requirement.action)) {
        return { ...context, roles };
      }
    }
    fail(res, 403, 'Anda tidak memiliki izin untuk mengakses fitur ini.');
    return null;
  }

  function publicTenantId(req) {
    const value = req && req.__postgresPublicTenant;
    if (value && typeof value === 'object') return Number(value.id) || 0;
    return Number(value) || 0;
  }

  get('/api/jadwal/guru-target', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, {
        ok: true,
        ...await scheduleData.teacherTargets(context.tenant.id, query.ta, query.bulan)
      });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/guru-target', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await scheduleData.saveTeacherTargets(
        context.tenant.id, context.user, body, ipOf(req)
      );
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(clean(body.bulan)) ? body.bulan : undefined;
      return json(res, 200, {
        ...result,
        ...await scheduleData.teacherTargets(context.tenant.id, body.ta, month),
        pesan: `Target jam mengajar ${result.jumlah} guru disimpan.`
      });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  function absoluteUrl(req, path) {
    const forwarded = clean(req.headers && req.headers['x-forwarded-proto']).split(',')[0];
    const protocol = forwarded || (req.socket && req.socket.encrypted ? 'https' : 'http');
    const host = clean(req.headers && req.headers['x-forwarded-host'])
      || clean(req.headers && req.headers.host) || 'localhost';
    return `${protocol}://${host}${path}`;
  }

  function sendBuffer(res, buffer, contentType, filename) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
      'Cache-Control': 'no-store'
    });
    res.end(buffer);
  }

  get('/api/kalender-akademik', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'view' }]);
    if (!context) return;
    try {
      return json(res, 200, {
        ok: true, ...await calendarData.list(context.tenant.id, query.ta, query)
      });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/kalender-akademik/save', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      return json(res, 200, await calendarData.save(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/kalender-akademik/delete', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'delete' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      return json(res, 200, await calendarData.remove(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/kalender-akademik/pengaturan', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      return json(res, 200, await calendarData.saveSettings(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/kalender-akademik/cetak', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'view' }]);
    if (!context) return;
    try {
      const data = await calendarData.document(context.tenant.id, query.ta);
      const html = calendarDocuments.printHtml(data, query);
      await identity.recordTenantAudit(context.tenant.id, context.user, 'CETAK', 'jadwal',
        `Cetak kalender akademik (semester ${query.semester || 'semua'})`, ipOf(req));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/kalender-akademik/export', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'view' }]);
    if (!context) return;
    try {
      const data = await calendarData.document(context.tenant.id, query.ta);
      const buffer = calendarDocuments.excelBuffer(data);
      await identity.recordTenantAudit(context.tenant.id, context.user, 'EXPORT', 'jadwal',
        'Ekspor Excel kalender akademik', ipOf(req));
      const filename = `kalender-akademik-${String(data.ta.nama || today()).replace(/[^\w.-]+/g, '-')}.xlsx`;
      return sendBuffer(res, buffer,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename);
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/kalender-akademik/word', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'kalender_akademik', action: 'view' }]);
    if (!context) return;
    try {
      const data = await calendarData.document(context.tenant.id, query.ta);
      const html = calendarDocuments.wordHtml(data, query);
      await identity.recordTenantAudit(context.tenant.id, context.user, 'EXPORT', 'jadwal',
        'Ekspor Word kalender akademik', ipOf(req));
      const filename = `kalender-akademik-${today()}.doc`;
      res.writeHead(200, {
        'Content-Type': 'application/msword; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${filename}"`
      });
      return res.end(html);
    } catch (error) { return err(res, error); }
  }, routeOptions);

  function matrixMode(value) {
    return ['kelas', 'vertikal', 'guru', 'semua'].includes(String(value)) ? String(value) : 'kelas';
  }

  function classFilter(value) {
    const source = Array.isArray(value) ? value : String(value || '').split(',');
    return [...new Set(source.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  }

  const designDefaults = {
    kode: 1, nama: 1, guru: 1, ruang: 0, gabungan: 1, kolomJam: 72, kolomFont: 7.4
  };

  function parseJsonSetting(value, fallback) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(String(value || '')); } catch (_error) { return fallback; }
  }

  async function scheduleDesign(tenantId) {
    const [settings, year] = await Promise.all([
      tenantData.settings(tenantId),
      tenantData.resolveYear(tenantId)
    ]);
    const selected = year && year.selected || {};
    const currentDate = (today ? today() : new Date().toISOString().slice(0, 10)).split('-');
    const monthNames = lib && lib.BULAN || [
      'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
      'Agustus', 'September', 'Oktober', 'November', 'Desember'
    ];
    const rawDisplay = parseJsonSetting(settings.jadwal_tampil, {});
    const flag = (value, fallback) => value === undefined || value === null || value === ''
      ? fallback : (value === 1 || value === '1' || value === true || String(value).toLowerCase() === 'true' ? 1 : 0);
    const number = (value, min, max, fallback) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? Math.max(min, Math.min(max, parsed)) : fallback;
    };
    const tampil = {
      kode: flag(rawDisplay.kode, designDefaults.kode),
      nama: flag(rawDisplay.nama, designDefaults.nama),
      guru: flag(rawDisplay.guru, designDefaults.guru),
      ruang: flag(rawDisplay.ruang, designDefaults.ruang),
      gabungan: flag(rawDisplay.gabungan, designDefaults.gabungan),
      kolomJam: Math.round(number(rawDisplay.kolomJam, 40, 200, designDefaults.kolomJam)),
      kolomFont: Math.round(number(rawDisplay.kolomFont, 6, 12, designDefaults.kolomFont) * 10) / 10
    };
    return {
      desain: {
        judul: clean(settings.jadwal_judul) || 'JADWAL PELAJARAN',
        semester: clean(settings.jadwal_semester),
        ta_teks: clean(settings.jadwal_ta_teks) || (selected.nama ? `Tahun Pelajaran ${selected.nama}` : ''),
        tempat: clean(settings.jadwal_ttd_tempat) || clean(settings.print_tempat),
        tanggal: clean(settings.jadwal_ttd_tanggal) || `${monthNames[Math.max(0, Number(currentDate[1]) - 1)]} ${currentDate[0] || ''}`.trim(),
        pengawas_tampil: String(settings.jadwal_pengawas_tampil === undefined ? '1' : settings.jadwal_pengawas_tampil) !== '0',
        pengawas_nama: clean(settings.jadwal_pengawas_nama),
        pengawas_nip: clean(settings.jadwal_pengawas_nip),
        kepala_nama: clean(settings.jadwal_kepala_nama) || clean(settings.kepala_nama),
        kepala_nip: clean(settings.jadwal_kepala_nip) || clean(settings.kepala_nip),
        wakasek_nama: clean(settings.jadwal_wakasek_nama) || clean(settings.wakasek_nama),
        wakasek_nip: clean(settings.jadwal_wakasek_nip) || clean(settings.wakasek_nip),
        wakasek_jabatan: clean(settings.jadwal_wakasek_jabatan) || 'Wakasek Kurikulum'
      },
      tampil,
      identitas: {
        sekolah: clean(settings.sekolah_nama),
        kepala_nama: clean(settings.kepala_nama),
        kepala_nip: clean(settings.kepala_nip),
        wakasek_nama: clean(settings.wakasek_nama),
        wakasek_nip: clean(settings.wakasek_nip),
        print_tempat: clean(settings.print_tempat)
      }
    };
  }

  function sessionsFor(data, day) {
    const config = data.config || {};
    const special = config.sesiHari || config.sesi_hari || {};
    return special[day] || config.sesi || [];
  }

  async function matrix(tenantId, query = {}) {
    const mode = matrixMode(query.mode);
    const data = await tenantData.scheduleMatrix(tenantId, query.ta);
    const classIds = classFilter(query.kelas);
    const teacherId = Number(query.guru) || 0;
    const needle = clean(query.q).toLowerCase();
    let classes = data.kelas || [];
    if (classIds.length) {
      const selected = classes.filter(row => classIds.includes(Number(row.id)));
      if (selected.length) classes = selected;
    }

    let rows = data.rows || [];
    if (classIds.length) rows = rows.filter(row => row.kelas_ids.some(id => classIds.includes(Number(id))));
    if (teacherId) rows = rows.filter(row => Number(row.guru_id) === teacherId);
    if (needle) {
      rows = rows.filter(row => [row.mapel_nama, row.mapel_kode, row.guru_nama, row.kelas_nama, row.ruang]
        .some(value => clean(value).toLowerCase().includes(needle)));
    }
    const teachers = data.guru || [];
    const teacherName = teacherId
      ? clean((teachers.find(row => Number(row.id) === teacherId) || {}).nama) : '';
    return {
      ...data, rows, kelas: classes, mode, guruFilter: teacherId, guruNama: teacherName,
      kelasFilter: classIds, filter: { kelas: classIds[0] || 0, guru: teacherId, q: clean(query.q) }
    };
  }

  function exportRows(data) {
    const rows = [
      [{ v: 'JADWAL PELAJARAN', bold: true }],
      [`Tahun Pelajaran: ${data.ta_nama || '-'}`, `Tampilan: ${data.mode}`],
      [],
      ['NO', 'HARI', 'JAM', 'KODE MAPEL', 'MATA PELAJARAN', 'GURU', 'KELAS', 'RUANG']
        .map(value => ({ v: value, bold: true }))
    ];
    for (const [index, slot] of data.rows.entries()) {
      const session = sessionsFor(data, Number(slot.hari))
        .find(item => Number(item.idx) === Number(slot.sesi)) || {};
      rows.push([
        index + 1, (data.hari_label || dbm.HARI_LABEL)[Number(slot.hari)] || slot.hari,
        session.mulai ? `${session.mulai}–${session.selesai}` : '',
        slot.mapel_kode || '', slot.mapel_nama || '', slot.guru_nama || '',
        slot.kelas_nama || '', slot.ruang || ''
      ]);
    }
    if (!data.rows.length) rows.push(['', 'Belum ada slot jadwal pada filter ini.']);
    return lib.xlsxBuffer('JADWAL', rows, [8, 15, 20, 15, 30, 30, 30, 18]);
  }

  function printHtml(data) {
    const esc = lib.esc;
    const body = data.rows.map(row => {
      const session = sessionsFor(data, Number(row.hari))
        .find(item => Number(item.idx) === Number(row.sesi)) || {};
      return `<tr><td>${esc((data.hari_label || dbm.HARI_LABEL)[Number(row.hari)] || row.hari)}</td>` +
        `<td>${esc(session.label || `Jam ke-${row.sesi}`)} ${esc(session.mulai || '')}–${esc(session.selesai || '')}</td>` +
        `<td>${esc(row.mapel_kode || '')} ${esc(row.mapel_nama || '')}</td>` +
        `<td>${esc(row.kelas_nama || '')}</td><td>${esc(row.guru_nama || '')}</td><td>${esc(row.ruang || '')}</td></tr>`;
    }).join('');
    const title = clean((data.desain || {}).judul) || 'JADWAL PELAJARAN';
    return `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>${esc(title)}</title>` +
      `<style>@page{size:A4 landscape;margin:12mm}body{font:12px Arial,sans-serif;color:#111}h1{text-align:center}` +
      `table{width:100%;border-collapse:collapse}th,td{border:1px solid #444;padding:6px;text-align:center}` +
      `th{background:#eee}@media print{button{display:none}}</style></head><body>` +
      `<h1>${esc(title)}</h1><p>${esc(data.ta_nama || '')}</p>` +
      `<table><thead><tr><th>Hari</th><th>Jam</th><th>Mata Pelajaran</th><th>Kelas</th><th>Guru</th><th>Ruang</th></tr></thead>` +
      `<tbody>${body || '<tr><td colspan="6">Belum ada slot jadwal.</td></tr>'}</tbody></table>` +
      `</body></html>`;
  }

  function sendPrint(res, html) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }

  async function qrPair(url) {
    const qr = require('qrcode');
    return {
      svg: await qr.toString(url, { type: 'svg', width: 260, margin: 1 }),
      png: await qr.toDataURL(url, { width: 360, margin: 1 })
    };
  }

  async function publicData(req, query, token) {
    const tenantId = publicTenantId(req);
    if (!tenantId) throw Object.assign(new Error('Tautan jadwal tidak ditemukan atau sudah tidak berlaku.'), { statusCode: 404 });
    const config = await scheduleData.publicSettings(tenantId);
    if (!config.aktif || !config.token || config.token !== String(token || '')) {
      throw Object.assign(new Error('Tautan jadwal tidak ditemukan atau sudah tidak berlaku.'), { statusCode: 404 });
    }
    return { tenantId, data: await matrix(tenantId, query) };
  }

  get('/api/jadwal/desain', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const design = await scheduleDesign(context.tenant.id);
      return json(res, 200, { ok: true, ...design, contoh_url: '/api/jadwal/cetak?mode=kelas' });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/desain', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    const body = await readBody(req);
    const text = (value, max = 120) => clean(value).replace(/\s+/g, ' ').slice(0, max);
    const title = text(body.judul, 80);
    if (!title) return fail(res, 400, 'Judul utama jadwal wajib diisi.');
    let display = null;
    if (body.tampil && typeof body.tampil === 'object') {
      const flag = (value, fallback) => value === undefined || value === null || value === ''
        ? fallback : (value === 1 || value === '1' || value === true || String(value).toLowerCase() === 'true' ? 1 : 0);
      const number = (value, min, max, fallback) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? Math.max(min, Math.min(max, parsed)) : fallback;
      };
      display = {
        kode: flag(body.tampil.kode, 1), nama: flag(body.tampil.nama, 1),
        guru: flag(body.tampil.guru, 1), ruang: flag(body.tampil.ruang, 0),
        gabungan: flag(body.tampil.gabungan, 1),
        kolomJam: Math.round(number(body.tampil.kolomJam, 40, 200, 72)),
        kolomFont: Math.round(number(body.tampil.kolomFont, 6, 12, 7.4) * 10) / 10
      };
      if (!display.kode && !display.nama) {
        return fail(res, 400, 'Pilih minimal salah satu: Kode Mapel atau Nama Mapel untuk isi sel jadwal.');
      }
    }
    const values = {
      jadwal_judul: title,
      jadwal_semester: text(body.semester, 60),
      jadwal_ta_teks: text(body.ta_teks, 80),
      jadwal_ttd_tempat: text(body.tempat, 60),
      jadwal_ttd_tanggal: text(body.tanggal, 60),
      jadwal_pengawas_tampil: body.pengawas_tampil === undefined
        || body.pengawas_tampil === 1 || body.pengawas_tampil === '1' || body.pengawas_tampil === true ? '1' : '0',
      jadwal_pengawas_nama: text(body.pengawas_nama, 120),
      jadwal_pengawas_nip: text(body.pengawas_nip, 40),
      jadwal_kepala_nama: text(body.kepala_nama, 120),
      jadwal_kepala_nip: text(body.kepala_nip, 40),
      jadwal_wakasek_nama: text(body.wakasek_nama, 120),
      jadwal_wakasek_nip: text(body.wakasek_nip, 40),
      jadwal_wakasek_jabatan: text(body.wakasek_jabatan, 60) || 'Wakasek Kurikulum'
    };
    if (display) values.jadwal_tampil = JSON.stringify(display);
    try {
      await tenantData.saveSettingValues(context.tenant.id, context.user, values, ipOf(req), 'UBAH DESAIN JADWAL');
      const design = await scheduleDesign(context.tenant.id);
      return json(res, 200, { ok: true, ...design, pesan: 'Desain cetak jadwal tersimpan.' });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/slot', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      return json(res, 200, await scheduleData.saveSlot(
        context.tenant.id, context.user, await readBody(req), ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/move', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      return json(res, 200, await scheduleData.moveSlot(
        context.tenant.id, context.user, await readBody(req), ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/duplikat', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      return json(res, 200, await scheduleData.duplicateSlot(
        context.tenant.id, context.user, await readBody(req), ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  del('/api/jadwal/slot/:id', async (req, res, _query, params) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'delete' }]);
    if (!context) return;
    try {
      return json(res, 200, await scheduleData.deleteSlot(
        context.tenant.id, context.user, params.id, ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/slot/delete-masal', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'delete' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      return json(res, 200, await scheduleData.deleteSlots(
        context.tenant.id, context.user, body.ta, body.ids, ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/reset', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'delete' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      return json(res, 200, await scheduleData.deleteSlots(
        context.tenant.id, context.user, body.ta, [], ipOf(req), true
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/jadwal/ai/ruang', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const result = await tenantData.scheduleMatrix(context.tenant.id);
      return json(res, 200, { ok: true, ruang: result.ruang || [] });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/ai/ruang', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      const result = await scheduleData.saveRoom(
        context.tenant.id, context.user, await readBody(req), ipOf(req)
      );
      const matrixData = await tenantData.scheduleMatrix(context.tenant.id);
      return json(res, 200, { ok: true, ...result, ruang: matrixData.ruang || [] });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/ai/ruang/hapus', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await scheduleData.deleteRoom(context.tenant.id, context.user, body.id, ipOf(req));
      const matrixData = await tenantData.scheduleMatrix(context.tenant.id);
      return json(res, 200, { ok: true, ...result, ruang: matrixData.ruang || [] });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/jadwal/template.xlsx', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const settings = await tenantData.settings(context.tenant.id);
      const rows = [
        [{ v: settings.sekolah_nama || 'SEKOLAH', bold: true }], [],
        ['HARI', 'JAM MULAI', 'KODE MAPEL', 'MAPEL', 'GURU (USERNAME/NAMA)', 'KELAS (PISAH KOMA)', 'RUANG']
          .map(value => ({ v: value, bold: true })),
        ['Senin', '07:45', 'BIN', 'Bahasa Indonesia', 'guru', 'X TKJ 1, X AKL 1', 'Aula']
      ];
      return sendBuffer(res, lib.xlsxBuffer('JADWAL', rows, [12, 12, 14, 24, 24, 30, 12]),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'template-jadwal-pelajaran.xlsx');
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/import/preview', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const encoded = String(body.base64 || '').replace(/^data:[^,]*,/, '');
      if (!encoded || encoded.length > 12 * 1024 * 1024) return fail(res, 400, 'Berkas kosong atau melebihi batas ukuran impor.');
      return json(res, 200, await scheduleData.importPreview(
        context.tenant.id, Buffer.from(encoded, 'base64'), String(body.filename || ''), body.ta
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/import/commit', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const encoded = String(body.base64 || '').replace(/^data:[^,]*,/, '');
      if (!encoded || encoded.length > 12 * 1024 * 1024) return fail(res, 400, 'Berkas kosong atau melebihi batas ukuran impor.');
      return json(res, 200, await scheduleData.importCommit(
        context.tenant.id, context.user, Buffer.from(encoded, 'base64'),
        String(body.filename || ''), body.ta, String(body.mode) === 'ganti' ? 'ganti' : 'tambah', ipOf(req)
      ));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/jadwal/export.xlsx', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const data = await matrix(context.tenant.id, query);
      await api.identity.recordTenantAudit(context.tenant.id, context.user, 'EXPORT', 'jadwal',
        `Ekspor jadwal Excel (${data.mode}, ${data.rows.length} slot)`, ipOf(req));
      return sendBuffer(res, exportRows(data),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        `jadwal-pelajaran-${data.mode}-${data.ta || 'aktif'}.xlsx`);
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/jadwal/cetak', async (req, res, query) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const data = await matrix(context.tenant.id, query);
      const settings = await tenantData.settings(context.tenant.id);
      data.desain = { judul: settings.jadwal_judul || 'JADWAL PELAJARAN' };
      await api.identity.recordTenantAudit(context.tenant.id, context.user, 'CETAK', 'jadwal',
        `Cetak jadwal pelajaran (${data.mode}, ${data.rows.length} slot)`, ipOf(req));
      return sendPrint(res, printHtml(data));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/jadwal/publik', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const config = await scheduleData.publicSettings(context.tenant.id);
      const path = config.token ? `/jadwal-publik/${config.token}` : '';
      return json(res, 200, { ok: true, token: config.token, aktif: config.aktif,
        path, url: path ? absoluteUrl(req, path) : '' });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  post('/api/jadwal/publik', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'write' }]);
    if (!context) return;
    try {
      const result = await scheduleData.savePublic(
        context.tenant.id, context.user, await readBody(req),
        code => `${code}.jp.${require('node:crypto').randomBytes(12).toString('hex')}`, ipOf(req)
      );
      const path = `/jadwal-publik/${result.token}`;
      return json(res, 200, { ...result, path, url: absoluteUrl(req, path), pesan: 'Tautan publik jadwal disimpan.' });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/jadwal/publik/qr', async (req, res) => {
    const context = await authorized(req, res, [{ feature: 'jadwal', action: 'view' }]);
    if (!context) return;
    try {
      const config = await scheduleData.publicSettings(context.tenant.id);
      if (!config.token) return fail(res, 404, 'Tautan publik jadwal belum dibuat.');
      const path = `/jadwal-publik/${config.token}`;
      const url = absoluteUrl(req, path);
      return json(res, 200, { ok: true, url, path, token: config.token, aktif: config.aktif, qr: await qrPair(url) });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/public/jadwal/:token/qr', async (req, res, _query, params) => {
    try {
      await publicData(req, {}, params.token);
      const url = absoluteUrl(req, `/jadwal-publik/${params.token}`);
      return json(res, 200, { ok: true, url, qr: await qrPair(url) });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/public/jadwal/:token/export.xlsx', async (req, res, query, params) => {
    try {
      const { data } = await publicData(req, query, params.token);
      return sendBuffer(res, exportRows(data),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        `jadwal-pelajaran-${data.mode}-${data.ta || 'aktif'}.xlsx`);
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/public/jadwal/:token/cetak', async (req, res, query, params) => {
    try {
      const { tenantId, data } = await publicData(req, query, params.token);
      const settings = await tenantData.settings(tenantId);
      data.desain = { judul: settings.jadwal_judul || 'JADWAL PELAJARAN' };
      return sendPrint(res, printHtml(data));
    } catch (error) { return err(res, error); }
  }, routeOptions);

  get('/api/public/jadwal/:token', async (req, res, query, params) => {
    try {
      const { tenantId, data } = await publicData(req, query, params.token);
      const publicRows = data.rows.map(row => ({
        id: row.id, hari: row.hari, sesi: row.sesi, mapel_id: row.mapel_id,
        mapel_nama: row.mapel_nama, mapel_kode: row.mapel_kode,
        guru_id: row.guru_id, guru_nama: row.guru_nama,
        kelas_ids: row.kelas_ids, kelas_nama: row.kelas_nama,
        kelas: row.kelas, ruang: row.ruang, merged: row.merged
      }));
      return json(res, 200, {
        ok: true, ta: data.ta, ta_nama: data.ta_nama, mode: data.mode,
        rows: publicRows, kelas: data.kelas.map(row => ({
          id: Number(row.id), nama: row.nama, tingkat: row.tingkat,
          ta_id: Number(row.tahun_ajaran_id) || null
        })),
        guru: (data.guru || []).map(row => ({ id: Number(row.id), nama: row.nama })),
        filter: data.filter, hari_label: data.hari_label, sekolah: {
          nama: clean((await tenantData.settings(tenantId)).sekolah_nama)
        },
        config: {
          hari: data.config && data.config.hari || [],
          sesi: data.config && data.config.sesi || [],
          sesi_hari: data.config && data.config.sesiHari || {}
        }
      });
    } catch (error) { return err(res, error); }
  }, routeOptions);

  return Object.freeze({ registered: true });
};
