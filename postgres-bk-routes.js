'use strict';

function mountPostgresBkRoutes(api) {
  const {
    get, post, del, json, fail, readBody, contextOf, bkData, controlPlane, dbm,
    identity, ipOf, lib, sendFile, sendHtml, doc, printdoc
  } = api;
  const PG = { postgresTenant: true };

  const bool = value => value === true || value === 1 || value === '1'
    || value === 'on' || value === 'true';
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const publicTenant = req => req && req.__postgresPublicTenant ? req.__postgresPublicTenant : null;
  const xlsxRead = require('./xlsx-read');
  const printRenderer = printdoc || require('./printdoc');
  const wordDoc = doc || require('./doc');
  const normalizeHeader = value => clean(value).toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const escapeHtml = value => lib && typeof lib.esc === 'function'
    ? lib.esc(value) : String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const sendDocumentHtml = (res, html, filename) => {
    if (filename) {
      res.writeHead(200, {
        'Content-Type': 'application/msword; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${filename}"`
      });
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    return res.end(html);
  };

  function previewQuestions(kode, buffer, filename) {
    const sheets = /\.csv$/i.test(String(filename || ''))
      ? xlsxRead.readCsv(buffer.toString('utf8')) : xlsxRead.readXlsx(buffer);
    const rows = sheets && sheets[0] && sheets[0].rows || [];
    const headerIndex = rows.findIndex(row => {
      const headers = row.map(cell => normalizeHeader(xlsxRead.cellText(cell)));
      const hasText = headers.some(value => ['pernyataan', 'soal', 'pertanyaan', 'teks']
        .some(name => value.includes(name)));
      const hasCategory = headers.some(value => ['kategori', 'bidang', 'tipe', 'dimensi']
        .some(name => value.includes(name)));
      return hasText && hasCategory;
    });
    if (headerIndex < 0) throw new Error('Header kolom (NO, PERNYATAAN, KATEGORI, INDIKATOR) tidak ditemukan pada berkas.');
    const headers = rows[headerIndex].map(cell => normalizeHeader(xlsxRead.cellText(cell)));
    const findColumn = names => headers.findIndex(value => names.some(name => value.includes(name)));
    const textCol = findColumn(['pernyataan', 'soal', 'pertanyaan', 'teks']);
    const categoryCol = findColumn(['kategori', 'bidang', 'tipe', 'dimensi']);
    const indicatorCol = findColumn(['indikator', 'sub', 'keterangan']);
    const categories = (dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode]) || [];
    const keys = categories.map(item => clean(item.key).toLowerCase());
    const labelMap = Object.fromEntries(categories.map(item => [normalizeHeader(item.label), item.key]));
    const output = [];
    for (let index = headerIndex + 1; index < rows.length; index++) {
      const row = rows[index] || [];
      const valueAt = col => col < 0 ? '' : clean(xlsxRead.cellText(row[col]));
      const teks = valueAt(textCol);
      if (!teks || /^(jumlah|total|keterangan|catatan)\b/i.test(teks)) continue;
      const rawCategory = valueAt(categoryCol);
      const normalized = normalizeHeader(rawCategory);
      const categoryKey = keys.find(key => key === normalized) || labelMap[normalized]
        || (keys.length === 1 ? keys[0] : '');
      const errors = [];
      if (teks.length < 5) errors.push('Pernyataan terlalu pendek');
      if (keys.length && !categoryKey) {
        errors.push(`Kategori "${rawCategory || '-'}" tidak dikenal (pilih: ${keys.join(', ')})`);
      }
      output.push({
        baris: index + 1, teks, kategori: categoryKey || rawCategory,
        kategori_label: categories.find(item => item.key === categoryKey)?.label || rawCategory,
        indikator: valueAt(indicatorCol), error: errors.join(' • ')
      });
    }
    return output;
  }

  async function authorized(req, res, feature, action = 'view') {
    const context = contextOf(req);
    if (!context || !context.user) {
      fail(res, 401, 'Sesi sekolah berakhir. Silakan masuk kembali.');
      return null;
    }
    if (context.scope !== 'tenant' || !context.tenant) {
      fail(res, 400, 'Endpoint BK/asesmen hanya tersedia pada panel sekolah.');
      return null;
    }
    if (!controlPlane || typeof controlPlane.settings !== 'function') {
      fail(res, 503, 'Pemeriksaan pemeliharaan PostgreSQL belum tersedia.');
      return null;
    }
    const maintenance = await controlPlane.settings();
    if (bool(maintenance.maintenance_aktif)) {
      fail(res, 503, maintenance.maintenance_pesan || 'Sistem sedang dalam pemeliharaan.');
      return null;
    }
    const today = typeof api.today === 'function'
      ? api.today() : new Date().toISOString().slice(0, 10);
    if (['nonaktif', 'ditangguhkan'].includes(String(context.tenant.status || ''))
      || (Number(context.tenant.lifetime) !== 1 && context.tenant.aktif_sampai
        && String(context.tenant.aktif_sampai) < today)) {
      fail(res, 402, 'Masa aktif layanan sekolah sudah berakhir (akun ditangguhkan). Silakan perpanjang melalui menu Info & Layanan.');
      return null;
    }
    if (!controlPlane || typeof controlPlane.tenantFeatureAllowed !== 'function'
      || typeof controlPlane.tenantCan !== 'function') {
      fail(res, 503, 'Pemeriksaan fitur dan izin PostgreSQL belum tersedia.');
      return null;
    }
    const roles = dbm && typeof dbm.userRoleList === 'function'
      ? dbm.userRoleList(context.user) : [context.user.role].filter(Boolean);
    const allowed = await controlPlane.tenantFeatureAllowed(context.tenant.id, feature);
    if (!allowed) {
      fail(res, 403, 'Fitur tidak tersedia untuk paket sekolah ini.');
      return null;
    }
    if (!await controlPlane.tenantCan(context.tenant.id, roles, feature, action)) {
      fail(res, 403, 'Anda tidak memiliki izin untuk mengakses fitur ini.');
      return null;
    }
    return { ...context, roles };
  }

  async function serviceError(res, error) {
    if (error && error.code) {
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    return fail(res, error && error.statusCode ? Number(error.statusCode) : 400,
      error && error.message ? error.message : 'Permintaan tidak valid.');
  }

  async function audit(context, action, detail, ip) {
    if (identity && typeof identity.recordTenantAudit === 'function') {
      await identity.recordTenantAudit(context.tenant.id, context.user, action,
        'bimbingan_konseling', detail, ip);
    }
  }

  const qrPair = async url => {
    const qrcode = require('qrcode');
    const svg = await qrcode.toString(url, { type: 'svg', margin: 1, width: 260 });
    const png = await qrcode.toDataURL(url, { margin: 1, width: 520 });
    return { svg, png };
  };

  /* ========== Kanal Aduan Kekerasan ========== */
  get('/api/aduan', async (req, res, query) => {
    const context = await authorized(req, res, 'aduan', 'view');
    if (!context) return;
    try {
      const result = await bkData.aduanList(context.tenant.id, context.user, {
        status: query.status, q: query.q
      });
      const link = await bkData.ensureAduanToken(context.tenant.id, context.user);
      const publicUrl = `${api.appBaseUrl(req)}/aduan/${link.token}`;
      return json(res, 200, { ok: true, ...result, link: { ...link, url: publicUrl },
        guru: { id: context.user.id, nama: context.user.nama },
        status_list: dbm.ADUAN_STATUS || [
          { key: 'baru', label: 'Baru' }, { key: 'diproses', label: 'Diproses' },
          { key: 'selesai', label: 'Selesai' }
        ] });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/aduan/qr', async (req, res) => {
    const context = await authorized(req, res, 'aduan', 'view');
    if (!context) return;
    try {
      const link = await bkData.ensureAduanToken(context.tenant.id, context.user);
      const url = `${api.appBaseUrl(req)}/aduan/${link.token}`;
      return json(res, 200, { ok: true, ...link, url, qr: await qrPair(url) });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/aduan/reset', async (req, res) => {
    const context = await authorized(req, res, 'aduan', 'write');
    if (!context) return;
    await readBody(req);
    try {
      const crypto = require('crypto');
      const result = await api.postgres.withSchema(
        api.postgres.schemaForTenantId(context.tenant.id),
        () => api.postgres.query(
          'UPDATE users SET aduan_token=$1,aduan_token_at=$2 WHERE id=$3 RETURNING aduan_token',
          [`${context.tenant.kode || context.tenant.code || '0000'}.aduan.${crypto.randomBytes(10).toString('hex')}`,
            new Date().toISOString(), Number(context.user.id)]
        )
      );
      const token = result.rows[0].aduan_token;
      await audit(context, 'UBAH', 'Mereset token/QR Kanal Aduan Kekerasan (QR lama tidak berlaku)', ipOf(req));
      const url = `${api.appBaseUrl(req)}/aduan/${token}`;
      return json(res, 200, { ok: true, link: { token, url }, qr: await qrPair(url),
        pesan: 'QR baru dibuat. QR lama tidak berlaku lagi.' });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/aduan/status', async (req, res) => {
    const context = await authorized(req, res, 'aduan', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.aduanStatus(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/aduan/layanan', async (req, res) => {
    const context = await authorized(req, res, 'aduan', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      await api.postgres.withSchema(
        api.postgres.schemaForTenantId(context.tenant.id),
        () => api.postgres.query(
          'UPDATE users SET aduan_keswa=$1,aduan_ppa=$2 WHERE id=$3',
          [clean(body.keswa).slice(0, 120), clean(body.ppa).slice(0, 120), Number(context.user.id)]
        )
      );
      await audit(context, 'UBAH', 'Memperbarui nomor layanan bantuan Kanal Aduan', ipOf(req));
      return json(res, 200, { ok: true, pesan: 'Nomor layanan bantuan tersimpan.' });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/aduan/delete', async (req, res) => {
    const context = await authorized(req, res, 'aduan', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.aduanDelete(
        context.tenant.id, context.user, body.ids || body.id, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/aduan/export', async (req, res) => {
    const context = await authorized(req, res, 'aduan', 'view');
    if (!context) return;
    try {
      const result = await bkData.aduanList(context.tenant.id, context.user, {});
      const rows = [
        ['TANGGAL', 'NAMA SISWA', 'KELAS', 'JENIS', 'KRONOLOGI', 'STATUS'],
        ...result.rows.map(row => [row.created_at || '', row.nama_siswa || '', row.kelas_nama || '',
          row.jenis || '', row.kronologi || '', row.status || 'baru'])
      ];
      if (lib && typeof lib.xlsxBuffer === 'function' && typeof sendFile === 'function') {
        const buffer = lib.xlsxBuffer('Aduan Kekerasan', rows, [18, 24, 16, 20, 50, 12]);
        await audit(context, 'EKSPOR', 'Ekspor daftar aduan kekerasan', ipOf(req));
        return sendFile(res, buffer,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'aduan-kekerasan.xlsx');
      }
      const csv = rows.map(row => row.map(value =>
        /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value)
      ).join(',')).join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aduan-kekerasan.csv"' });
      return res.end(csv);
    } catch (error) { return serviceError(res, error); }
  }, PG);

  const aduanStatusLabel = key => {
    const item = (dbm.ADUAN_STATUS || []).find(status => status.key === key);
    return item ? item.label : clean(key) || '-';
  };
  const formatIdDate = value => {
    const date = clean(value).slice(0, 10);
    return lib && typeof lib.tglID === 'function' ? lib.tglID(date) : date;
  };
  function aduanReportBody(rows, user) {
    const counts = { baru: 0, diproses: 0, selesai: 0 };
    for (const row of rows) if (counts[row.status] !== undefined) counts[row.status]++;
    const tableRows = rows.map((row, index) => `<tr>
      <td class="c">${index + 1}</td><td class="c">${escapeHtml(formatIdDate(row.created_at))}</td>
      <td>${escapeHtml(row.nama_siswa || '-')}<br><span class="pill">${escapeHtml(row.kelas_nama || '-')}</span></td>
      <td>${escapeHtml(row.jenis || '-')}</td><td>${escapeHtml(row.lokasi || '-')}</td>
      <td class="c">${escapeHtml(aduanStatusLabel(row.status))}</td>
      <td>${escapeHtml(row.tanggapan || '-').replace(/\n/g, '<br>')}${row.tanggapan_oleh
        ? `<br><span class="muted">oleh ${escapeHtml(row.tanggapan_oleh)}</span>` : ''}</td></tr>`).join('');
    const details = rows.map((row, index) => `<div class="aduan-item">
      <div class="aduan-head">${index + 1}. ${escapeHtml(row.nama_siswa || '-')} — ${escapeHtml(row.kelas_nama || '-')} · ${escapeHtml(aduanStatusLabel(row.status))}</div>
      <table class="detail">
        <tr><th style="width:22%">Tanggal Laporan</th><td>${escapeHtml(formatIdDate(row.created_at))}</td></tr>
        <tr><th>Jenis Kekerasan</th><td>${escapeHtml(row.jenis || '-')}</td></tr>
        <tr><th>Lokasi Kejadian</th><td>${escapeHtml(row.lokasi || '-')}</td></tr>
        <tr><th>Kronologi</th><td>${escapeHtml(row.kronologi || '-').replace(/\n/g, '<br>')}</td></tr>
        <tr><th>Terduga Pelaku</th><td>${escapeHtml(row.pelaku || '-')}</td></tr>
        <tr><th>Kontak Pelapor</th><td>${escapeHtml(row.kontak || '-')}</td></tr>
        <tr><th>Tindak Lanjut</th><td>${escapeHtml(row.tanggapan || 'Belum ditindaklanjuti').replace(/\n/g, '<br>')}
          ${row.tanggapan_oleh ? `<br><span class="muted">Ditangani oleh ${escapeHtml(row.tanggapan_oleh)} · ${escapeHtml(clean(row.tanggapan_at).slice(0, 16))}</span>` : ''}</td></tr>
      </table></div>`).join('');
    return `<div class="meta"><span>Guru BK: <b>${escapeHtml(user.nama)}</b></span>
      <span>Jumlah aduan: <b>${rows.length}</b></span>
      <span>Baru: <b>${counts.baru}</b> · Diproses: <b>${counts.diproses}</b> · Selesai: <b>${counts.selesai}</b></span>
      <span>Dicetak: <b>${escapeHtml(lib && typeof lib.stampID === 'function' ? lib.stampID() : new Date().toISOString())}</b></span></div>
      <h3 class="sec">A. Rekapitulasi Aduan</h3>
      <table><thead><tr><th style="width:30px">No</th><th style="width:74px">Tanggal</th><th style="width:16%">Pelapor</th>
      <th style="width:18%">Jenis</th><th style="width:14%">Lokasi</th><th style="width:74px">Status</th><th>Tindak Lanjut</th></tr></thead>
      <tbody>${tableRows || '<tr><td colspan="7" class="c muted">Belum ada aduan pada kanal ini.</td></tr>'}</tbody></table>
      <h3 class="sec">B. Rincian &amp; Tindak Lanjut</h3>${details || '<p class="muted">Tidak ada rincian.</p>'}`;
  }
  const aduanCss = `.pill{display:inline-block;padding:1px 6px;border-radius:999px;font-size:8.4pt;border:1px solid #cbd5e1;background:#f8fafc}
    .aduan-item{page-break-inside:avoid;margin:0 0 12px}.aduan-head{font-weight:700;font-size:10pt;margin:8px 0 4px}
    .detail th{background:#f8fafc;text-align:left}.detail td{white-space:pre-wrap}`;
  function aduanTtd(settings) {
    const place = clean(settings.print_tempat);
    const date = formatIdDate(todayText(api));
    return `<div class="ttd-grid"><div class="ttd"><div>Mengetahui,<br>Kepala Sekolah</div>
      <div class="nm">${escapeHtml(settings.kepala_nama || '................................')}</div>
      <div>NIP. ${escapeHtml(settings.kepala_nip || '................................')}</div></div>
      <div class="ttd"><div>${place ? `${escapeHtml(place)}, ` : ''}${escapeHtml(date)}<br>${escapeHtml(settings.bk_ttd_jabatan || 'Koordinator BK')}</div>
      <div class="nm">${escapeHtml(settings.bk_ttd_guru_nama || settings.bk_ttd_nama || '................................')}</div>
      <div>NIP. ${escapeHtml(settings.bk_ttd_nip || '................................')}</div></div></div>`;
  }
  async function aduanDocument(req, res, query, id, asWord) {
    const context = await authorized(req, res, 'aduan', 'view');
    if (!context) return;
    try {
      const [rows, settings] = await Promise.all([
        bkData.aduanRowsForOwner(context.tenant.id, context.user, query, id),
        bkData.settings(context.tenant.id)
      ]);
      if (Number(id) > 0 && !rows.length) {
        return fail(res, 404, 'Aduan tidak ditemukan atau bukan milik kanal Anda.');
      }
      const detail = Number(id) > 0;
      const title = detail ? 'Rincian Aduan Kekerasan & Tindak Lanjut'
        : 'Laporan Kanal Aduan Kekerasan & Tindak Lanjut';
      const body = `${aduanReportBody(rows, context.user)}${aduanTtd(settings)}`;
      const subtitle = `Kanal ${context.user.nama} · ${settings.sekolah_nama || ''}`;
      if (asWord) {
        const html = wordDoc.wordPage({
          settings, title: title.toUpperCase(), subtitle, body
        });
        await audit(context, 'EXPORT', `Ekspor Word ${detail ? `rincian aduan #${id}` : 'laporan aduan kekerasan'}`, ipOf(req));
        return sendDocumentHtml(res, html, detail ? `aduan-${id}.doc` : `aduan-kekerasan-${todayText(api)}.doc`);
      }
      const html = printRenderer.page({
        settings, title, subtitle, body, css: aduanCss,
        paper: settings.print_paper || 'A4'
      });
      await audit(context, 'CETAK', `Cetak ${detail ? `rincian aduan #${id}` : `laporan aduan kekerasan (${rows.length} aduan)`}`, ipOf(req));
      return sendDocumentHtml(res, html);
    } catch (error) { return serviceError(res, error); }
  }
  get('/api/aduan/cetak', (req, res, query) => aduanDocument(req, res, query, 0, false), PG);
  get('/api/aduan/word', (req, res, query) => aduanDocument(req, res, query, 0, true), PG);
  get('/api/aduan/:id/cetak', (req, res, query, params) =>
    aduanDocument(req, res, query, params.id, false), PG);
  get('/api/aduan/:id/word', (req, res, query, params) =>
    aduanDocument(req, res, query, params.id, true), PG);

  get('/api/public/aduan/:token/siswa', async (req, res, query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan aduan tidak ditemukan atau sudah tidak berlaku.');
    try {
      const guru = await bkData.aduanPublicResolve(tenant.id, params.token);
      if (!guru) return fail(res, 404, 'Tautan aduan tidak ditemukan atau sudah tidak berlaku.');
      return json(res, 200, { ok: true,
        rows: await bkData.publicStudentSearch(tenant.id, query.q, query.limit) });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/public/aduan/:token', async (req, res, _query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan aduan tidak ditemukan atau sudah tidak berlaku.');
    try {
      const guru = await bkData.aduanPublicResolve(tenant.id, params.token);
      if (!guru) return fail(res, 404, 'Tautan aduan tidak ditemukan atau sudah tidak berlaku.');
      const [settings, classes] = await Promise.all([
        bkData.settings(tenant.id), bkData.publicClasses(tenant.id)
      ]);
      return json(res, 200, {
        ok: true,
        guru: { nama: guru.nama, jabatan: guru.jabatan || (dbm.roleLabelOf ? dbm.roleLabelOf(guru) : '') },
        layanan: { keswa: guru.aduan_keswa || '', ppa: guru.aduan_ppa || '' },
        sekolah: { nama: settings.sekolah_nama || tenant.nama || '', alamat: settings.sekolah_alamat || '', logo: settings.logo || '' },
        kelas: classes,
        jenis: dbm.ADUAN_JENIS || ['Perundungan', 'Pelecehan', 'Kekerasan Fisik', 'Kekerasan Psikis', 'Lainnya']
      });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/public/aduan/:token', async (req, res, _query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan aduan tidak ditemukan atau sudah tidak berlaku.');
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.aduanSubmit(tenant.id, params.token, body));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  /* ========== Program Layanan BK ========== */
  get('/api/bk/layanan', async (req, res, query) => {
    const context = await authorized(req, res, 'bk_layanan', 'view');
    if (!context) return;
    try {
      const [rows, jenis] = await Promise.all([
        bkData.bkLayananList(context.tenant.id, query),
        bkData.bkJenisList(context.tenant.id)
      ]);
      const [master, settings] = await Promise.all([
        bkData.bkMaster(context.tenant.id), bkData.settings(context.tenant.id)
      ]);
      return json(res, 200, {
        ok: true, rows: rows.rows, counts: rows.counts, jenis,
        kategori: dbm.BK_KATEGORI || [], kelas: master.kelas, siswa: master.siswa,
        ttd: {
          nama: settings.bk_ttd_nama || '', nip: settings.bk_ttd_nip || '',
          jabatan: settings.bk_ttd_jabatan || 'Koordinator BK',
          guru_nama: settings.bk_ttd_guru_nama || '',
          kepala_nama: settings.kepala_nama || '', kepala_nip: settings.kepala_nip || ''
        }
      });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/bk/layanan/save', async (req, res) => {
    const context = await authorized(req, res, 'bk_layanan', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.saveBkLayanan(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  if (typeof del === 'function') {
    del('/api/bk/layanan/:id', async (req, res, _query, params) => {
      const context = await authorized(req, res, 'bk_layanan', 'delete');
      if (!context) return;
      try {
        return json(res, 200, await bkData.deleteBkLayananSingle(
          context.tenant.id, context.user, params.id, ipOf(req)
        ));
      } catch (error) { return serviceError(res, error); }
    }, PG);
  }

  post('/api/bk/layanan/delete-masal', async (req, res) => {
    const context = await authorized(req, res, 'bk_layanan', 'delete');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.deleteBkLayanan(
        context.tenant.id, context.user, body.ids || body.id, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/bk/layanan/export', async (req, res, query) => {
    const context = await authorized(req, res, 'bk_layanan', 'view');
    if (!context) return;
    try {
      const rowsData = await bkData.bkLayananList(context.tenant.id, query);
      const rows = [
        ['TANGGAL', 'JENIS', 'TOPIK', 'KATEGORI', 'TEMPAT', 'HASIL'],
        ...rowsData.rows.map(row => [row.tanggal || '', row.jenis_nama || '', row.topik || '',
          row.kategori || '', row.tempat || '', row.hasil || ''])
      ];
      if (lib && typeof lib.xlsxBuffer === 'function' && typeof sendFile === 'function') {
        const buffer = lib.xlsxBuffer('Program Layanan BK', rows, [12, 24, 32, 16, 20, 40]);
        await audit(context, 'EKSPOR', 'Ekspor program layanan BK', ipOf(req));
        return sendFile(res, buffer,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'layanan-bk.xlsx');
      }
      const csv = rows.map(row => row.map(value =>
        /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value)
      ).join(',')).join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="layanan-bk.csv"' });
      return res.end(csv);
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/bk/jenis', async (req, res) => {
    const context = await authorized(req, res, 'bk_layanan', 'view');
    if (!context) return;
    try { return json(res, 200, { ok: true, rows: await bkData.bkJenisList(context.tenant.id) }); }
    catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/bk/jenis/save', async (req, res) => {
    const context = await authorized(req, res, 'bk_layanan', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.saveBkJenis(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/bk/jenis/delete', async (req, res) => {
    const context = await authorized(req, res, 'bk_layanan', 'delete');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.deleteBkJenis(
        context.tenant.id, context.user, body.id, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/bk/ttd', async (req, res) => {
    const context = await authorized(req, res, 'bk_layanan', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      await api.postgres.withSchema(
        api.postgres.schemaForTenantId(context.tenant.id),
        async () => {
          for (const [key, value] of Object.entries({
            bk_ttd_nama: clean(body.nama).slice(0, 120),
            bk_ttd_nip: clean(body.nip).slice(0, 40),
            bk_ttd_jabatan: clean(body.jabatan || 'Koordinator BK').slice(0, 80),
            bk_ttd_guru_nama: clean(body.guru_nama).slice(0, 120)
          })) {
            await api.postgres.query(
              'INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',
              [key, value]
            );
          }
        }
      );
      await audit(context, 'UBAH', 'Memperbarui pengaturan tanda tangan dokumen BK', ipOf(req));
      return json(res, 200, { ok: true, pesan: 'Pengaturan tanda tangan tersimpan.' });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  /* ========== Instrumen, bank soal, hasil asesmen ========== */
  get('/api/asesmen', async (req, res) => {
    const context = await authorized(req, res, 'asesmen', 'view');
    if (!context) return;
    try {
      return json(res, 200, {
        ok: true, rows: await bkData.asesmenList(context.tenant.id),
        kategori: dbm.ASESMEN_KATEGORI || {}
      });
    }
    catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/link', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen', 'view');
    if (!context) return;
    try {
      const row = await bkData.ensureAsesmenToken(context.tenant.id, query.kode);
      const url = `${api.appBaseUrl(req)}/asesmen/${row.token}`;
      return json(res, 200, { ok: true, token: row.token, url, aktif: !!row.token_aktif,
        qr: await qrPair(url) });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/link', async (req, res) => {
    const context = await authorized(req, res, 'asesmen', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await bkData.setAsesmenLink(
        context.tenant.id, context.user, body, ipOf(req)
      );
      const url = `${api.appBaseUrl(req)}/asesmen/${result.row.token}`;
      return json(res, 200, { ok: true, token: result.row.token, url,
        aktif: !!result.row.token_aktif, qr: await qrPair(url) });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/soal', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen_soal', 'view');
    if (!context) return;
    try {
      const kode = query.kode || 'akpd';
      const result = await bkData.asesmenSoal(context.tenant.id, kode);
      return json(res, 200, {
        ok: true, instrumen: result.instrumen, soal: result.rows,
        semua_instrumen: await bkData.asesmenList(context.tenant.id),
        kategori: (dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode]) || [],
        tipe_label: result.instrumen.tipe === 'likert4' ? 'Skala Likert 1–4' : 'Centang (Ya/Tidak)'
      });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/soal/save', async (req, res) => {
    const context = await authorized(req, res, 'asesmen_soal', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.saveAsesmenSoal(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/soal/simpan', async (req, res) => {
    const context = await authorized(req, res, 'asesmen_soal', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.replaceAsesmenQuestionBank(
        context.tenant.id, context.user, body, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/soal/delete-masal', async (req, res) => {
    const context = await authorized(req, res, 'asesmen_soal', 'delete');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.deleteAsesmenSoal(
        context.tenant.id, context.user, body.ids || body.id, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/soal/delete', async (req, res) => {
    const context = await authorized(req, res, 'asesmen_soal', 'delete');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.deleteAsesmenSoal(
        context.tenant.id, context.user, body.id, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/template.xlsx', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen_soal', 'view');
    if (!context) return;
    if (!lib || typeof lib.xlsxBuffer !== 'function' || typeof sendFile !== 'function') {
      return fail(res, 503, 'Ekspor template XLSX belum tersedia.');
    }
    try {
      const kode = clean(query.kode || 'akpd');
      const { instrumen } = await bkData.asesmenSoal(context.tenant.id, kode);
      const categories = (dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode]) || [];
      const sample = kode === 'akpd'
        ? ['Saya ingin lebih percaya diri saat tampil di depan kelas', 'pribadi', 'Kepercayaan diri']
        : kode === 'riasec'
          ? ['Saya suka memperbaiki peralatan yang rusak', 'R', 'Realistic']
          : kode === 'gaya'
            ? ['Saya lebih mudah paham dengan melihat gambar atau bagan', 'visual', 'Visual']
            : ['Saya sering menunda mengerjakan tugas', 'internal', 'Manajemen waktu'];
      const rows = [
        [{ v: `TEMPLATE BANK SOAL — ${instrumen.nama}`, bold: true }],
        [{ v: `Kategori yang sah: ${categories.map(item => item.key).join(' / ')}. Isi data mulai baris ke-4.` }],
        ['NO', 'PERNYATAAN', 'KATEGORI', 'INDIKATOR'].map(v => ({ v, bold: true })),
        [1, ...sample],
        [2, 'Contoh butir kedua — ganti dengan pernyataan Anda',
          categories[0] ? categories[0].key : '', categories[0] ? categories[0].label : '']
      ];
      const buffer = lib.xlsxBuffer(`Bank Soal ${kode}`, rows, [6, 70, 16, 30]);
      await audit(context, 'EXPORT', `Unduh template bank soal asesmen ${kode}`, ipOf(req));
      return sendFile(res, buffer,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        `template-soal-${kode}.xlsx`);
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/import/preview', async (req, res) => {
    const context = await authorized(req, res, 'asesmen_soal', 'write');
    if (!context) return;
    const body = await readBody(req);
    const encoded = String(body.base64 || '').replace(/^data:[^,]*,/, '');
    if (!encoded || encoded.length > 14 * 1024 * 1024) {
      return fail(res, 400, 'Berkas kosong atau melebihi batas ukuran impor.');
    }
    try {
      const kode = clean(body.kode || 'akpd');
      const instrument = await bkData.asesmenSoal(context.tenant.id, kode);
      const buffer = Buffer.from(encoded, 'base64');
      if (!buffer.length) return fail(res, 400, 'Berkas kosong / tidak terbaca.');
      const rows = previewQuestions(kode, buffer, body.filename || 'import.xlsx');
      if (!rows.length) return fail(res, 400, 'Tidak ada baris pernyataan yang terdeteksi (gunakan template).');
      return json(res, 200, { ok: true, instrumen: instrument.instrumen,
        rows, total: rows.length, siap: rows.filter(row => !row.error).length });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/import/commit', async (req, res) => {
    const context = await authorized(req, res, 'asesmen_soal', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      const mode = ['tambah', 'ganti'].includes(clean(body.mode)) ? clean(body.mode) : 'tambah';
      return json(res, 200, await bkData.importAsesmenQuestions(
        context.tenant.id, context.user, clean(body.kode || 'akpd'),
        body.rows, mode, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/hasil', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen', 'view');
    if (!context) return;
    try {
      const kode = query.kode || 'akpd';
      const [result, classes] = await Promise.all([
        bkData.asesmenHasil(context.tenant.id, kode, Number(query.kelas) || 0),
        bkData.asesmenClasses(context.tenant.id)
      ]);
      return json(res, 200, { ok: true,
        ...result, jumlah: result.rows.length, kelas: classes,
        kategori: (dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode]) || [] });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/asesmen/hasil/delete', async (req, res) => {
    const context = await authorized(req, res, 'asesmen', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      return json(res, 200, await bkData.deleteAsesmenHasil(
        context.tenant.id, context.user, body.ids || body.id, ipOf(req)
      ));
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/analisis', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen', 'view');
    if (!context) return;
    try {
      const kode = query.kode || 'akpd';
      const [result, classes] = await Promise.all([
        bkData.asesmenAnalisis(context.tenant.id, kode, Number(query.kelas) || 0),
        bkData.asesmenClasses(context.tenant.id)
      ]);
      return json(res, 200, {
        ...result, kelas: classes,
        kategori: (dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode]) || []
      });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/export', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen', 'view');
    if (!context) return;
    try {
      const data = await bkData.asesmenHasil(
        context.tenant.id, query.kode || 'akpd', Number(query.kelas) || 0
      );
      const kode = query.kode || 'akpd';
      const categories = (dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode]) || [];
      const header = ['NO', 'NISN', 'NAMA SISWA', 'KELAS', 'TANGGAL',
        ...categories.map(item => item.key), 'RINGKASAN'];
      const rows = [
        [{ v: `HASIL ASESMEN — ${data.instrument.nama}`, bold: true }],
        [header.map(value => ({ v: value, bold: true }))],
        ...data.rows.map((row, index) => {
          const percentages = categories.map(category => {
            const value = row.skor && row.skor.dim && row.skor.dim[category.key] || { sum: 0, count: 0 };
            const denominator = kode === 'akpd' ? Number(value.count) * 4 : Number(value.count);
            return denominator ? Math.round(Number(value.sum) / denominator * 1000) / 10 : 0;
          });
          return [index + 1, row.nisn || '', row.nama, row.kelas_nama || '', row.tanggal,
            ...percentages, row.ringkas && (row.ringkas.label || row.ringkas.utama) || '-'];
        })
      ];
      if (lib && typeof lib.xlsxBuffer === 'function' && typeof sendFile === 'function') {
        const buffer = lib.xlsxBuffer('Asesmen BK', rows, [12, 28, 18, 10, 12]);
        await audit(context, 'EKSPOR', `Ekspor hasil asesmen ${query.kode || 'akpd'}`, ipOf(req));
        return sendFile(res, buffer,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          `asesmen-${query.kode || 'akpd'}.xlsx`);
      }
      const csv = rows.map(row => row.map(value =>
        /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value)
      ).join(',')).join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="asesmen.csv"' });
      return res.end(csv);
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/asesmen/cetak', async (req, res, query) => {
    const context = await authorized(req, res, 'asesmen', 'view');
    if (!context) return;
    try {
      const kode = clean(query.kode || 'akpd');
      const [analysis, settings] = await Promise.all([
        bkData.asesmenAnalisis(context.tenant.id, kode, Number(query.kelas) || 0),
        bkData.settings(context.tenant.id)
      ]);
      const rows = analysis.analisis && analysis.analisis.siswa || [];
      const head = kode === 'akpd'
        ? '<th>Pribadi</th><th>Sosial</th><th>Belajar</th><th>Karir</th><th>Prioritas</th>'
        : '<th>Kecenderungan</th><th>Skor</th><th>Rekomendasi</th>';
      const bodyRows = rows.map((row, index) => {
        const values = kode === 'akpd'
          ? (row.bidang || []).map(item => `<td>${escapeHtml(item.ir)}%</td>`).join('')
            + `<td>${escapeHtml(row.utama)}</td>`
          : `<td>${escapeHtml(row.utama)}</td><td>${escapeHtml(row.nilai)}%</td>`
            + `<td>${escapeHtml(row.ringkas && row.ringkas.rekomendasi || '-')}</td>`;
        return `<tr><td>${index + 1}</td><td>${escapeHtml(row.nisn || '-')}</td>
          <td>${escapeHtml(row.nama)}</td><td>${escapeHtml(row.kelas || '-')}</td>
          <td>${escapeHtml(row.tanggal || '')}</td>${values}</tr>`;
      }).join('');
      const body = `<p>Jumlah responden: <b>${analysis.jumlah}</b></p>
        <table><thead><tr><th>No</th><th>NISN</th><th>Nama</th><th>Kelas</th><th>Tanggal</th>${head}</tr></thead>
        <tbody>${bodyRows || `<tr><td colspan="${kode === 'akpd' ? 10 : 8}">Belum ada data.</td></tr>`}</tbody></table>`;
      const html = printRenderer.page({
        settings, title: `Laporan Hasil ${analysis.instrumen.nama}`,
        subtitle: `Analisis Bimbingan Konseling · ${settings.sekolah_nama || ''}`,
        body, landscape: true
      });
      await audit(context, 'CETAK', `Cetak hasil asesmen ${kode}`, ipOf(req));
      return sendDocumentHtml(res, html);
    } catch (error) { return serviceError(res, error); }
  }, PG);

  const bkRowsHtml = (rows, settings, detail = false) => {
    const ttd = `<div class="ttd-grid"><div class="ttd"><div>Mengetahui,<br>Kepala Sekolah</div>
      <div class="nm">${escapeHtml(settings.kepala_nama || '................................')}</div>
      <div>NIP. ${escapeHtml(settings.kepala_nip || '................................')}</div></div>
      <div class="ttd"><div>${escapeHtml(settings.print_tempat || '')}<br>${escapeHtml(settings.bk_ttd_jabatan || 'Koordinator BK')}</div>
      <div class="nm">${escapeHtml(settings.bk_ttd_guru_nama || settings.bk_ttd_nama || '................................')}</div>
      <div>NIP. ${escapeHtml(settings.bk_ttd_nip || '................................')}</div></div></div>`;
    if (detail && rows[0]) {
      const row = rows[0];
      const values = [
        ['Hari / Tanggal', `${row.tanggal || ''} ${row.jam || ''}`],
        ['Jenis Layanan', row.jenis_nama], ['Sasaran Kelas', row.kelas_nama],
        ['Sasaran Siswa', (row.siswa_detail || []).map(student => student.nama).join(', ')],
        ['Topik / Tema', row.topik], ['Tujuan Layanan', row.tujuan],
        ['Uraian Kegiatan', row.uraian], ['Hasil yang Dicapai', row.hasil],
        ['Tindak Lanjut', row.tindak_lanjut], ['Tempat', row.tempat],
        ['Dicatat oleh', `${row.oleh_nama || ''} (${row.oleh_role || ''})`]
      ];
      return `<table>${values.map(([label, value]) => `<tr><th>${escapeHtml(label)}</th>
        <td>${escapeHtml(value || '-').replace(/\n/g, '<br>')}</td></tr>`).join('')}</table>
        ${row.foto_url ? `<p><img src="${escapeHtml(row.foto_url)}" alt="Foto bukti" style="max-width:100%;max-height:320px"></p>` : ''}${ttd}`;
    }
    return `<table><thead><tr><th>No</th><th>Tanggal</th><th>Jenis</th><th>Topik</th><th>Kategori</th><th>Tempat</th><th>Hasil</th></tr></thead>
      <tbody>${rows.map((row, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(row.tanggal)}</td>
        <td>${escapeHtml(row.jenis_nama)}</td><td>${escapeHtml(row.topik)}</td>
        <td>${escapeHtml(row.kategori_label || row.kategori)}</td><td>${escapeHtml(row.tempat)}</td>
        <td>${escapeHtml(row.hasil)}</td></tr>`).join('') || '<tr><td colspan="7">Belum ada catatan layanan BK.</td></tr>'}</tbody></table>${ttd}`;
  };

  async function bkDocument(req, res, query, id, asWord) {
    const context = await authorized(req, res, 'bk_layanan', 'view');
    if (!context) return;
    try {
      const settings = await bkData.settings(context.tenant.id);
      const detail = Number(id) > 0;
      const rows = detail
        ? [await bkData.bkLayananDetail(context.tenant.id, id)].filter(Boolean)
        : (await bkData.bkLayananList(context.tenant.id, query)).rows;
      if (detail && !rows.length) return fail(res, 404, 'Catatan layanan tidak ditemukan.');
      const title = detail ? 'Laporan Layanan Bimbingan Konseling'
        : 'Laporan Program Layanan Bimbingan Konseling';
      const body = bkRowsHtml(rows, settings, detail);
      if (asWord) {
        const html = wordDoc.wordPage({
          settings, title: title.toUpperCase(), landscape: !detail,
          body
        });
        await audit(context, 'EXPORT', `Ekspor Word ${title}`, ipOf(req));
        return sendDocumentHtml(res, html, detail ? `layanan-bk-${id}.doc` : `layanan-bk-${todayText(api)}.doc`);
      }
      const html = printRenderer.page({
        settings, title, subtitle: detail ? 'Format Komprehensif BK'
          : 'Seluruh catatan layanan BK',
        body, landscape: !detail
      });
      await audit(context, 'CETAK', `Cetak ${title}`, ipOf(req));
      return sendDocumentHtml(res, html);
    } catch (error) { return serviceError(res, error); }
  }

  function todayText(source) {
    return typeof source.today === 'function' ? source.today() : new Date().toISOString().slice(0, 10);
  }

  get('/api/bk/layanan/cetak', (req, res, query) =>
    bkDocument(req, res, query, 0, false), PG);
  get('/api/bk/layanan/word', (req, res, query) =>
    bkDocument(req, res, query, 0, true), PG);
  get('/api/bk/layanan/:id/cetak', (req, res, query, params) =>
    bkDocument(req, res, query, params.id, false), PG);
  get('/api/bk/layanan/:id/word', (req, res, query, params) =>
    bkDocument(req, res, query, params.id, true), PG);

  get('/api/public/asesmen/:token/siswa', async (req, res, query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan asesmen tidak ditemukan atau sudah tidak berlaku.');
    try {
      const instrument = await bkData.publicAsesmenResolve(tenant.id, params.token);
      if (!instrument) return fail(res, 404, 'Tautan asesmen tidak ditemukan atau sudah tidak berlaku.');
      return json(res, 200, { ok: true,
        rows: await bkData.publicStudentSearch(tenant.id, query.q, query.limit) });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  get('/api/public/asesmen/:token', async (req, res, _query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan asesmen tidak ditemukan atau sudah tidak berlaku.');
    try {
      const instrument = await bkData.publicAsesmenResolve(tenant.id, params.token);
      if (!instrument) return fail(res, 404, 'Tautan asesmen tidak ditemukan atau sudah tidak berlaku.');
      const soal = await bkData.asesmenSoal(tenant.id, instrument.kode);
      const settings = await bkData.settings(tenant.id);
      return json(res, 200, {
        ok: true,
        instrumen: {
          kode: instrument.kode, nama: instrument.nama, deskripsi: instrument.deskripsi,
          petunjuk: instrument.petunjuk, tipe: instrument.tipe,
          jumlah_soal: soal.rows.filter(row => row.aktif).length
        },
        soal: soal.rows.filter(row => row.aktif).map(row =>
          ({ id: row.id, nomor: row.nomor, teks: row.teks, kategori: row.kategori })),
        sekolah: { nama: settings.sekolah_nama || tenant.nama || '', alamat: settings.sekolah_alamat || '' }
      });
    } catch (error) { return serviceError(res, error); }
  }, PG);

  post('/api/public/asesmen/:token/cek', async (req, res, _query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan asesmen tidak ditemukan atau sudah tidak berlaku.');
    const body = await readBody(req);
    try { return json(res, 200, await bkData.publicAsesmenCek(tenant.id, params.token, body)); }
    catch (error) { return serviceError(res, error); }
  }, PG);

  const publicSubmit = async (req, res, _query, params) => {
    const tenant = publicTenant(req);
    if (!tenant) return fail(res, 404, 'Tautan asesmen tidak ditemukan atau sudah tidak berlaku.');
    const body = await readBody(req);
    try { return json(res, 200, await bkData.publicAsesmenSubmit(tenant.id, params.token, body)); }
    catch (error) { return serviceError(res, error); }
  };
  post('/api/public/asesmen/:token/submit', publicSubmit, PG);
  post('/api/public/asesmen/:token', publicSubmit, PG);

  return Object.freeze({ pgRouteCount: 0 });
}

module.exports = mountPostgresBkRoutes;
module.exports.mountPostgresBkRoutes = mountPostgresBkRoutes;
