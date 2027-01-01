'use strict';

const rekapModule = require('./postgres-rekap-data');

module.exports = function mountPostgresRekapRoutes(api) {
  const { get, post, json, fail, readBody, ipOf } = api;
  const postgres = api.postgres;
  const data = api.rekapData || rekapModule.createPostgresRekapData(postgres, {
    today: api.today, now: api.now, timeZone: api.timeZone, fetch: api.fetch
  });
  const authorize = api.authorized || api.authorizeTenant;
  const routeOption = Object.freeze({ postgresTenant: true });
  if (typeof get !== 'function' || typeof post !== 'function' || typeof json !== 'function'
    || typeof fail !== 'function' || typeof readBody !== 'function' || !postgres
    || typeof authorize !== 'function') {
    throw new TypeError('Wiring rute rekap PostgreSQL tidak lengkap.');
  }
  const registerGet = (path, handler) => get(path, handler, routeOption);
  const registerPost = (path, handler) => post(path, handler, routeOption);
  const esc = value => String(value === undefined || value === null ? '' : value)
    .replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const number = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
  const studentLabels = { H: 'Hadir', S: 'Sakit', I: 'Izin', A: 'Alpha', B: 'Bolos' };
  const teacherLabels = { hadir: 'Hadir', izin: 'Izin', sakit: 'Sakit', alpha: 'Alpha', belum: 'Belum Dicatat' };

  async function authorized(req, res, feature, action = 'view') {
    try {
      const current = await authorize(req, res, [{ feature, action }]);
      if (!current) return null;
      const context = current.user ? current : { ...current, user: current };
      if (!context.user || !context.tenant || Number(context.tenant.id) < 1
        || (context.scope && context.scope !== 'tenant')) {
        fail(res, 401, 'Sesi tenant PostgreSQL tidak valid.');
        return null;
      }
      const expected = postgres.schemaForTenantId(Number(context.tenant.id));
      const supplied = String(context.schema || context.tenant.schema || '');
      if (supplied && supplied !== expected) {
        fail(res, 403, 'Schema tenant tidak cocok dengan sesi aktif.');
        return null;
      }
      context.schema = expected;
      return context;
    } catch (error) {
      return sendError(res, error);
    }
  }
  function sendError(res, error) {
    if (error && error.code) return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    const status = Number(error && error.statusCode);
    return fail(res, status >= 400 && status < 500 ? status : 400,
      error && error.message ? error.message : 'Permintaan rekap tidak valid.');
  }
  async function writeAudit(context, action, detail, req, module = 'rekap_absensi') {
    if (typeof api.auditTenant !== 'function') throw Object.assign(new Error('Audit PostgreSQL tidak tersedia.'), { statusCode: 503 });
    await api.auditTenant(context.tenant.id, context.user, action, module,
      detail, typeof ipOf === 'function' ? ipOf(req) : '');
  }
  function xlsxResponse(res, filename, buffer) {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': buffer.length, 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${filename}"`
    });
    return res.end(buffer);
  }
  function htmlResponse(res, html) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(html);
  }
  function docPage(context, title, subtitle, body) {
    const settings = context.settings || {};
    if (api.printdoc && typeof api.printdoc.page === 'function') {
      return api.printdoc.page({ settings, title, subtitle, body, paper: settings.print_paper || 'A4', landscape: true });
    }
    return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><h1>${esc(title)}</h1><p>${esc(subtitle)}</p>${body}`;
  }
  function table(headers, rows, emptyCols) {
    const head = `<thead><tr>${headers.map(item => `<th>${esc(item)}</th>`).join('')}</tr></thead>`;
    const body = rows.length ? rows.join('') : `<tr><td colspan="${emptyCols || headers.length}">Belum ada data pada periode ini.</td></tr>`;
    return `<table>${head}<tbody>${body}</tbody></table>`;
  }
  async function settingsFor(context) {
    return postgres.withSchema(context.schema, () => data.settings());
  }

  registerGet('/api/rekap/absensi-guru', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_guru');
    if (!context) return;
    try { return json(res, 200, { ok: true, ...(await data.teacherRecap(context.tenant.id, query)) }); }
    catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-guru/export', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_guru');
    if (!context) return;
    try {
      const recap = await data.teacherRecap(context.tenant.id, query);
      if (!api.lib || typeof api.lib.xlsxBuffer !== 'function') return fail(res, 503, 'Ekspor Excel PostgreSQL belum tersedia.');
      const rows = [
        [{ v: 'REKAP ABSENSI MENGAJAR GURU', bold: true }], [{ v: `Periode: ${recap.label}` }],
        [{ v: `Tahun Pelajaran: ${(recap.ta || {}).nama || '-'}` }], [],
        ['NO', 'TANGGAL', 'HARI', 'NAMA GURU', 'MATA PELAJARAN', 'JAM', 'KELAS', 'STATUS', 'JURNAL MATERI', 'CATATAN']
      ];
      recap.rows.forEach((row, index) => rows.push([
        index + 1, row.tanggal, row.hari_label, row.guru_nama, row.mapel_nama,
        [row.label_sesi, row.jam].filter(Boolean).join(' · '), row.kelas_nama, row.status_label, row.materi, row.catatan
      ]));
      const buffer = api.lib.xlsxBuffer('Rekap Absensi Guru', rows, [5, 13, 9, 26, 24, 13, 20, 14, 42, 32]);
      return xlsxResponse(res, `rekap-absensi-guru-${recap.dari}-${recap.sampai}.xlsx`, buffer);
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-guru/cetak', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_guru');
    if (!context) return;
    try {
      const recap = await data.teacherRecap(context.tenant.id, query);
      context.settings = await settingsFor(context);
      const rows = recap.rows.map((row, index) => `<tr><td>${index + 1}</td><td>${esc(row.tanggal)}</td><td>${esc(row.hari_label)}</td>
        <td>${esc(row.guru_nama)}</td><td>${esc(row.mapel_nama)}</td><td>${esc(row.jam)}</td><td>${esc(row.kelas_nama)}</td>
        <td>${esc(row.status_label)}</td><td>${esc(row.materi)}</td><td>${esc(row.catatan)}</td></tr>`);
      const summary = recap.guru.map(row => `<tr><td>${esc(row.guru_nama)}</td><td>${esc(row.mapel.join(', '))}</td>
        <td>${row.H}</td><td>${row.I}</td><td>${row.S}</td><td>${row.A}</td><td>${row.belum}</td>
        <td>${row.total}</td><td>${row.persen}%</td></tr>`);
      const body = `<p>Hadir: ${recap.hitung.H} · Izin: ${recap.hitung.I} · Sakit: ${recap.hitung.S} ·
        Alpha: ${recap.hitung.A} · Belum: ${recap.hitung.belum}</p>
        <h3>Ringkasan per Guru</h3>${table(['Nama Guru','Mata Pelajaran','Hadir','Izin','Sakit','Alpha','Belum Dicatat','Total Mapel/Hari','% Hadir'], summary, 9)}
        <h3>Rincian Absensi &amp; Jurnal Mengajar</h3>
        ${table(['No','Tanggal','Hari','Guru','Mapel','Jam','Kelas','Status','Jurnal Materi','Catatan'], rows, 10)}`;
      return htmlResponse(res, docPage(context, 'Rekap Absensi Mengajar Guru', `Periode ${recap.label}`, body));
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-siswa', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try {
      const mode = query.mode === 'siswa' ? 'siswa' : 'kelas';
      return json(res, 200, { ok: true, mode, auto_poin: await data.attendancePointConfig(context.tenant.id),
        ...(await data.studentRecap(context.tenant.id, query)) });
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/ranking', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try { return json(res, 200, { ok: true, ...(await data.ranking(context.tenant.id, query)) }); }
    catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-siswa/export', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try {
      const recap = await data.studentRecap(context.tenant.id, query);
      if (!api.lib || typeof api.lib.xlsxBuffer !== 'function') return fail(res, 503, 'Ekspor Excel PostgreSQL belum tersedia.');
      const rows = [
        [{ v: 'REKAP ABSENSI SISWA', bold: true }], [{ v: `Periode: ${recap.label}` }],
        [{ v: `Tahun Pelajaran: ${(recap.ta || {}).nama || '-'}` }], [],
        ['NO', 'NISN', 'NIS', 'NAMA SISWA', 'KELAS', 'HADIR', 'SAKIT', 'IZIN', 'ALPHA', 'BOLOS', 'TOTAL PERTEMUAN', '% HADIR', 'TIDAK HADIR']
      ];
      recap.siswa.forEach((row, index) => rows.push([index + 1, row.nisn, row.nis, row.nama, row.kelas_nama,
        row.H, row.S, row.I, row.A, row.B, row.total, row.persen_hadir, row.tidak_hadir]));
      rows.push([], [{ v: 'RINCIAN ABSENSI', bold: true }],
        ['NO', 'TANGGAL', 'NAMA SISWA', 'KELAS', 'MATA PELAJARAN', 'STATUS', 'KETERANGAN', 'PENCATAT']);
      recap.rows.forEach((row, index) => rows.push([index + 1, row.tanggal, row.siswa_nama, row.kelas_nama,
        row.mapel_nama, studentLabels[row.status] || row.status, row.keterangan, row.oleh_nama || row.pencatat]));
      return xlsxResponse(res, `rekap-absensi-siswa-${recap.dari}-${recap.sampai}.xlsx`,
        api.lib.xlsxBuffer('Rekap Absensi Siswa', rows, [5, 14, 12, 26, 16, 8, 8, 8, 8, 8, 16, 10, 12, 14, 20, 22, 12, 26, 20]));
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-siswa/cetak', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try {
      const recap = await data.studentRecap(context.tenant.id, query);
      context.settings = await settingsFor(context);
      const summary = recap.siswa.map((row, index) => `<tr><td>${index + 1}</td><td>${esc(row.nisn || '-')}</td>
        <td>${esc(row.nama)}</td><td>${esc(row.kelas_nama || '-')}</td><td>${row.H}</td><td>${row.S}</td><td>${row.I}</td>
        <td>${row.A}</td><td>${row.B}</td><td>${row.total}</td><td>${row.persen_hadir}%</td></tr>`);
      const detail = recap.rows.map((row, index) => `<tr><td>${index + 1}</td><td>${esc(row.tanggal)}</td>
        <td>${esc(row.siswa_nama)}</td><td>${esc(row.kelas_nama)}</td><td>${esc(row.mapel_nama)}</td>
        <td>${esc(studentLabels[row.status] || row.status)}</td><td>${esc(row.keterangan)}</td>
        <td>${esc(row.oleh_nama || row.pencatat)}</td></tr>`);
      const body = `<p>Hadir: ${recap.total.H} · Sakit: ${recap.total.S} · Izin: ${recap.total.I} ·
        Alpha: ${recap.total.A} · Bolos: ${recap.total.B}</p>
        ${table(['No','NISN','Nama Siswa','Kelas','H','S','I','A','B','Total','% Hadir'], summary, 11)}
        <h3>Rincian Absensi</h3>${table(['No','Tanggal','Nama Siswa','Kelas','Mapel','Status','Keterangan','Pencatat'], detail, 8)}`;
      return htmlResponse(res, docPage(context, 'Rekap Absensi Siswa', `Periode ${recap.label}`, body));
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-siswa/hapus-info', async (req, res) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try {
      const counts = await postgres.withSchema(context.schema, async () => ({
        total: Number((await postgres.query('SELECT COUNT(*) AS count FROM absensi_siswa')).rows[0].count),
        sesi: Number((await postgres.query('SELECT COUNT(*) AS count FROM absensi_sesi')).rows[0].count)
      }));
      return json(res, 200, { ok: true, boleh: true, kelas: await data.classList(context.tenant.id), ...counts });
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap/absensi-guru/hapus-info', async (req, res) => {
    const context = await authorized(req, res, 'rekap_absensi_guru');
    if (!context) return;
    try {
      return await postgres.withSchema(context.schema, async () => json(res, 200, {
        ok: true,
        total: Number((await postgres.query('SELECT COUNT(*) AS count FROM absensi_guru')).rows[0].count),
        izin: Number((await postgres.query('SELECT COUNT(*) AS count FROM absensi_guru_izin')).rows[0].count)
      }));
    } catch (error) { return sendError(res, error); }
  });
  async function deleteAttendance(req, res, body, kind, filtered = false) {
    const feature = kind === 'siswa' ? 'rekap_absensi_siswa' : 'rekap_absensi_guru';
    const context = await authorized(req, res, feature, 'write');
    if (!context) return;
    if (!filtered) {
      const selectedStudentIds = Array.isArray(body.siswa_ids) ? body.siswa_ids : [];
      const selectedTeacherItems = (Array.isArray(body.items) ? body.items : []).filter(item =>
        number(item && item.jadwal_id) > 0 && isDate(item && item.tanggal));
      const selectedRowIds = kind === 'siswa'
        ? (Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(',').filter(Boolean))
        : (Array.isArray(body.ids) ? body.ids : []);
      if (kind === 'siswa' && !selectedStudentIds.length && !selectedRowIds.length) {
        return fail(res, 400, 'Pilih minimal satu baris riwayat absensi.');
      }
      if (kind === 'guru' && !selectedTeacherItems.length && !selectedRowIds.length) {
        return fail(res, 400, 'Pilih minimal satu baris absensi guru.');
      }
      if (selectedStudentIds.length + selectedTeacherItems.length + selectedRowIds.length > 2000) {
        return fail(res, 400, 'Maksimal 2.000 pilihan per sekali hapus.');
      }
    }
    const pin = String(body.pin || '').trim();
    if (!pin) return fail(res, 400, 'Kata sandi / PIN konfirmasi wajib diisi.');
    if (typeof api.verifyPassword !== 'function' || !context.user.pass_hash) {
      return fail(res, 503, 'Verifikasi kata sandi PostgreSQL belum tersedia.');
    }
    if (!api.verifyPassword(pin, context.user.pass_hash)) return fail(res, 400, 'Kata sandi konfirmasi salah.');
    if (typeof api.auditTenant !== 'function') return fail(res, 503, 'Audit PostgreSQL tidak tersedia; penghapusan dibatalkan.');
    try {
      const selectedIds = Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(',').filter(Boolean);
      const result = kind === 'siswa'
        ? await data.deleteStudentAttendance(context.tenant.id, context.user, {
          ids: filtered ? [] : selectedIds,
          siswaIds: filtered ? [] : (Array.isArray(body.siswa_ids) ? body.siswa_ids : []),
          filters: body
        })
        : await data.deleteTeacherAttendance(context.tenant.id, context.user, {
          ids: filtered ? [] : (Array.isArray(body.ids) ? body.ids : []),
          items: filtered ? [] : (Array.isArray(body.items) ? body.items : []),
          filters: filtered ? body : null
        });
      await writeAudit(context, 'HAPUS',
        `Hapus ${result.deleted} baris riwayat absensi ${kind} (${result.snapshot ? 'snapshot tersimpan' : 'snapshot gagal'})`,
        req, kind === 'siswa' ? 'rekap_absensi_siswa' : 'rekap_absensi_guru');
      return json(res, 200, { ok: true, dihapus: result.deleted, snapshot: result.snapshot ? 1 : 0,
        ...(kind === 'guru' ? { absensi_dihapus: result.attendanceDeleted, alfa_dikeluarkan: result.ignored } : {}),
        pesan: `${result.deleted} baris riwayat absensi ${kind} dihapus.` });
    } catch (error) { return sendError(res, error); }
  }
  registerPost('/api/rekap/absensi-siswa/hapus', async (req, res) =>
    deleteAttendance(req, res, await readBody(req), 'siswa', false));
  registerPost('/api/rekap/absensi-siswa/hapus-filter', async (req, res) =>
    deleteAttendance(req, res, await readBody(req), 'siswa', true));
  registerPost('/api/rekap/absensi-guru/hapus', async (req, res) =>
    deleteAttendance(req, res, await readBody(req), 'guru', false));
  registerPost('/api/rekap/absensi-guru/hapus-filter', async (req, res) =>
    deleteAttendance(req, res, await readBody(req), 'guru', true));

  function monthlyTtd(recap, role, user, bkUser) {
    const school = recap.sekolah || {};
    const right = role === 'bk'
      ? { label: 'Guru Bimbingan Konseling', nama: user.nama || '', nip: user.nip || '' }
      : { label: `Wali Kelas ${recap.kelas.nama}`, nama: recap.kelas.wali_nama, nip: recap.kelas.wali_nip };
    const stamp = `${clean(school.print_tempat) ? `${esc(school.print_tempat)}, ` : ''}${esc(data.dateLabel(data.today()))}`;
    return `<div class="tanggal">${stamp}</div><div class="ttd-grid three">
      <div class="ttd"><div>Mengetahui,</div><div>Kepala ${esc(school.sekolah_nama || 'Sekolah')}</div>
        <div class="ruang"></div><div class="nama">${esc(school.kepala_nama || '.................................')}</div>
        <div class="nip">NIP. ${esc(school.kepala_nip || '-')}</div></div>
      <div class="ttd"><div>&nbsp;</div><div>${esc(right.label)}</div><div class="ruang"></div>
        <div class="nama">${esc(right.nama || '.................................')}</div><div class="nip">NIP. ${esc(right.nip || '-')}</div></div>
      <div class="ttd"><div>&nbsp;</div><div>Guru Bimbingan Konseling</div><div class="ruang"></div>
        <div class="nama">${esc((bkUser && bkUser.nama) || '.................................')}</div>
        <div class="nip">NIP. ${esc((bkUser && bkUser.nip) || '-')}</div></div>
    </div>`;
  }
  const monthlyCss = `.tanggal{text-align:right;font-size:10pt;margin-top:14px}
    .ttd-grid{display:flex;justify-content:space-between;gap:16px;margin-top:6px;page-break-inside:avoid}
    .ttd{flex:1;text-align:center;font-size:9.6pt}.ttd .ruang{height:52px}
    .ttd .nama{font-weight:700;text-decoration:underline}.ttd .nip{font-size:9pt}
    .sec{margin:18px 0 6px}.meta{display:flex;flex-wrap:wrap;gap:8px 18px}`;
  function monthlyBody(recap, word = false) {
    const students = recap.siswa.map((student, index) => `<tr><td class="c">${index + 1}</td>
      <td class="c">${esc(student.nisn || '-')}</td><td>${esc(student.nama)}</td>
      <td class="c">${student.H}</td><td class="c">${student.S}</td><td class="c">${student.I}</td>
      <td class="c">${student.A}</td><td class="c">${student.B}</td><td class="c">${student.total}</td>
      <td class="c">${student.persen_hadir}%</td><td class="c">${student.pel}</td><td class="c">${student.pres}</td>
      <td class="c">${student.poin_bersih}</td></tr>`).join('')
      || '<tr><td colspan="13" class="c muted">Belum ada siswa aktif pada kelas ini.</td></tr>';
    const assessments = recap.asesmen.map(item => `<tr><td>${esc(item.nama)}</td>
      <td class="c">${item.jumlah_terisi}/${item.total_siswa}</td><td>${esc(item.utama ? item.utama.label : '-')}</td>
      <td>${item.distribusi.slice(0, 4).map(score => `${esc(score.label)}: <b>${score.pct}%</b>`).join(' · ') || '-'}</td></tr>`).join('');
    const incidents = recap.kejadian.map((row, index) => `<tr><td class="c">${index + 1}</td>
      <td class="c">${esc(row.tanggal)}</td><td>${esc(row.kategori || '-')}</td>
      <td class="c">${row.jenis === 'prestasi' ? 'Prestasi' : 'Pelanggaran'}</td>
      <td class="c">${number(row.poin)}</td><td>${esc(row.keterangan || '-')}</td>
      ${word ? `<td>${esc((recap.siswa.find(student => number(student.siswa_id) === number(row.siswa_id)) || {}).nama || '')}</td>` : ''}</tr>`).join('')
      || `<tr><td colspan="${word ? 7 : 6}" class="c muted">Tidak ada catatan kejadian pada bulan ini.</td></tr>`;
    return `<div class="meta"><span>Kelas: <b>${esc(recap.kelas.nama)}</b></span>
      <span>Wali Kelas: <b>${esc(recap.kelas.wali_nama || '-')}</b></span>
      <span>Periode: <b>${esc(recap.label)}</b> (${esc(recap.dari)} – ${esc(recap.sampai)})</span>
      <span>Tahun Pelajaran: <b>${esc((recap.ta || {}).nama || '-')}</b></span><span>Siswa: <b>${recap.siswa.length}</b></span></div>
      <h3 class="sec">A. Rekapitulasi Kehadiran &amp; Poin Kedisiplinan</h3>
      <table><thead><tr><th>No</th><th>NISN</th><th>Nama Siswa</th><th>H</th><th>S</th><th>I</th><th>A</th><th>B</th>
      <th>Total</th><th>% Hadir</th><th>Poin Pelanggaran</th><th>Poin Prestasi</th><th>Poin Bersih</th></tr></thead>
      <tbody>${students}</tbody><tfoot><tr><td colspan="3">JUMLAH</td><td>${recap.total.H}</td><td>${recap.total.S}</td>
      <td>${recap.total.I}</td><td>${recap.total.A}</td><td>${recap.total.B}</td><td>${recap.total.total}</td>
      <td>${recap.total_persen}%</td><td>${recap.total.pel}</td><td>${recap.total.pres}</td>
      <td>${recap.total.pel - recap.total.pres}</td></tr></tfoot></table>
      <h3 class="sec">B. Ringkasan Hasil Asesmen BK</h3><table><thead><tr><th>Instrumen</th><th>Terisi</th>
      <th>Kecenderungan Utama</th><th>Sebaran</th></tr></thead><tbody>${assessments ||
        '<tr><td colspan="4" class="c muted">Belum ada instrumen asesmen.</td></tr>'}</tbody></table>
      <h3 class="sec">C. Catatan Pelanggaran &amp; Prestasi (Input Kejadian)</h3>
      <table><thead><tr><th>No</th><th>Tanggal</th><th>Kategori</th><th>Jenis</th><th>Poin</th><th>Keterangan</th>
      ${word ? '<th>Nama Siswa</th>' : ''}</tr></thead><tbody>${incidents}</tbody></table>
      ${!word && recap.jumlah_kejadian > 40 ? `<p class="note">Ditampilkan 40 catatan terbaru dari ${recap.jumlah_kejadian} catatan — daftar lengkap tersedia pada ekspor Excel.</p>` : ''}`;
  }
  async function getMonthly(req, res, query) {
    const context = await authorized(req, res, 'rekap_bulanan');
    if (!context) return null;
    try {
      const recap = await data.monthlyRecap(context.tenant.id, context.user, query,
        api.dbm && api.dbm.ASESMEN_KATEGORI);
      if (recap.error) {
        fail(res, 400, recap.error, { kelas_list: recap.kelas_list });
        return null;
      }
      return { context, recap };
    } catch (error) { sendError(res, error); return null; }
  }
  registerGet('/api/rekap-bulanan', async (req, res, query) => {
    const result = await getMonthly(req, res, query);
    if (!result) return;
    return json(res, 200, { ok: true, ...result.recap, kejadian: result.recap.kejadian.slice(0, 60) });
  });
  registerGet('/api/rekap-bulanan/cetak', async (req, res, query) => {
    const result = await getMonthly(req, res, query);
    if (!result) return;
    const { context, recap } = result;
    const roles = api.dbm && typeof api.dbm.userRoleList === 'function'
      ? api.dbm.userRoleList(context.user) : [context.user.role, ...(Array.isArray(context.user.roles) ? context.user.roles : [])];
    const signingAsBk = roles.includes('guru_bk') && !roles.includes('wali_kelas');
    const bk = signingAsBk ? { nama: context.user.nama, nip: context.user.nip || '' } : null;
    const body = `${monthlyBody(recap)}${monthlyTtd(recap, signingAsBk ? 'bk' : 'wali', context.user, bk)}`;
    const html = api.printdoc && typeof api.printdoc.page === 'function'
      ? api.printdoc.page({ settings: recap.sekolah, title: 'Rekapitulasi Bulanan Portofolio Kelas',
        subtitle: `${recap.kelas.nama} — ${recap.label}`, paper: recap.sekolah.print_paper || 'A4',
        landscape: true, css: monthlyCss, body })
      : docPage({ settings: recap.sekolah }, 'Rekapitulasi Bulanan Portofolio Kelas', `${recap.kelas.nama} — ${recap.label}`, body);
    try { await writeAudit(context, 'CETAK', `Cetak rekap bulanan ${recap.kelas.nama} — ${recap.label}`, req, 'rekap_bulanan'); }
    catch (error) { return sendError(res, error); }
    return htmlResponse(res, html);
  });
  registerGet('/api/rekap-bulanan/export', async (req, res, query) => {
    const result = await getMonthly(req, res, query);
    if (!result) return;
    const { context, recap } = result;
    if (!api.lib || typeof api.lib.xlsxBuffer !== 'function') return fail(res, 503, 'Ekspor Excel PostgreSQL belum tersedia.');
    const school = recap.sekolah || {};
    const rows = [
      [{ v: (school.sekolah_nama || '').toUpperCase(), bold: true }], [{ v: school.sekolah_alamat || '' }],
      [{ v: 'REKAPITULASI BULANAN PORTOFOLIO KELAS', bold: true }],
      [{ v: `Kelas: ${recap.kelas.nama} · Wali Kelas: ${recap.kelas.wali_nama || '-'} · Periode: ${recap.label}` }],
      [], [{ v: 'A. KEHADIRAN & POIN', bold: true }],
      ['NO','NISN','NAMA SISWA','HADIR','SAKIT','IZIN','ALPHA','BOLOS','TOTAL','% HADIR','POIN PELANGGARAN','POIN PRESTASI','POIN BERSIH'],
      ...recap.siswa.map((student, index) => [index + 1, student.nisn, student.nama, student.H, student.S, student.I,
        student.A, student.B, student.total, `${student.persen_hadir}%`, student.pel, student.pres, student.poin_bersih]),
      ['', '', 'JUMLAH', recap.total.H, recap.total.S, recap.total.I, recap.total.A, recap.total.B, recap.total.total,
        `${recap.total_persen}%`, recap.total.pel, recap.total.pres, recap.total.pel - recap.total.pres],
      [], [{ v: 'B. RINGKASAN ASESMEN BK', bold: true }],
      ['INSTRUMEN','TERISI','KECENDERUNGAN UTAMA','SEBARAN'],
      ...recap.asesmen.map(item => [item.nama, `${item.jumlah_terisi}/${item.total_siswa}`, item.utama ? item.utama.label : '-',
        item.distribusi.slice(0, 4).map(score => `${score.label} ${score.pct}%`).join(' · ')]),
      [], [{ v: 'C. CATATAN PELANGGARAN & PRESTASI', bold: true }],
      ['NO','TANGGAL','KATEGORI','JENIS','POIN','KETERANGAN','NAMA SISWA'],
      ...recap.kejadian.map((row, index) => [index + 1, row.tanggal, row.kategori || '',
        row.jenis === 'prestasi' ? 'Prestasi' : 'Pelanggaran', row.poin, row.keterangan || '',
        (recap.siswa.find(student => number(student.siswa_id) === number(row.siswa_id)) || {}).nama || '']),
      [], [{ v: `Tanda tangan: Kepala Sekolah (${school.kepala_nama || '-'}) · Wali Kelas (${recap.kelas.wali_nama || '-'})` }]
    ];
    try { await writeAudit(context, 'EXPORT', `Ekspor Excel rekap bulanan ${recap.kelas.nama} — ${recap.label}`, req, 'rekap_bulanan'); }
    catch (error) { return sendError(res, error); }
    const filename = `rekap-bulanan-${String(recap.kelas.nama).replace(/[^\w]+/g, '-')}-${recap.bulan}.xlsx`;
    return xlsxResponse(res, filename, api.lib.xlsxBuffer(`Rekap ${recap.kelas.nama}`.slice(0, 30), rows,
      [5,14,26,7,7,7,7,7,8,9,16,14,12,22,26,18,10,30,24]));
  });
  registerGet('/api/rekap-bulanan/word', async (req, res, query) => {
    const result = await getMonthly(req, res, query);
    if (!result) return;
    const { context, recap } = result;
    const school = recap.sekolah || {};
    const roles = api.dbm && typeof api.dbm.userRoleList === 'function'
      ? api.dbm.userRoleList(context.user) : [context.user.role, ...(Array.isArray(context.user.roles) ? context.user.roles : [])];
    const signingAsBk = roles.includes('guru_bk') && !roles.includes('wali_kelas');
    const wordBody = `${monthlyBody(recap, true)}<p style="text-align:right;margin-top:18px">
      ${esc(clean(school.print_tempat) ? `${clean(school.print_tempat)}, ` : '')}${esc(data.dateLabel(data.today()))}</p>
      <table class="ttd"><tr><td>Mengetahui,<br>Kepala ${esc(school.sekolah_nama || 'Sekolah')}<br><br><br><br>
      <b><u>${esc(school.kepala_nama || '........................')}</u></b><br>NIP. ${esc(school.kepala_nip || '-')}</td>
      <td>${signingAsBk ? 'Guru Bimbingan Konseling' : `Wali Kelas ${esc(recap.kelas.nama)}`}<br><br><br><br><br>
      <b><u>${esc(signingAsBk ? context.user.nama : recap.kelas.wali_nama || '........................')}</u></b><br>
      NIP. ${esc(signingAsBk ? context.user.nip || '-' : recap.kelas.wali_nip || '-')}</td></tr></table>`;
    const wordHtml = api.doc && typeof api.doc.wordPage === 'function'
      ? api.doc.wordPage({ settings: school, title: 'REKAPITULASI BULANAN PORTOFOLIO KELAS',
        subtitle: `Kelas ${recap.kelas.nama} — ${recap.label} · Wali Kelas: ${recap.kelas.wali_nama || '-'}`,
        landscape: true, body: wordBody })
      : `<!doctype html><meta charset="utf-8">${wordBody}`;
    try { await writeAudit(context, 'EXPORT', `Ekspor Word rekap bulanan ${recap.kelas.nama} — ${recap.label}`, req, 'rekap_bulanan'); }
    catch (error) { return sendError(res, error); }
    res.writeHead(200, {
      'Content-Type': 'application/msword; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="rekap-bulanan-${String(recap.kelas.nama).replace(/[^\w]+/g, '-')}-${recap.bulan}.doc"`
    });
    return res.end(wordHtml);
  });

  registerGet('/api/rekap-absensi/pengaturan', async (req, res) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try { return json(res, 200, { ok: true, ...(await data.waliWaSettings(context.tenant.id)) }); }
    catch (error) { return sendError(res, error); }
  });
  registerPost('/api/rekap-absensi/pengaturan', async (req, res) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa', 'write');
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await data.saveWaliWaSettings(context.tenant.id, body);
      await writeAudit(context, 'UBAH', `Pengaturan rekap WA wali kelas: ${body.aktif ? 'aktif' : 'nonaktif'} ${clean(body.jam)}`,
        req, 'rekap_absensi_siswa');
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });
  registerGet('/api/rekap-absensi/wa/preview', async (req, res, query) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa');
    if (!context) return;
    try {
      const preview = await data.waliWaPreview(context.tenant.id, query.tanggal || data.today(), number(query.kelas));
      return json(res, 200, { ok: true, ...preview });
    } catch (error) { return sendError(res, error); }
  });
  registerPost('/api/rekap-absensi/wa/kirim', async (req, res) => {
    const context = await authorized(req, res, 'rekap_absensi_siswa', 'write');
    if (!context) return;
    try {
      const body = await readBody(req);
      const targetDate = isDate(body.tanggal) ? body.tanggal : data.today();
      const classId = number(body.kelas);
      const config = await data.waliWaConfig(context.tenant.id);
      const senderAvailable = config.gateway.aktif && config.gateway.supported
        && (config.gateway.source !== 'fonnte' || !!config.gateway.token.trim());
      const result = await data.sendWaliWa(context.tenant.id, context.user, targetDate, classId,
        typeof ipOf === 'function' ? ipOf(req) : '', api.fetch);
      await writeAudit(context, 'WA',
        `Kirim rekap absensi ${data.dateLabel(targetDate)} ke ${result.total} wali kelas (${result.terkirim} terkirim)`,
        req, 'rekap_absensi_siswa');
      if (!senderAvailable) {
        return json(res, 200, { ok: true, tanggal: targetDate, gateway: false,
          hasil: result.rows.map(row => ({ ...row, status: row.status === 'tanpa-nomor' || row.status === 'tanpa-data' ? row.status : 'manual' })),
          pesan: 'Gateway WhatsApp belum aktif atau provider PostgreSQL belum didukung — pesan disiapkan sebagai tautan wa.me untuk dikirim manual.',
          tautan: result.rows.filter(row => row.phone).map(row => ({
            kelas: row.kelas, phone: row.phone,
            url: `https://wa.me/${String(row.phone).replace(/[^\d]/g, '')}?text=${encodeURIComponent(row.pesan)}`
          })) });
      }
      return json(res, 200, { ok: true, ...result, gateway: true,
        pesan: `Rekap terkirim ke ${result.terkirim} dari ${result.total} wali kelas.` });
    } catch (error) { return sendError(res, error); }
  });
};
