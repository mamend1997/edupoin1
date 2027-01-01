'use strict';

const attendanceModule = require('./postgres-attendance-data');
const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

module.exports = function mountPostgresAttendanceRoutes(api) {
  const { get, post, json, fail, readBody, ipOf } = api;
  const postgres = api.postgres;
  const attendance = api.attendanceData
    || attendanceModule.createPostgresAttendanceData(postgres, {
      now: api.now,
      today: api.today,
      timeZone: api.timeZone,
      audit: api.auditTenant
    });
  const authorize = api.authorized || api.authorizeTenant;
  const audit = api.auditTenant;
  if (typeof get !== 'function' || typeof post !== 'function' || typeof json !== 'function'
    || typeof fail !== 'function' || typeof readBody !== 'function' || !postgres
    || typeof authorize !== 'function' || typeof audit !== 'function') {
    throw new TypeError('Wiring rute absensi PostgreSQL tidak lengkap (postgres, authorizeTenant, auditTenant).');
  }
  const routeOption = Object.freeze({ postgresTenant: true });
  const registerGet = (path, handler) => get(path, handler, routeOption);
  const registerPost = (path, handler) => post(path, handler, routeOption);
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const id = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const dateLabel = value => new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric'
  }).format(new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`));
  const addDays = (date, offset) => {
    const value = new Date(`${String(date).slice(0, 10)}T12:00:00Z`);
    value.setUTCDate(value.getUTCDate() + Number(offset || 0));
    return value.toISOString().slice(0, 10);
  };
  const allowedStatus = new Set(['hadir', 'sakit', 'izin', 'alpha']);
  const rolesOf = user => attendance.parseRoles(user);
  const isAdmin = user => rolesOf(user).includes('admin');
  const isoDate = value => /^\d{4}-\d{2}-\d{2}$/.test(clean(value));
  const getToday = () => typeof api.today === 'function' ? api.today() : attendance.today();
  let qrLibrary = null;
  const qr = () => {
    if (!qrLibrary) qrLibrary = require('qrcode');
    return qrLibrary;
  };
  async function qrForSession(req, token) {
    const path = `/presensi/${token}`;
    if (typeof api.qrForUrl === 'function') return api.qrForUrl(req, path);
    const base = typeof api.appBaseUrl === 'function' ? api.appBaseUrl(req) : '';
    const url = `${base}${path}`;
    return {
      url,
      svg: await qr().toString(url, { type: 'svg', margin: 1, width: 260, errorCorrectionLevel: 'M' }),
      png: await qr().toDataURL(url, { margin: 1, width: 520, errorCorrectionLevel: 'M' })
    };
  }

  async function authorized(req, res, feature, action) {
    try {
      const requirements = Array.isArray(feature) ? feature : [{ feature, action }];
      const result = await authorize(req, res, requirements);
      if (!result) return null;
      const current = result.user ? result : { ...result, user: result };
      if (!current.user || !current.tenant) {
        fail(res, 401, 'Sesi tenant PostgreSQL tidak valid.');
        return null;
      }
      current.schema = resolveTenantSchema(current);
      return current;
    } catch (error) {
      return sendError(res, error);
    }
  }
  function resolveTenantSchema(context) {
    const tenantId = id(context.tenant && context.tenant.id);
    if (!tenantId || typeof postgres.schemaForTenantId !== 'function') {
      throw new Error('Tenant PostgreSQL tidak memiliki schema yang valid.');
    }
    const expected = postgres.schemaForTenantId(tenantId);
    const supplied = clean(context.schema || context.tenant.schema);
    if (supplied && supplied !== expected) throw new Error('Schema tenant tidak cocok dengan identitas tenant.');
    return expected;
  }
  async function inTenant(context, fn) {
    return postgres.withSchema(context.schema, fn);
  }
  async function publicTenant(req) {
    const supplied = req && req.__postgresPublicTenant;
    const tenant = supplied && supplied.tenant ? supplied.tenant : supplied;
    const tenantId = id(tenant && (tenant.id || tenant.tenant_id || tenant.tenantId));
    if (!tenantId || typeof postgres.schemaForTenantId !== 'function') return null;
    const schema = postgres.schemaForTenantId(tenantId);
    const advertised = clean(tenant.schema || (supplied && supplied.schema));
    if (advertised && advertised !== schema) return null;
    return { tenant, tenantId, schema };
  }
  async function sendError(res, error) {
    if (error && error.code) return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    const status = Number(error && error.statusCode);
    const detail = {};
    for (const key of ['window', 'terkunci', 'butuh_absensi_siswa', 'alur', 'duplikat_harian', 'sudah_mengisi']) {
      if (error && error[key] !== undefined) detail[key] = error[key];
    }
    return fail(res, status >= 400 && status < 500 ? status : 400,
      error && error.message ? error.message : 'Permintaan absensi tidak valid.',
      Object.keys(detail).length ? detail : undefined);
  }
  async function inPublicToken(req, token) {
    const resolved = await publicTenant(req);
    if (!resolved || !token || clean(token) !== token) return null;
    return postgres.withSchema(resolved.schema, async () => {
      const result = await postgres.query('SELECT * FROM absensi_sesi WHERE token=$1 LIMIT 1', [token]);
      const session = result.rows[0] || null;
      if (!session || session.token !== token) return null;
      return { ...resolved, session };
    });
  }
  async function writeAudit(context, action, module, description, req) {
    await audit(context.tenant.id, context.user, action, module, description, ipOf ? ipOf(req) : '');
  }
  const canSeeAllTeacherAttendance = user =>
    rolesOf(user).includes('admin') || rolesOf(user).includes('kepala_sekolah');
  const teacherStatusList = [
    { key: 'hadir', label: 'Hadir' }, { key: 'izin', label: 'Izin' },
    { key: 'sakit', label: 'Sakit' }, { key: 'alpha', label: 'Alpha / Belum Absen' }
  ];

  async function teacherAttendanceRecap(date, taId) {
    const cfg = await attendance.config();
    const schedules = await attendance.schedulesForDate(date, taId);
    if (!schedules.length) {
      return {
        tanggal: date, hari: attendance.dayOf(date), tanggal_label: dateLabel(date),
        jadwal: 0, guru: 0, rows: [], hitung: { hadir: 0, izin: 0, sakit: 0, alpha: 0, belum: 0, sebagian: 0 },
        belum_absen: [], sesi: cfg.sessionsByDay[String(attendance.dayOf(date))] || cfg.sessions
      };
    }
    const slotIds = schedules.map(row => id(row.id));
    const [attendanceResult, inactiveResult, ignoredResult, pendingResult, calendarResult] = await Promise.all([
      postgres.query(
        'SELECT * FROM absensi_guru WHERE tanggal=$1 AND ta_id=$2 AND jadwal_id=ANY($3::bigint[])',
        [date, taId, slotIds]
      ),
      postgres.query('SELECT jadwal_id FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, slotIds]),
      postgres.query('SELECT jadwal_id FROM absensi_guru_abaikan WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, slotIds]),
      postgres.query("SELECT jadwal_id FROM jadwal_tukar WHERE tanggal=$1 AND status='pending' AND jadwal_id=ANY($2::bigint[])", [date, slotIds]),
      postgres.query('SELECT id FROM kalender_akademik WHERE tanggal=$1 AND nonaktif=1 LIMIT 1', [date])
    ]);
    const attendanceBySlot = new Map(attendanceResult.rows.map(row => [id(row.jadwal_id), row]));
    const inactive = new Set(inactiveResult.rows.map(row => id(row.jadwal_id)));
    const ignored = new Set(ignoredResult.rows.map(row => id(row.jadwal_id)));
    const pending = new Set(pendingResult.rows.map(row => id(row.jadwal_id)));
    const calendarInactive = calendarResult.rowCount > 0;
    const groups = new Map();
    const changes = new Map();
    for (const row of schedules) {
      const change = await attendance.effectiveTeacher(row, date);
      if (change) changes.set(id(row.id), change);
      const teacherId = change ? id(change.ke_guru) : id(row.guru_id);
      const mapelId = change && id(change.mapel_id) ? id(change.mapel_id) : id(row.mapel_id);
      const classes = attendance.kelasIdsOf(row).sort((a, b) => a - b);
      const key = `${teacherId}|${mapelId}|${classes.join(',')}`;
      if (!groups.has(key)) groups.set(key, { teacherId, mapelId, classes, rows: [] });
      groups.get(key).rows.push(row);
    }
    const teacherIds = [...new Set([...groups.values()].map(group => group.teacherId).filter(Boolean))];
    const mapelIds = [...new Set([...groups.values()].map(group => group.mapelId).filter(Boolean))];
    const [teachers, mapels] = await Promise.all([
      teacherIds.length ? postgres.query('SELECT id,nama,nip FROM users WHERE id=ANY($1::bigint[])', [teacherIds]) : { rows: [] },
      mapelIds.length ? postgres.query('SELECT id,nama FROM mapel WHERE id=ANY($1::bigint[])', [mapelIds]) : { rows: [] }
    ]);
    const teacherById = new Map(teachers.rows.map(row => [id(row.id), row]));
    const mapelById = new Map(mapels.rows.map(row => [id(row.id), row]));
    const classes = schedules.flatMap(row => attendance.kelasIdsOf(row));
    const classIds = [...new Set(classes)];
    const classRows = classIds.length
      ? (await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[])', [classIds])).rows : [];
    const classById = new Map(classRows.map(row => [id(row.id), row.nama]));
    const minuteNow = attendance.minuteOf(attendance.now().slice(11));
    const result = [];
    for (const group of groups.values()) {
      group.rows.sort((a, b) => Number(a.sesi) - Number(b.sesi));
      const ids = group.rows.map(row => id(row.id));
      if (ids.some(slotId => inactive.has(slotId))) continue;
      const records = ids.map(slotId => attendanceBySlot.get(slotId)).filter(Boolean);
      const isPending = ids.some(slotId => pending.has(slotId));
      const usableRecords = records.filter(record =>
        !(isPending && record.status === 'alpha' && /"auto"\s*:\s*true/.test(String(record.validasi || '')))
      );
      if (isPending && !usableRecords.length) continue;
      if (!usableRecords.length && ids.every(slotId => ignored.has(slotId))) continue;
      if (!usableRecords.length && calendarInactive) continue;
      const first = group.rows[0];
      const window = await attendance.windowFor(first, date, cfg, group.rows);
      let status = '';
      if (usableRecords.length) {
        status = ['alpha', 'izin', 'sakit', 'hadir'].find(value =>
          usableRecords.some(record => record.status === value)) || 'hadir';
      } else if (window.aktif) status = 'belum';
      else if (window.tutup && minuteNow !== null && minuteNow > attendance.minuteOf(window.tutup)) status = 'alpha';
      else status = 'belum';
      const teacher = teacherById.get(group.teacherId) || {};
      const subject = mapelById.get(group.mapelId) || {};
      const sessions = cfg.sessionsByDay[String(attendance.dayOf(date))] || cfg.sessions;
      const sessionRows = group.rows.map(row => sessions.find(item => Number(item.idx) === Number(row.sesi))).filter(Boolean);
      const sessionText = (() => {
        const chunks = [];
        for (const session of sessionRows) {
          const current = chunks[chunks.length - 1];
          const number = Number(session.no) || 0;
          if (current && number && current.noEnd === number - 1
            && attendance.minuteOf(session.mulai) - attendance.minuteOf(current.end.selesai) <= 30) {
            current.end = session;
            current.noEnd = number;
          } else chunks.push({ start: session, end: session, noStart: number, noEnd: number });
        }
        return {
          label_sesi: chunks.map(item => item.noStart
            ? `Jam ke-${item.noStart}${item.noEnd === item.noStart ? '' : `–${item.noEnd}`}`
            : clean(item.start.label)).join(', '),
          jam: chunks.map(item => `${item.start.mulai}–${item.end.selesai}`).join(', ')
        };
      })();
      const classesName = group.classes.map(classId => classById.get(classId)).filter(Boolean).join(' + ');
      const changed = group.rows.map(row => changes.get(id(row.id))).find(Boolean);
      const assignment = group.rows.some(row => {
        const change = changes.get(id(row.id));
        return change && String(change.jenis || '') === 'penugasan' && id(change.ke_guru) === group.teacherId;
      });
      const attendanceRecord = usableRecords[0] || null;
      const item = result.find(row => row.guru_id === group.teacherId);
      const summary = item || {
        guru_id: group.teacherId, nama: teacher.nama || first.guru_nama || `Guru #${group.teacherId}`,
        nip: teacher.nip || '', jadwal: 0, hadir: 0, izin: 0, sakit: 0, alpha: 0, belum: 0, slots: []
      };
      summary.jadwal++;
      summary[status] = (summary[status] || 0) + 1;
      summary.slots.push({
        jadwal_id: id(first.id), jadwal_ids: ids, mapel_id: group.mapelId,
        mapel: assignment ? '' : (subject.nama || first.mapel_nama || ''),
        penugasan_pengganti: assignment, kelas: classesName, sesi: Number(first.sesi),
        label_sesi: sessionText.label_sesi, jam: sessionText.jam, status,
        absensi_id: attendanceRecord ? id(attendanceRecord.id) : null,
        waktu_submit: attendanceRecord ? attendanceRecord.waktu_submit || '' : '',
        guru_asli: changed ? first.guru_nama || '' : '', tukar: !!changed
      });
      if (!item) result.push(summary);
    }
    const rows = result.map(row => ({
      ...row,
      ringkas: row.jadwal && row.hadir === row.jadwal ? 'Hadir'
        : row.sakit ? 'Sakit' : row.izin ? 'Izin' : row.alpha ? 'Alpha' : row.hadir ? 'Sebagian' : 'Belum Absen'
    })).sort((a, b) => String(a.nama).localeCompare(String(b.nama)));
    const hitung = { hadir: 0, izin: 0, sakit: 0, alpha: 0, belum: 0, sebagian: 0 };
    for (const row of rows) {
      if (row.ringkas === 'Hadir') hitung.hadir++;
      else if (row.ringkas === 'Izin') hitung.izin++;
      else if (row.ringkas === 'Sakit') hitung.sakit++;
      else if (row.ringkas === 'Alpha') hitung.alpha++;
      else if (row.ringkas === 'Sebagian') hitung.sebagian++;
      else hitung.belum++;
    }
    return {
      tanggal: date, hari: attendance.dayOf(date), tanggal_label: dateLabel(date),
      jadwal: rows.reduce((sum, row) => sum + row.jadwal, 0), guru: rows.length, rows, hitung,
      belum_absen: rows.filter(row => row.ringkas !== 'Hadir'),
      sesi: cfg.sessionsByDay[String(attendance.dayOf(date))] || cfg.sessions
    };
  }

  async function tenantWaConfig() {
    const values = await attendance.settings();
    const url = clean(values.wa_gateway_url);
    const providerSetting = clean(values.wa_provider).toLowerCase();
    const provider = /fonnte\.(com|co\.id|id)/i.test(url) ? 'fonnte'
      : ['fonnte', 'generik'].includes(providerSetting) ? providerSetting : 'generik';
    return {
      aktif: String(values.wa_aktif || '0') === '1', url,
      token: clean(values.wa_gateway_token), provider,
      payload: clean(values.wa_gateway_payload) || '{"target":"{phone}","message":"{message}"}',
      header: clean(values.wa_gateway_header) || 'Authorization',
      prefix: clean(values.wa_gateway_prefix)
    };
  }
  async function tenantWaSend(phone, message, cfg) {
    if (!cfg.aktif || !cfg.url) return { status: 'manual', error: '' };
    if (typeof api.waSend === 'function') return api.waSend(phone, message, { config: cfg });
    const target = clean(phone).replace(/[^\d]/g, '');
    if (!target) return { status: 'gagal', error: 'Nomor tujuan kosong.' };
    try {
      const headers = {};
      let body;
      if (cfg.provider === 'fonnte') {
        const token = cfg.token.replace(/^Bearer\s+/i, '');
        if (!token) return { status: 'gagal', error: 'Token Fonnte belum diisi.' };
        headers.Authorization = token;
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams({ target, message: String(message || '') }).toString();
      } else {
        if (cfg.token) headers[cfg.header] = `${cfg.prefix}${cfg.token}`;
        headers['Content-Type'] = 'application/json';
        const raw = cfg.payload.replace(/\{phone\}/g, target)
          .replace(/\{message\}/g, String(message || '').replace(/\n/g, '\\n'));
        let payload;
        try { payload = JSON.parse(raw); } catch (_) { payload = { target, message: String(message || '') }; }
        body = JSON.stringify(payload);
      }
      const response = await fetch(cfg.url, {
        method: 'POST', headers, body,
        signal: AbortSignal.timeout(15000)
      });
      const text = await response.text();
      if (!response.ok) return { status: 'gagal', error: `HTTP ${response.status} ${text.slice(0, 160)}` };
      if (cfg.provider === 'fonnte') {
        try {
          const parsed = JSON.parse(text);
          if (parsed && parsed.status === false) return { status: 'gagal', error: String(parsed.reason || text).slice(0, 200) };
        } catch (_) { /* non-JSON success response */ }
      }
      return { status: 'terkirim', error: '' };
    } catch (error) {
      return { status: 'gagal', error: error.message || 'Pengiriman WhatsApp gagal.' };
    }
  }
  async function teacherAttendanceWaText(recap, values) {
    const lines = [
      '*REKAP ABSENSI GURU MENGAJAR*',
      values.sekolah_nama || '',
      recap.tanggal_label || dateLabel(recap.tanggal),
      '',
      `Total guru mengajar: ${recap.guru} orang · ${recap.jadwal} mapel/hari`,
      `Hadir: ${recap.hitung.hadir} · Izin: ${recap.hitung.izin} · Sakit: ${recap.hitung.sakit} · Alpha/Belum Absen: ${recap.hitung.alpha + recap.hitung.belum + recap.hitung.sebagian}`,
      ''
    ];
    if (recap.rows.length) {
      lines.push('Daftar guru:');
      recap.rows.forEach((row, index) => {
        lines.push(`${index + 1}. ${row.nama} — ${row.ringkas} (${row.hadir}/${row.jadwal} mapel/hari)`);
      });
    } else lines.push('Tidak ada jadwal mengajar pada hari ini.');
    lines.push('', 'Mohon tindak lanjut guru yang belum mengisi absensi.', `— ${values.app_nama || 'Aplikasi Sekolah'} (otomatis)`);
    return lines.join('\n');
  }
  async function rowAndGroup(jadwalId, date, cfg) {
    const row = await attendance.schedule(jadwalId);
    if (!row) throw attendance.fail(404, 'Slot jadwal tidak ditemukan.');
    return { row, group: await attendance.groupedSlots(row, date, cfg) };
  }
  async function ensureKbmActive(ids, date) {
    const result = await postgres.query(
      'SELECT alasan FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1',
      [date, ids]
    );
    if (result.rows[0]) throw attendance.fail(409,
      `KBM reguler pada slot ini dinonaktifkan: ${result.rows[0].alasan}`, { kbm_nonaktif: true });
  }
  async function checkinSatisfied(context, row, date, group, changed) {
    if (changed && changed.jenis === 'penugasan'
      && id(changed.ke_guru) === id(context.user.id)) return true;
    return attendance.checkinHadir(context.user, row, date, group);
  }
  async function getSessionDetail(session, auth) {
    return attendance.studentSessionDetail(session, auth);
  }
  function routeDate(body, fallback) {
    const value = clean(body && body.tanggal);
    return isoDate(value) ? value : fallback;
  }

  registerGet('/api/absensi-guru', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_guru', 'view');
    if (!context) return;
    try {
      const date = isoDate(query.tanggal) ? query.tanggal : getToday();
      const cfg = await inTenant(context, () => attendance.config());
      const auto = await inTenant(context, () => attendance.autoAlpha(date));
      const slots = await inTenant(context, async () => {
        const selectedTa = await attendance.resolveTa(query.ta || cfg.values.ta_aktif);
        const rows = await attendance.schedulesForDate(date, selectedTa || null);
        const roleList = rolesOf(context.user);
        const seeAll = roleList.includes('admin') || roleList.includes('kepala_sekolah');
        const output = [];
        for (const row of rows) {
          const change = await attendance.effectiveTeacher(row, date);
          const teacherId = change ? id(change.ke_guru) : id(row.guru_id);
          if (!seeAll && teacherId !== id(context.user.id)) continue;
          if (seeAll && Number(query.guru) && teacherId !== id(query.guru)) continue;
          const group = await attendance.groupedSlots(row, date, cfg);
          const window = await attendance.windowFor(row, date, cfg, group);
          const record = await attendance.teacherAttendance(row.id, date);
          const alur = record ? await attendance.workflow(row.id, date) : null;
          output.push({
            ...row, group_ids: group.map(slot => id(slot.id)), guru_efektif_id: teacherId,
            window: { aktif: window.aktif, alasan: window.alasan, buka: window.buka, tutup: window.tutup,
              selesai: window.selesai, terkunci: window.terkunci, sekarang: window.sekarang },
            absensi: record, status: record ? record.status : '', alur,
            bisa_checkin: window.aktif && !record && (teacherId === id(context.user.id) || isAdmin(context.user)),
            bisa_jurnal: !!record && window.aktif && (teacherId === id(context.user.id) || isAdmin(context.user))
          });


        }
        return { rows: output, selectedTa };
      });
      return json(res, 200, {
        ok: true, tanggal: date, hari: attendance.dayOf(date), hari_label: DAY_NAMES,
        ta: slots.selectedTa,
        jumlah_slot: slots.rows.length, jadwal: slots.rows,
        config: { buka_menit: cfg.bukaMenit, toleransi_tutup: cfg.toleransiTutup,
          jurnal_min: cfg.jurnalMin, foto_wajib: cfg.fotoWajib ? 1 : 0 },
        auto_alpha: { aktif: cfg.autoAlpha, dibuat: auto.dibuat || 0 }
      });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-guru/jadwal-mengajar', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_guru', 'view');
    if (!context) return;
    try {
      const start = getToday();
      const days = Math.max(1, Math.min(21, Number(query.hari) || 7));
      const result = await inTenant(context, async () => {
        const cfg = await attendance.config();
        let selectedTa = await attendance.resolveTa(query.ta || cfg.values.ta_aktif);
        let allRows = selectedTa
          ? await postgres.query(
            `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
             FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=j.guru_id
             WHERE j.ta_id=$1 ORDER BY j.hari,j.sesi,j.id`, [selectedTa])
          : { rows: [] };
        if (!allRows.rows.length) {
          const fallback = await postgres.query(
            `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
             FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=j.guru_id
             ORDER BY j.ta_id DESC NULLS LAST,j.hari,j.sesi,j.id`
          );
          if (fallback.rows.length) {
            selectedTa = id(fallback.rows[0].ta_id);
            allRows = { rows: fallback.rows.filter(row => id(row.ta_id) === selectedTa) };
          }
        }
        const roleList = rolesOf(context.user);
        const seeAll = roleList.includes('admin') || roleList.includes('kepala_sekolah');
        const targetTeacher = seeAll ? id(query.guru) : id(context.user.id);
        const teacherIds = [...new Set(allRows.rows.map(row => id(row.guru_id)).filter(Boolean))];
        const replacements = new Map();
        for (const row of allRows.rows) {
          const change = await attendance.effectiveTeacher(row, start);
          if (change) teacherIds.push(id(change.ke_guru), id(change.dari_guru));
        }
        if (teacherIds.length) {
          const teachers = await postgres.query(
            'SELECT id,nama FROM users WHERE id=ANY($1::bigint[])', [[...new Set(teacherIds)]]
          );
          for (const teacher of teachers.rows) replacements.set(id(teacher.id), teacher.nama);
        }
        const mapelIds = [...new Set(allRows.rows.map(row => id(row.mapel_id)).filter(Boolean))];
        if (mapelIds.length) {
          const mapels = await postgres.query('SELECT id,nama,kode FROM mapel WHERE id=ANY($1::bigint[])', [mapelIds]);
          for (const mapel of mapels.rows) replacements.set(`mapel:${id(mapel.id)}`, mapel);
        }
        const taught = await postgres.query('SELECT mapel_id FROM guru_mapel WHERE guru_id=$1', [id(context.user.id)]);
        const taughtMapels = new Set(taught.rows.map(row => id(row.mapel_id)));
        const daysOut = [];
        for (let offset = 0; offset < days; offset++) {
          const date = addDays(start, offset);
          const weekday = attendance.dayOf(date);
          const rows = allRows.rows.filter(row => Number(row.hari) === weekday);
          if (!rows.length) continue;
          const inactiveResult = await postgres.query(
            'SELECT jadwal_id FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])',
            [date, rows.map(row => id(row.id))]
          );
          const inactive = new Set(inactiveResult.rows.map(row => id(row.jadwal_id)));
          const dayRows = rows.filter(row => !inactive.has(id(row.id)));
          const absResult = await postgres.query(
            'SELECT * FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])',
            [date, rows.map(row => id(row.id))]
          );
          const absMap = new Map(absResult.rows.map(row => [id(row.jadwal_id), row]));
          const slots = [];
          for (const row of dayRows) {
            const group = await attendance.groupedSlots(row, date, cfg);
            const change = await attendance.effectiveTeacher(row, date);
            const effectiveTeacher = change ? id(change.ke_guru) : id(row.guru_id);
            if (targetTeacher && effectiveTeacher !== targetTeacher) continue;
            const window = await attendance.windowFor(row, date, cfg, group);
            const record = absMap.get(id(row.id)) || null;
            const groupRecords = group.map(item => absMap.get(id(item.id))).filter(Boolean);
            const assignment = group.map(async item => attendance.effectiveTeacher(item, date));
            const changes = await Promise.all(assignment);
            const substituted = changes.some(item => item && item.jenis === 'penugasan');
            const currentMinute = attendance.minuteOf(window.sekarang);
            const opensAt = attendance.minuteOf(window.buka);
            const closesAt = attendance.minuteOf(window.tutup);
            let countdown = null, reason = '';
            if (date !== start) reason = `Hanya dapat diisi pada hari ${DAY_NAMES[weekday] || '-'} (${dateLabel(date)})`;
            else if (opensAt !== null && currentMinute < opensAt) {
              countdown = { arah: 'buka', detik: (opensAt - currentMinute) * 60 };
              reason = `Belum waktunya — dibuka ${window.buka}`;
            } else if (closesAt !== null && currentMinute > closesAt) reason = 'Sesi sudah berakhir / ditutup';
            else if (window.aktif) {
              countdown = { arah: 'tutup', detik: Math.max(0, (closesAt - currentMinute) * 60) };
              reason = 'Sesi berlangsung — siap diisi';
            } else reason = window.alasan || '';
            const classIds = attendance.kelasIdsOf(row);
            const classes = classIds.length
              ? await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id', [classIds])
              : { rows: [] };
            const startSession = cfg.sessionsByDay[String(weekday)] || cfg.sessions;
            const first = startSession.find(item => Number(item.idx) === Number(group[0].sesi));
            const last = startSession.find(item => Number(item.idx) === Number(group[group.length - 1].sesi));
            const baseMapel = replacements.get(`mapel:${id(row.mapel_id)}`) || {};
            const effectiveMapel = change && id(change.mapel_id) && id(change.mapel_id) !== id(row.mapel_id)
              ? (replacements.get(`mapel:${id(change.mapel_id)}`)
                || (await postgres.query('SELECT id,nama,kode FROM mapel WHERE id=$1', [id(change.mapel_id)])).rows[0]
                || {}) : baseMapel;
            const names = new Map(classes.rows.map(item => [id(item.id), item.nama]));
            const className = classIds.map(classId => names.get(classId)).filter(Boolean).join(' + ');
            const ownerName = replacements.get(effectiveTeacher)
              || (await postgres.query('SELECT nama FROM users WHERE id=$1', [effectiveTeacher])).rows[0]?.nama
              || row.guru_nama || '';
            const effectiveOwnerForGroup = changes.every(item => (item ? id(item.ke_guru) : id(row.guru_id)) === effectiveTeacher);
            slots.push({
              jadwal_id: id(row.id), ...row,
              mapel_id: id(effectiveMapel.id) || id(change && change.mapel_id) || id(row.mapel_id),
              mapel_nama: effectiveMapel.nama || row.mapel_nama || '',
              mapel_kode: effectiveMapel.kode || row.mapel_kode || '',
              kelas_nama: className, group_ids: group.map(item => id(item.id)),
              sesi: Number(row.sesi), jam: first && last ? `${first.mulai}–${last.selesai}` : '',
              group_jam: first && last ? `${first.mulai}–${last.selesai}` : '',
              label_sesi: first ? `Jam ke-${first.no}${last && Number(last.no) !== Number(first.no) ? `–${last.no}` : ''}` : `Sesi ${row.sesi}`,
              guru_id: id(row.guru_id), guru_nama: row.guru_nama || '',
              guru_efektif_id: effectiveTeacher, guru_efektif_nama: ownerName,
              milik_saya: effectiveTeacher === id(context.user.id),
              tukar: change ? {
                id: id(change.id), jenis: change.jenis || 'tukar', dari_nama: replacements.get(id(change.dari_guru)) || '',
                ke_guru: id(change.ke_guru), ke_nama: replacements.get(id(change.ke_guru)) || ''
              } : null,
              status_absensi: record ? record.status : (groupRecords[0] ? groupRecords[0].status : ''),
              waktu_checkin: record ? record.waktu_submit || '' : (groupRecords[0] ? groupRecords[0].waktu_submit || '' : ''),
              window: { aktif: !!window.aktif, alasan: window.alasan || '', buka: window.buka || '',
                tutup: window.tutup || '', hari_ini: date === start, hari_ok: !!window.hariOk, terkunci: !!window.terkunci },
              terkunci: !window.aktif, alasan_singkat: reason, countdown,
              bisa_checkin: !!window.aktif && !groupRecords.length && effectiveOwnerForGroup
                && !substituted && (effectiveTeacher === id(context.user.id) || isAdmin(context.user)),
              bisa_tukar: !!window.aktif && !groupRecords.length && !change && effectiveTeacher === id(context.user.id),
              bisa_rencana_tukar: date !== start && effectiveTeacher === id(context.user.id) && !change && !groupRecords.length,
              bisa_tukar_mapel: id(row.guru_id) === id(context.user.id) && taughtMapels.size > 1 && !change && !groupRecords.length,
              bisa_jurnal: !!record && !!window.aktif && (effectiveTeacher === id(context.user.id) || isAdmin(context.user))
            });
          }
          if (slots.length) daysOut.push({
            tanggal: date, hari: weekday, hari_label: DAY_NAMES[weekday] || '', tanggal_label: dateLabel(date),
            hari_ini: date === start, offset, slots
          });
        }
        const activeSchedule = await attendance.config();
        const publicLink = activeSchedule.values.jadwal_publik_aktif === '1' && clean(activeSchedule.values.jadwal_publik_token)
          ? `${typeof api.appBaseUrl === 'function' ? api.appBaseUrl(req) : ''}/jadwal-publik/${activeSchedule.values.jadwal_publik_token}` : '';
        const hourNow = attendance.minuteOf(attendance.now().slice(11));
        return { daysOut, selectedTa, targetTeacher, seeAll, publicLink, hourNow };
      });
      const roleLabel = typeof api.roleLabelOf === 'function' ? api.roleLabelOf(context.user) : clean(context.user.role);
      const teachers = result.seeAll
        ? await inTenant(context, async () => (await postgres.query(
          "SELECT id,nama,nip,username,role,roles,jabatan FROM users WHERE aktif=1 ORDER BY nama"
        )).rows)
        : [];
      return json(res, 200, {
        ok: true, mulai: start, sampai: addDays(start, days - 1), jumlah_hari: days,
        ta: result.selectedTa, hari_ini: start, sekarang: result.hourNow === null ? '' : `${String(Math.floor(result.hourNow / 60)).padStart(2, '0')}:${String(result.hourNow % 60).padStart(2, '0')}`,
        tautan_jadwal_publik: result.publicLink,
        saya: { id: id(context.user.id), nama: context.user.nama, role_label: roleLabel },
        lihat_semua: result.seeAll, guru: teachers, target_guru: result.targetTeacher,
        hari: result.daysOut, total_slot: result.daysOut.reduce((total, item) => total + item.slots.length, 0)
      });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-guru/rekap', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_guru', 'view');
    if (!context) return;
    const date = isoDate(query.tanggal) ? query.tanggal : getToday();
    try {
      const result = await inTenant(context, async () => {
        const selectedTa = await attendance.resolveTa(query.ta);
        const auto = await attendance.autoAlpha(date);
        const recap = await teacherAttendanceRecap(date, selectedTa);
        const seeAll = canSeeAllTeacherAttendance(context.user);
        if (!seeAll) {
          recap.rows = recap.rows.filter(row => id(row.guru_id) === id(context.user.id));
          recap.guru = recap.rows.length;
          recap.jadwal = recap.rows.reduce((sum, row) => sum + Number(row.jadwal || 0), 0);
          recap.hitung = { hadir: 0, izin: 0, sakit: 0, alpha: 0, belum: 0, sebagian: 0 };
          for (const row of recap.rows) {
            if (row.ringkas === 'Hadir') recap.hitung.hadir++;
            else if (row.ringkas === 'Izin') recap.hitung.izin++;
            else if (row.ringkas === 'Sakit') recap.hitung.sakit++;
            else if (row.ringkas === 'Alpha') recap.hitung.alpha++;
            else if (row.ringkas === 'Sebagian') recap.hitung.sebagian++;
            else recap.hitung.belum++;
          }
          recap.belum_absen = recap.rows.filter(row => row.ringkas !== 'Hadir');
        }
        const absences = await postgres.query(
          `SELECT a.*,m.nama AS mapel_nama,u.nama AS guru_nama,j.sesi,j.kelas_ids
           FROM absensi_guru a LEFT JOIN jadwal j ON j.id=a.jadwal_id
           LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=a.guru_id
           WHERE a.tanggal=$1 AND a.ta_id=$2 ORDER BY u.nama,j.sesi`, [date, selectedTa]
        );
        const visibleRecords = seeAll
          ? absences.rows : absences.rows.filter(row => id(row.guru_id) === id(context.user.id));
        const allClassIds = [...new Set(visibleRecords.flatMap(row => attendance.kelasIdsOf(row)))];
        const classRows = allClassIds.length
          ? (await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[])', [allClassIds])).rows : [];
        const classNames = new Map(classRows.map(row => [id(row.id), row.nama]));
        return {
          recap, auto: auto.dibuat || 0,
          catatan: visibleRecords.map(row => ({
            ...row,
            kelas_nama: attendance.kelasIdsOf(row).map(classId => classNames.get(classId)).filter(Boolean).join(', ')
          }))
        };
      });
      return json(res, 200, { ok: true, rekap: result.recap, auto_alpha: result.auto,
        catatan: result.catatan, status_list: teacherStatusList });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-guru/rekap-wa/preview', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_guru', 'view');
    if (!context) return;
    const date = isoDate(query.tanggal) ? query.tanggal : getToday();
    try {
      const result = await inTenant(context, async () => {
        const selectedTa = await attendance.resolveTa(query.ta);
        const recap = await teacherAttendanceRecap(date, selectedTa);
        const values = await attendance.settings();
        const config = await tenantWaConfig();
        return {
          recap, values, config,
          message: await teacherAttendanceWaText(recap, values),
          numbers: {
            kepsek: clean(values.kepsek_wa),
            wakasek: clean(values.wakasek_kur_wa)
          }
        };
      });
      return json(res, 200, {
        ok: true, tanggal: date, rekap: result.recap, pesan: result.message,
        nomor: result.numbers, gateway_aktif: !!(result.config.aktif && result.config.url)
      });
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/absensi-guru/rekap-wa', async (req, res) => {
    const context = await authorized(req, res, 'absensi_guru', 'write');
    if (!context) return;
    const body = await readBody(req);
    const date = isoDate(body.tanggal) ? body.tanggal : getToday();
    try {
      const result = await inTenant(context, async () => {
        const selectedTa = await attendance.resolveTa(body.ta);
        const recap = await teacherAttendanceRecap(date, selectedTa);
        const values = await attendance.settings();
        const config = await tenantWaConfig();
        const numbers = [...new Set([clean(values.kepsek_wa), clean(values.wakasek_kur_wa)].filter(Boolean))];
        const message = await teacherAttendanceWaText(recap, values);
        if (!numbers.length) {
          throw attendance.fail(400,
            'Nomor WhatsApp Kepala Sekolah & Wakasek Kurikulum belum diisi (Pengaturan → Identitas / WhatsApp).');
        }
        const sent = [];
        for (const phone of numbers) {
          const outcome = await tenantWaSend(phone, message, config);
          const status = clean(outcome && outcome.status) || 'gagal';
          const error = clean(outcome && outcome.error);
          sent.push({ phone, status, error });
          await postgres.query(
            `INSERT INTO wa_log(siswa_id,nama,phone,jenis,pesan,oleh,oleh_nama,created_at,status,sumber,error,ta_id)
             VALUES(NULL,$1,$2,'rekap-absensi-guru',$3,$4,$5,$6,$7,$8,$9,$10)`,
            ['Rekap Absensi Guru', phone, message, id(context.user.id) || null, context.user.nama || 'Sistem',
              attendance.now(), status, status === 'terkirim' ? 'gateway' : 'manual', error, selectedTa || null]
          );
        }
        await postgres.query(
          `INSERT INTO settings(key,value) VALUES('absensi_wa_terakhir',$1)
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [date]
        );
        await writeAudit(context, 'WA', 'absensi_guru',
          `Kirim rekap absensi guru ${date} ke ${numbers.length} nomor`, req);
        return { recap, message, numbers, sent };
      });
      return json(res, 200, {
        ok: true, hasil: result.sent, pesan: result.message, nomor: result.numbers, rekap: result.recap,
        tautan: result.numbers.map(phone => ({ phone, url: `https://wa.me/${phone}?text=${encodeURIComponent(result.message)}` }))
      });
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/absensi-guru/checkin', async (req, res) => {
    const context = await authorized(req, res, 'absensi_guru', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await inTenant(context, async () => {
        const date = routeDate(body, getToday());
        if (!isoDate(date)) throw attendance.fail(400, 'Tanggal tidak valid.');
        if (date !== getToday()) throw attendance.fail(403, 'Absensi hanya dapat dilakukan pada hari pelajaran berlangsung (hari ini).');
        const cfg = await attendance.config();
        const { row, group } = await rowAndGroup(id(body.jadwal_id), date, cfg);
        if (attendance.dayOf(date) !== Number(row.hari)) throw attendance.fail(403, 'Jadwal ini bukan untuk hari ini.');
        await ensureKbmActive(group.map(slot => id(slot.id)), date);
        const change = await attendance.effectiveTeacher(row, date);
        if (change && change.jenis === 'penugasan') {
          throw attendance.fail(409, 'Guru pengganti tidak perlu check-in terpisah. Isi absensi siswa; kehadiran akan tercatat otomatis setelah presensi lengkap.');
        }
        const owner = change ? id(change.ke_guru) : id(row.guru_id);
        if (owner !== id(context.user.id) && !isAdmin(context.user)) {
          throw attendance.fail(403, 'Anda hanya dapat melakukan check-in untuk slot jadwal mengajar Anda sendiri.');
        }
        const window = await attendance.windowFor(row, date, cfg, group);
        if (!window.aktif) throw attendance.fail(403, `Tombol absensi hanya aktif selama jam pelajaran berlangsung — ${window.alasan}`, { window });
        const existing = await postgres.query(
          'SELECT jadwal_id FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])',
          [date, group.map(slot => id(slot.id))]
        );
        if (existing.rowCount) throw attendance.fail(409, 'Absensi sesi ini sudah tercatat dan terkunci. Status tidak dapat diubah lagi; Anda hanya dapat melengkapi jurnal & foto.');
        for (const slot of group) {
          const slotChange = await attendance.effectiveTeacher(slot, date);
          const effective = slotChange ? id(slotChange.ke_guru) : id(slot.guru_id);
          if (effective !== owner) throw attendance.fail(409, 'Slot dalam rentang ini memiliki guru efektif yang berbeda; lakukan check-in per slot.');
        }
        const status = ['hadir', 'sakit', 'izin'].includes(clean(body.status)) ? clean(body.status) : 'hadir';
        const reason = clean(body.catatan);
        if (status !== 'hadir' && reason.length < 5) throw attendance.fail(400, 'Alasan sakit/izin wajib dituliskan (minimal 5 karakter).');
        const time = attendance.now();
        const validation = JSON.stringify({
          sumber: 'checkin', status, jendela: { buka: window.buka, tutup: window.tutup, checkin: window.sekarang },
          group_ids: group.map(slot => id(slot.id)), ua: clean(req.headers && req.headers['user-agent']).slice(0, 180),
          atas_nama_guru: owner !== id(context.user.id) ? owner : null, tukar_id: change ? id(change.id) : null
        });
        let mainId = 0;
        await postgres.transaction(async () => {
          for (const slot of group) {
            const inserted = await postgres.query(
              `INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,catatan,waktu_submit,ip,validasi,created_at,updated_at)
               VALUES($1,$2,$3,$4,$5,'',$6,$7,$8,$9,$7,$7) ON CONFLICT(jadwal_id,tanggal) DO NOTHING RETURNING id`,
              [id(slot.id), date, owner, id(slot.ta_id) || null, status, reason, time,
                ipOf ? ipOf(req) : '', validation]
            );
            if (!inserted.rowCount) throw attendance.fail(409, 'Absensi sesi ini sudah tercatat dan terkunci.');
            if (id(slot.id) === id(row.id)) mainId = id(inserted.rows[0].id);
          }
        });
        return { id: mainId, group, row, status, time, window };
      });
      await writeAudit(context, 'TAMBAH', 'absensi_guru', `Check-in ${result.status.toUpperCase()} — ${result.row.mapel_nama || 'mapel'} (${result.row.sesi}, ${result.time})`, req);
      return json(res, 200, {
        ok: true, id: result.id, status: result.status, waktu_submit: result.time,
        group_ids: result.group.map(slot => id(slot.id)),
        langkah: result.status === 'hadir' ? ['absensi_siswa', 'jurnal', 'foto'] : [],
        pesan: result.status === 'hadir'
          ? `Check-in HADIR tercatat pukul ${String(result.time).slice(11, 19)} dan terkunci. Langkah berikutnya: isi absensi siswa, lalu jurnal mengajar, lalu foto kegiatan.`
          : `Status ${result.status.toUpperCase()} tercatat pukul ${String(result.time).slice(11, 19)} dan terkunci.`
      });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-guru/alur', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_guru', 'view');
    if (!context) return;
    try {
      const date = isoDate(query.tanggal) ? query.tanggal : getToday();
      const result = await inTenant(context, async () => {
        const row = await attendance.schedule(id(query.jadwal_id));
        if (!row) throw attendance.fail(404, 'Slot jadwal tidak ditemukan.');
        const cfg = await attendance.config();
        const group = await attendance.groupedSlots(row, date, cfg);
        if (rolesOf(context.user).some(role => ['wakasek_kurikulum', 'kesiswaan'].includes(role))
          && !rolesOf(context.user).some(role => ['admin', 'kepala_sekolah'].includes(role))) {
          const change = await attendance.effectiveTeacher(row, date);
          if ((change ? id(change.ke_guru) : id(row.guru_id)) !== id(context.user.id)) {
            throw attendance.fail(403, 'Anda hanya dapat melihat alur absensi pada jadwal mengajar Anda sendiri.');
          }
        }
        await ensureKbmActive(group.map(slot => id(slot.id)), date);
        const flow = await attendance.workflow(row.id, date);
        const session = flow.absensi_siswa.sesi_id
          ? await attendance.getSessionById(flow.absensi_siswa.sesi_id) : null;
        return { row, group, flow, session };
      });
      return json(res, 200, { ok: true, tanggal: date, jadwal_id: id(query.jadwal_id),
        group_ids: result.group.map(slot => id(slot.id)), alur: result.flow,
        sesi_token: result.session ? result.session.token : '',
        mapel: { id: id(result.row.mapel_id), nama: result.row.mapel_nama || '', kode: result.row.mapel_kode || '' } });
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/absensi-guru/jurnal', async (req, res) => {
    const context = await authorized(req, res, [
      { feature: 'absensi_guru', action: 'write' },
      { feature: 'guru_pengganti', action: 'write' }
    ]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await inTenant(context, async () => {
        const date = routeDate(body, getToday());
        if (!isoDate(date)) throw attendance.fail(400, 'Tanggal tidak valid.');
        const cfg = await attendance.config();
        const { row, group } = await rowAndGroup(id(body.jadwal_id), date, cfg);
        await ensureKbmActive(group.map(slot => id(slot.id)), date);
        const records = [];
        for (const slot of group) {
          const record = await attendance.teacherAttendance(slot.id, date);
          if (record) records.push(record);
        }
        if (records.length !== group.length) throw attendance.fail(400, 'Lakukan Check-in / Sakit / Izin terlebih dahulu sebelum mengisi jurnal mengajar.');
        const change = await attendance.effectiveTeacher(row, date);
        const owner = change ? id(change.ke_guru) : id(row.guru_id);
        if (owner !== id(context.user.id) && !isAdmin(context.user)) throw attendance.fail(403, 'Anda hanya dapat mengisi jurnal pada slot jadwal Anda sendiri.');
        const window = await attendance.windowFor(row, date, cfg, group);
        if (!window.aktif) throw attendance.fail(403, `Sesi sudah DITUTUP — jurnal mengajar tidak dapat diubah lagi. ${window.alasan}`, { terkunci: true });
        if (records.some(record => record.status === 'hadir')) {
          for (const slot of group) {
            const flow = await attendance.workflow(slot.id, date);
            if (!flow.absensi_siswa.lengkap) throw attendance.fail(400,
              `Absensi siswa belum lengkap (${flow.absensi_siswa.terisi}/${flow.absensi_siswa.total} siswa). Selesaikan presensi seluruh jam terlebih dahulu, baru isi jurnal mengajar.`,
              { butuh_absensi_siswa: true, alur: [flow] });
          }
        }
        const material = clean(body.materi);
        const note = clean(body.catatan);
        if (records.some(record => record.status === 'hadir') && material.length < cfg.jurnalMin) {
          throw attendance.fail(400, `Ringkasan materi/jurnal mengajar wajib diisi minimal ${cfg.jurnalMin} karakter.`);
        }
        let photo = null;
        const encoded = clean(body.foto);
        if (encoded) {
          if (typeof api.uploadBuffer !== 'function') throw attendance.fail(503, 'Penyimpanan foto PostgreSQL belum tersedia.');
          const buffer = Buffer.from(encoded.replace(/^data:[^,]*,/, ''), 'base64');
          const maxKb = Math.max(64, Number(cfg.values.upload_max_kb) || 2048);
          if (!buffer.length) throw attendance.fail(400, 'Foto tidak dapat dibaca.');
          if (buffer.length > maxKb * 1024) throw attendance.fail(400, `Ukuran foto melebihi batas ${maxKb} KB.`);
          const record = records.find(item => id(item.jadwal_id) === id(row.id)) || records[0];
          photo = await api.uploadBuffer({
            buf: buffer, filename: clean(body.foto_nama) || 'bukti-absensi.webp',
            jenis: 'absensi', refTabel: 'absensi_guru', refId: id(record.id), user: context.user,
            tenant: context.tenant, tenantId: context.tenant.id, schema: context.schema
          });
          if (!photo || !photo.ok) throw attendance.fail(400, (photo && photo.error) || 'Gagal mengunggah bukti foto.');
        }
        if (cfg.fotoWajib && !photo && records.some(record => record.status === 'hadir')
          && !records.every(record => record.foto_url)) {
          throw attendance.fail(400, 'Bukti foto aktivitas kelas wajib diunggah untuk absensi ini.');
        }
        await postgres.transaction(async () => {
          for (const record of records) {
            await postgres.query(
              `UPDATE absensi_guru SET materi=$1,catatan=$2,foto_url=$3,foto_id=$4,updated_at=$5 WHERE id=$6`,
              [material, note || record.catatan || '', photo ? photo.url : record.foto_url || '',
                photo ? id(photo.id) || null : record.foto_id || null, attendance.now(), id(record.id)]
            );
          }
        });
        return { row, records, photo };
      });
      await writeAudit(context, 'UBAH', 'absensi_guru', `Jurnal mengajar ${result.row.mapel_nama || 'mapel'} sesi ${result.row.sesi} (${routeDate(body, getToday())})`, req);
      return json(res, 200, {
        ok: true, id: id(result.records[0].id), group_ids: result.records.map(record => id(record.jadwal_id)),
        foto_url: result.photo ? result.photo.url : result.records[0].foto_url || '',
        pesan: 'Jurnal mengajar & bukti tersimpan.'
      });
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/absensi-guru/submit', async (req, res) => {
    const context = await authorized(req, res, 'absensi_guru', 'write');
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await inTenant(context, async () => {
        const date = routeDate(body, getToday());
        if (!isoDate(date)) throw attendance.fail(400, 'Tanggal tidak valid.');
        if (date !== getToday()) throw attendance.fail(403, 'Absensi hanya dapat dilakukan pada hari pelajaran berlangsung (hari ini).');
        const cfg = await attendance.config();
        const row = await attendance.schedule(id(body.jadwal_id));
        if (!row) throw attendance.fail(404, 'Slot jadwal tidak ditemukan.');
        if (Number(row.hari) !== attendance.dayOf(date)) throw attendance.fail(403, 'Jadwal ini bukan untuk hari ini.');
        await ensureKbmActive([id(row.id)], date);
        const change = await attendance.effectiveTeacher(row, date);
        const owner = change ? id(change.ke_guru) : id(row.guru_id);
        if (owner !== id(context.user.id) && !isAdmin(context.user)) throw attendance.fail(403, 'Anda hanya dapat mengisi absensi untuk slot jadwal mengajar Anda sendiri.');
        const window = await attendance.windowFor(row, date, cfg);
        if (!window.aktif) throw attendance.fail(403, `Di luar jendela absensi — ${window.alasan}`, { window });
        if (change && change.jenis === 'penugasan') throw attendance.fail(403, 'Penugasan guru pengganti tidak memakai check-in manual. Kehadiran dicatat otomatis setelah absensi siswa lengkap.');
        const existing = await attendance.teacherAttendance(row.id, date);
        const status = allowedStatus.has(clean(body.status)) ? clean(body.status) : 'hadir';
        const mayCorrectLockedStatus = rolesOf(context.user).some(role => ['admin', 'wakasek_kurikulum'].includes(role));
        if (existing && (/"sumber"\s*:\s*"checkin"/.test(clean(existing.validasi)) || /"auto"\s*:\s*true/.test(clean(existing.validasi)))
          && status !== existing.status && !mayCorrectLockedStatus) {
          throw attendance.fail(409, `Status absensi sesi ini sudah terkunci sebagai ${String(existing.status).toUpperCase()}. Anda hanya dapat melengkapi jurnal & foto bukti.`);
        }
        const material = clean(body.materi);
        const reason = clean(body.catatan);
        if (status === 'hadir' && material.length < cfg.jurnalMin) throw attendance.fail(400, `Ringkasan materi/jurnal mengajar wajib diisi minimal ${cfg.jurnalMin} karakter.`);
        if (status !== 'hadir' && reason.length < 5) throw attendance.fail(400, 'Alasan izin/sakit/alpha wajib dituliskan (minimal 5 karakter).');
        let photoUrl = existing ? clean(existing.foto_url) : '';
        let photoId = existing ? id(existing.foto_id) || null : null;
        if (clean(body.foto)) {
          if (typeof api.uploadBuffer !== 'function') throw attendance.fail(503, 'Penyimpanan foto PostgreSQL belum tersedia.');
          const buffer = Buffer.from(clean(body.foto).replace(/^data:[^,]*,/, ''), 'base64');
          const maxKb = Math.max(64, Number(cfg.values.upload_max_kb) || 2048);
          if (buffer.length > maxKb * 1024) throw attendance.fail(400, `Ukuran foto melebihi batas ${maxKb} KB.`);
          const uploaded = await api.uploadBuffer({
            buf: buffer, filename: clean(body.foto_nama) || 'bukti-absensi.webp',
            jenis: 'absensi', refTabel: 'absensi_guru', refId: existing ? id(existing.id) : 0,
            user: context.user, tenant: context.tenant, schema: context.schema
          });
          if (!uploaded || !uploaded.ok) throw attendance.fail(400, (uploaded && uploaded.error) || 'Gagal mengunggah bukti foto.');
          photoUrl = uploaded.url;
          photoId = id(uploaded.id) || null;
        }
        if (cfg.fotoWajib && !photoUrl) throw attendance.fail(400, 'Bukti foto aktivitas kelas wajib diunggah untuk absensi ini.');
        const time = attendance.now();
        const validation = JSON.stringify({ jendela: { buka: window.buka, tutup: window.tutup, submit: window.sekarang },
          ua: clean(req.headers && req.headers['user-agent']).slice(0, 180),
          atas_nama_guru: owner !== id(context.user.id) ? owner : null });
        const saved = await postgres.query(
          `INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,catatan,foto_url,foto_id,waktu_submit,ip,validasi,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$10,$10)
           ON CONFLICT(jadwal_id,tanggal) DO UPDATE SET status=EXCLUDED.status,materi=EXCLUDED.materi,catatan=EXCLUDED.catatan,
             foto_url=EXCLUDED.foto_url,foto_id=EXCLUDED.foto_id,waktu_submit=EXCLUDED.waktu_submit,ip=EXCLUDED.ip,
             validasi=EXCLUDED.validasi,updated_at=EXCLUDED.updated_at RETURNING id`,
          [id(row.id), date, owner, id(row.ta_id) || null, status, material, reason, photoUrl || null, photoId,
            time, ipOf ? ipOf(req) : '', validation]
        );
        if (photoId) {
          await postgres.query("UPDATE uploads SET ref_id=$1,ref_tabel='absensi_guru' WHERE id=$2", [id(saved.rows[0].id), photoId]);
        }
        return { id: id(saved.rows[0].id), status, photoUrl, existing, row };
      });
      await writeAudit(context, result.existing ? 'UBAH' : 'TAMBAH', 'absensi_guru', `Absensi ${result.status} — ${result.row.mapel_nama || 'mapel'} sesi ${result.row.sesi} (${routeDate(body, getToday())})`, req);
      return json(res, 200, { ok: true, id: result.id, status: result.status, foto_url: result.photoUrl,
        pesan: result.existing ? 'Absensi diperbarui.' : 'Absensi tersimpan.' });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-siswa', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_siswa', 'view');
    if (!context) return;
    try {
      const date = isoDate(query.tanggal) ? query.tanggal : getToday();
      const result = await inTenant(context, async () => {
        const cfg = await attendance.config();
        const ta = await attendance.resolveTa(query.ta || cfg.values.ta_aktif);
        const rows = await attendance.schedulesForDate(date, ta || null);
        const list = [];
        for (const row of rows) {
          const change = await attendance.effectiveTeacher(row, date);
          const manager = await attendance.classManager(context.user, row, date, change);
          if (!manager) continue;
          const session = (await postgres.query('SELECT * FROM absensi_sesi WHERE jadwal_id=$1 AND tanggal=$2', [id(row.id), date])).rows[0] || null;
          const window = await attendance.windowFor(row, date, cfg);
          const count = session ? Number((await postgres.query('SELECT COUNT(*) AS count FROM absensi_siswa WHERE sesi_id=$1', [id(session.id)])).rows[0].count) : 0;
          const classes = await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id', [attendance.kelasIdsOf(row)]);
          list.push({
            ...row, group_ids: [id(row.id)], guru_efektif_id: change ? id(change.ke_guru) : id(row.guru_id),
            guru_pengganti: change ? change.ke_guru : null, sesi_id: session ? id(session.id) : null,
            token: session ? session.token : '', pencatat: session ? session.pencatat : '',
            terisi: count, kelas: classes.rows, window: { aktif: window.aktif, alasan: window.alasan, terkunci: window.terkunci }
          });
        }
        return { cfg, rows: list, ta };
      });
      return json(res, 200, { ok: true, tanggal: date, ta: result.ta, jadwal: result.rows,
        config: { siswa_aktif: result.cfg.siswaAktif ? 1 : 0, toleransi_tutup: result.cfg.toleransiTutup },
        hari: attendance.dayOf(date), hari_label: DAY_NAMES,
        status_list: ['H', 'S', 'I', 'A', 'B'].map(key => ({
          key, label: ({ H: 'Hadir', S: 'Sakit', I: 'Izin', A: 'Alpha', B: 'Bolos' })[key]
        })) });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-siswa/rekap', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_siswa', 'view');
    if (!context) return;
    try {
      const startInput = isoDate(query.dari) ? query.dari : getToday();
      const endInput = isoDate(query.sampai) ? query.sampai : startInput;
      const from = startInput <= endInput ? startInput : endInput;
      const through = startInput <= endInput ? endInput : startInput;
      const classId = id(query.kelas);
      const subjectId = id(query.mapel);
      const studentId = id(query.siswa);
      const search = clean(query.q).toLocaleLowerCase();
      const mode = query.mode === 'siswa' ? 'siswa' : 'kelas';
      const result = await inTenant(context, async () => {
        const selectedTa = await attendance.resolveTa(query.ta);
        const values = [from, through, selectedTa];
        const where = ['a.tanggal BETWEEN $1 AND $2', 'COALESCE(se.ta_id,j.ta_id)=$3'];
        if (classId) {
          values.push(classId);
          where.push(`COALESCE(a.kelas_id,student.kelas_id)=$${values.length}`);
        }
        if (studentId) {
          values.push(studentId);
          where.push(`a.siswa_id=$${values.length}`);
        }
        if (subjectId) {
          values.push(subjectId);
          where.push(`COALESCE(se.mapel_id,j.mapel_id)=$${values.length}`);
        }
        if (search) {
          values.push(`%${search}%`);
          where.push(`(LOWER(student.nama) LIKE $${values.length}
            OR LOWER(COALESCE(student.nisn,'')) LIKE $${values.length}
            OR LOWER(COALESCE(student.nis,'')) LIKE $${values.length})`);
        }
        values.push(8000);
        const raw = await postgres.query(
          `SELECT a.id,a.tanggal,a.siswa_id,a.status,a.keterangan,a.oleh_nama,
             student.nama AS siswa_nama,student.nama,student.nisn,student.nis,
             kelas.nama AS kelas_nama,subject.nama AS mapel_nama,
             COALESCE(se.mapel_id,j.mapel_id) AS mapel_id,j.sesi,se.pencatat,se.pencatat_role,
             COALESCE(a.kelas_id,student.kelas_id) AS kelas_id
           FROM absensi_siswa a
           LEFT JOIN absensi_sesi se ON se.id=a.sesi_id
           LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
           LEFT JOIN mapel subject ON subject.id=COALESCE(se.mapel_id,j.mapel_id)
           LEFT JOIN siswa student ON student.id=a.siswa_id
           LEFT JOIN kelas ON kelas.id=COALESCE(a.kelas_id,student.kelas_id)
           WHERE ${where.join(' AND ')}
           ORDER BY a.tanggal,j.sesi,student.nama LIMIT $${values.length}`,
          values
        );
        const priority = { H: 0, S: 1, I: 1, A: 2, B: 3 };
        const perMapelDay = new Map();
        for (const row of raw.rows) {
          const key = `${row.tanggal}|${row.siswa_id}|${row.kelas_id || 0}|${row.mapel_id || 0}`;
          const current = perMapelDay.get(key);
          if (!current) perMapelDay.set(key, { ...row, ids: [id(row.id)] });
          else {
            current.ids.push(id(row.id));
            if ((priority[row.status] || 0) > (priority[current.status] || 0)) {
              perMapelDay.set(key, {
                ...row,
                keterangan: row.keterangan || current.keterangan,
                oleh_nama: row.oleh_nama || current.oleh_nama,
                pencatat: row.pencatat || current.pencatat,
                ids: current.ids
              });
            } else if (!current.keterangan && row.keterangan) {
              current.keterangan = row.keterangan;
            }
          }
        }
        const rows = [...perMapelDay.values()];
        const byStudent = new Map();
        const bySubject = new Map();
        const total = { H: 0, S: 0, I: 0, A: 0, B: 0 };
        for (const row of rows) {
          const key = String(row.siswa_id);
          const aggregate = byStudent.get(key) || {
            siswa_id: id(row.siswa_id), nama: row.siswa_nama || row.nama, nisn: row.nisn || '', nis: row.nis || '',
            kelas_id: id(row.kelas_id), kelas_nama: row.kelas_nama,
            H: 0, S: 0, I: 0, A: 0, B: 0, sesi: 0, total: 0, mapel: {}
          };
          if (Object.prototype.hasOwnProperty.call(total, row.status)) {
            total[row.status]++;
            aggregate[row.status]++;
          }
          aggregate.sesi++;
          aggregate.total++;
          if (row.mapel_nama) {
            aggregate.mapel[row.mapel_nama] = (aggregate.mapel[row.mapel_nama] || 0) + 1;
            const subject = bySubject.get(row.mapel_nama) || {
              nama: row.mapel_nama, H: 0, S: 0, I: 0, A: 0, B: 0, total: 0
            };
            if (Object.prototype.hasOwnProperty.call(total, row.status)) subject[row.status]++;
            subject.total++;
            bySubject.set(row.mapel_nama, subject);
          }
          byStudent.set(key, aggregate);
        }
        if (classId && !studentId) {
          const emptyStudents = await postgres.query(
            `SELECT student.id,student.nama,student.nisn,student.nis,student.kelas_id,kelas.nama AS kelas_nama
             FROM siswa student LEFT JOIN kelas ON kelas.id=student.kelas_id
             WHERE student.status='aktif' AND student.kelas_id=$1
               AND ($2='' OR LOWER(student.nama) LIKE $3
                 OR LOWER(COALESCE(student.nisn,'')) LIKE $3 OR LOWER(COALESCE(student.nis,'')) LIKE $3)
               AND NOT (student.id=ANY($4::bigint[]))
             ORDER BY student.nama`, [
              classId, search, `%${search}%`, [...byStudent.keys()].map(Number)
            ]
          );
          for (const student of emptyStudents.rows) {
            byStudent.set(String(student.id), {
              siswa_id: id(student.id), nama: student.nama, nisn: student.nisn || '', nis: student.nis || '',
              kelas_id: id(student.kelas_id), kelas_nama: student.kelas_nama,
              H: 0, S: 0, I: 0, A: 0, B: 0, sesi: 0, total: 0, mapel: {}
            });
          }
        }
        const [classes, subjects, sessions, studentList] = await Promise.all([
          postgres.query('SELECT id,nama,tingkat,tahun_ajaran_id AS ta_id,wali_id FROM kelas ORDER BY urut,nama'),
          postgres.query('SELECT id,kode,nama,kelompok FROM mapel ORDER BY urut,nama'),
          postgres.query(
            'SELECT * FROM absensi_sesi WHERE tanggal BETWEEN $1 AND $2 ORDER BY tanggal DESC LIMIT 100',
            [from, through]
          ),
          postgres.query(
            `SELECT student.id,student.nama,student.nisn,student.nis,student.kelas_id,kelas.nama AS kelas_nama
             FROM siswa student LEFT JOIN kelas ON kelas.id=student.kelas_id
             WHERE student.status='aktif' ORDER BY kelas.nama,student.nama`
          )
        ]);
        const students = [...byStudent.values()].map(item => ({
          ...item,
          tidak_hadir: item.S + item.I + item.A + item.B,
          persen_hadir: item.total ? Math.round((item.H / item.total) * 1000) / 10 : 0
        })).sort((a, b) => String(a.kelas_nama || '').localeCompare(String(b.kelas_nama || ''))
          || String(a.nama).localeCompare(String(b.nama)));
        const filteredStudents = studentId
          ? (byStudent.has(String(studentId)) ? students.filter(item => id(item.siswa_id) === studentId) : [])
          : students;
        total.total = total.H + total.S + total.I + total.A + total.B;
        return {
          selectedTa, rows, students: filteredStudents,
          perStudent: filteredStudents.map(item => ({
            siswa_id: item.siswa_id, nama: item.nama, kelas_nama: item.kelas_nama,
            H: item.H, S: item.S, I: item.I, A: item.A, B: item.B, sesi: item.sesi
          })),
          total, classes: classes.rows, subjects: subjects.rows, sessions: sessions.rows,
          studentList: studentList.rows, mapelSummary: [...bySubject.values()].sort((a, b) => a.nama.localeCompare(b.nama))
        };
      });
      return json(res, 200, {
        ok: true, mode, dari: from, sampai: through, ta: result.selectedTa,
        rows: result.rows.slice(0, 600), per_siswa: result.perStudent, siswa: result.students,
        jumlah_baris_asli: result.rows.length,
        total: result.total, jumlah: result.rows.length,
        kelas: result.classes, kelas_list: result.classes, mapel: result.subjects, mapel_list: result.subjects,
        siswa_list: result.studentList, mapel_ringkas: result.mapelSummary,
        status_list: ['H', 'S', 'I', 'A', 'B'].map(key => ({
          key, label: ({ H: 'Hadir', S: 'Sakit', I: 'Izin', A: 'Alpha', B: 'Bolos' })[key]
        })),
        sesi_list: result.sessions
      });
    } catch (error) { return sendError(res, error); }
  });

  async function canManageStudentSession(context, row, date, changed) {
    if (await attendance.classManager(context.user, row, date, changed)) return true;
    return false;
  }
  async function checkSessionWrite(context, row, date, changed) {
    if (!await canManageStudentSession(context, row, date, changed)) {
      throw attendance.fail(403, 'Anda bukan guru pengampu / wali kelas pada slot jadwal ini.');
    }
  }
  registerPost('/api/absensi-siswa/sesi', async (req, res) => {
    const context = await authorized(req, res, [
      { feature: 'absensi_siswa', action: 'write' },
      { feature: 'guru_pengganti', action: 'write' }
    ]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await inTenant(context, async () => {
        const date = routeDate(body, getToday());
        const row = await attendance.schedule(id(body.jadwal_id));
        if (!row) throw attendance.fail(404, 'Slot jadwal tidak ditemukan.');
        const change = await attendance.effectiveTeacher(row, date);
        await checkSessionWrite(context, row, date, change);
        if (date !== getToday() || Number(row.hari) !== attendance.dayOf(date)) throw attendance.fail(403, 'Sesi presensi hanya dapat dibuat pada hari jadwal berlangsung.');
        const cfg = await attendance.config();
        await ensureKbmActive([id(row.id)], date);
        const group = await attendance.groupedSlots(row, date, cfg);
        const window = await attendance.windowFor(row, date, cfg, group);
        if (window.terkunci) throw attendance.fail(403, `Sesi presensi sudah DITUTUP — ${window.alasan}`, { terkunci: true });
        if (!await checkinSatisfied(context, row, date, group, change)) throw attendance.fail(403, 'Lakukan Check-in Hadir pada Absensi Guru terlebih dahulu sebelum membuka presensi siswa.');
            const tenantCode = clean(context.tenant.kode || '');
        const session = await attendance.sessionForSlot(group[0], date, context.user, tenantCode);
        const detail = await getSessionDetail(session, true);
        return { detail, session };
      });
      const qrData = await qrForSession(req, result.session.token);
      return json(res, 200, { ok: true, ...result.detail, qr: qrData,
        bisa_simpan: result.detail.window.terbuka });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/absensi-siswa/sesi', async (req, res, query) => {
    const context = await authorized(req, res, 'absensi_siswa', 'view');
    if (!context) return;
    try {
      const result = await inTenant(context, async () => {
        let session = null;
        if (query.token) session = (await postgres.query('SELECT * FROM absensi_sesi WHERE token=$1', [String(query.token)])).rows[0] || null;
        else if (query.id) session = await attendance.getSessionById(id(query.id));
        else if (query.jadwal_id) {
          const date = isoDate(query.tanggal) ? query.tanggal : getToday();
          const row = await attendance.schedule(id(query.jadwal_id));
          if (row) session = (await postgres.query('SELECT * FROM absensi_sesi WHERE jadwal_id=$1 AND tanggal=$2', [id(row.id), date])).rows[0] || null;
        }
        if (!session) throw attendance.fail(404, 'Sesi presensi belum dibuat untuk slot ini.');
        const row = await attendance.schedule(session.jadwal_id);
        if (!row) throw attendance.fail(404, 'Slot jadwal tidak ditemukan.');
        const change = await attendance.effectiveTeacher(row, session.tanggal);
        if (!await canManageStudentSession(context, row, session.tanggal, change)) throw attendance.fail(403, 'Anda tidak berhak membuka sesi presensi kelas ini.');
        const cfg = await attendance.config();
        const group = await attendance.groupedSlots(row, session.tanggal, cfg);
        await ensureKbmActive(group.map(slot => id(slot.id)), session.tanggal);
        if (!await checkinSatisfied(context, row, session.tanggal, group, change)) throw attendance.fail(403, 'Lakukan Check-in Hadir pada Absensi Guru terlebih dahulu sebelum membuka presensi siswa.');
        return { session, row, detail: await getSessionDetail(session, true) };
      });
      const qrData = await qrForSession(req, result.session.token);
      return json(res, 200, { ok: true, ...result.detail, qr: qrData,
        bisa_simpan: result.detail.window.terbuka });
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/absensi-siswa/simpan', async (req, res) => {
    const context = await authorized(req, res, [
      { feature: 'absensi_siswa', action: 'write' },
      { feature: 'guru_pengganti', action: 'write' }
    ]);
    if (!context) return;
    const body = await readBody(req);
    try {
      const result = await inTenant(context, async () => {
        let session = await attendance.getSessionById(id(body.sesi_id));
        if (!session) throw attendance.fail(404, 'Sesi presensi tidak ditemukan.');
        const row = await attendance.schedule(session.jadwal_id);
        if (!row) throw attendance.fail(404, 'Slot jadwal tidak ditemukan.');
        const change = await attendance.effectiveTeacher(row, session.tanggal);
        await checkSessionWrite(context, row, session.tanggal, change);
        const cfg = await attendance.config();
        const group = await attendance.groupedSlots(row, session.tanggal, cfg);
        await ensureKbmActive(group.map(slot => id(slot.id)), session.tanggal);
        if (!await checkinSatisfied(context, row, session.tanggal, group, change)) throw attendance.fail(403, 'Lakukan Check-in Hadir pada Absensi Guru terlebih dahulu sebelum mengisi presensi siswa.');
        const detail = await getSessionDetail(session, true);
        if (!detail.window.terbuka) throw attendance.fail(403, detail.window.keterangan || 'Sesi presensi sudah ditutup — data tidak dapat diubah lagi.', { terkunci: true });
        const resultSaved = await attendance.saveStudentAttendance({
          session, items: body.items, user: context.user, pencatat: context.user.nama,
          pencatatRole: clean(context.user.role), ip: ipOf ? ipOf(req) : ''
        });
        if (change && change.jenis === 'penugasan' && id(change.ke_guru) === id(context.user.id)) {
          const allAssigned = await Promise.all(group.map(async slot => {
            const assignment = await attendance.effectiveTeacher(slot, session.tanggal);
            return assignment && assignment.jenis === 'penugasan' && id(assignment.ke_guru) === id(context.user.id);
          }));
          const complete = await attendance.workflow(row.id, session.tanggal);
          if (allAssigned.every(Boolean) && complete.absensi_siswa.lengkap) {
            const time = attendance.now();
            const validasi = JSON.stringify({ sumber: 'penugasan_absensi_siswa', jadwal_ids: group.map(slot => id(slot.id)) });
            await postgres.transaction(async () => {
              for (const slot of group) {
                await postgres.query(
                  `INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,catatan,waktu_submit,ip,validasi,created_at,updated_at)
                   VALUES($1,$2,$3,$4,'hadir','','',$5,$6,$7,$5,$5) ON CONFLICT(jadwal_id,tanggal) DO NOTHING`,
                  [id(slot.id), session.tanggal, id(context.user.id), id(slot.ta_id) || id(row.ta_id) || null,
                    time, ipOf ? ipOf(req) : '', validasi]
                );
              }
            });
          }
        }
        return { resultSaved, detail, session };
      });
      await writeAudit(context, 'UBAH', 'absensi_siswa',
        `Presensi ${result.detail.mapel.nama} ${result.detail.kelas.map(item => item.nama).join(', ')} (${result.session.tanggal}): ${result.resultSaved.tersimpan} siswa`, req);
      return json(res, 200, { ok: true, ...result.resultSaved, pesan: `Presensi tersimpan (${result.resultSaved.tersimpan} siswa).` });
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/public/presensi/:token', async (req, res, query, params) => {
    try {
      const tokenContext = await inPublicToken(req, clean(params && params.token));
      if (!tokenContext) return fail(res, 404, 'Tautan presensi tidak ditemukan atau sudah tidak berlaku.');
      const result = await postgres.withSchema(tokenContext.schema, async () => {
        const cfg = await attendance.config();
        if (!cfg.siswaAktif) throw attendance.fail(403, 'Pengisian presensi oleh ketua kelas sedang dinonaktifkan sekolah.');
        const session = tokenContext.session;
        await ensureKbmActive([id(session.jadwal_id)], session.tanggal);
        return getSessionDetail(session, false);
      });
      return json(res, 200, { ok: true, ...result, bisa_simpan: result.window.terbuka });
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/public/presensi/:token', async (req, res, query, params) => {
    try {
      const tokenContext = await inPublicToken(req, clean(params && params.token));
      if (!tokenContext) return fail(res, 404, 'Tautan presensi tidak ditemukan atau sudah tidak berlaku.');
      const body = await readBody(req);
      const result = await postgres.withSchema(tokenContext.schema, () => postgres.transaction(async () => {
        const locked = await postgres.query('SELECT * FROM absensi_sesi WHERE id=$1 AND token=$2 FOR UPDATE',
          [id(tokenContext.session.id), clean(params && params.token)]);
        if (!locked.rows[0]) throw attendance.fail(404, 'Tautan presensi tidak ditemukan atau sudah tidak berlaku.');
        const cfg = await attendance.config();
        if (!cfg.siswaAktif) throw attendance.fail(403, 'Pengisian presensi oleh ketua kelas sedang dinonaktifkan sekolah.');
        const session = locked.rows[0];
        await ensureKbmActive([id(session.jadwal_id)], session.tanggal);
        const detail = await getSessionDetail(session, false);
        if (!detail.window.terbuka) throw attendance.fail(403,
          `Presensi hanya dapat diisi pada jam pelajaran berlangsung (${detail.window.buka}–${detail.window.tutup}).`,
          detail.window.nonaktif ? { terkunci: true } : undefined);
        const name = clean(body.pencatat);
        if (name.length < 3) throw attendance.fail(400, 'Nama pencatat wajib diisi (minimal 3 karakter).');
        const normalize = value => clean(value).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
        const requested = normalize(name);
        const matchingStudent = detail.siswa.find(student => {
          const stored = normalize(student.nama);
          return stored === requested || (requested.length >= 3 && (stored.includes(requested) || requested.includes(stored)));
        });
        if (!matchingStudent) throw attendance.fail(400,
          `Nama "${name}" tidak terdaftar pada kelas ${detail.kelas.map(item => item.nama).join(', ')}. Tuliskan nama lengkap Anda sebagai pencatat.`);
        const existing = await postgres.query(
          'SELECT id FROM absensi_pencatat WHERE sesi_id=$1 AND siswa_id=$2 LIMIT 1',
          [id(session.id), id(matchingStudent.id)]
        );
        if (existing.rowCount) throw attendance.fail(409,
          `Presensi sesi ini sudah pernah Anda isi (${name}). Satu siswa hanya dapat mengisi satu kali per sesi mata pelajaran. Bila perlu koreksi, hubungi guru mata pelajaran.`,
          { sudah_mengisi: true });
        const saved = await attendance.saveStudentAttendance({
          session, items: body.items, user: null, pencatat: name, pencatatRole: 'ketua_kelas',
          ip: ipOf ? ipOf(req) : '', publicSubmission: true
        });
        const classNames = detail.kelas.map(item => item.nama).join(', ');
        await postgres.query(
          `INSERT INTO absensi_pencatat(sesi_id,jadwal_id,tanggal,siswa_id,nama,kelas,role,jumlah,ip,created_at)
           VALUES($1,$2,$3,$4,$5,$6,'ketua_kelas',$7,$8,$9)`,
          [id(session.id), id(session.jadwal_id), session.tanggal, id(matchingStudent.id),
            name, classNames, saved.tersimpan, ipOf ? ipOf(req) : '', attendance.now()]
        );
        return { saved, name, classNames, student: matchingStudent, detail, session };
      }));
      await audit(tokenContext.tenantId, null, 'PRESENSI', 'absensi_siswa',
        `Presensi publik ${result.detail.mapel.nama} ${result.classNames} (${result.session.tanggal}): ${result.saved.tersimpan} siswa — diisi oleh ${result.name}`,
        ipOf ? ipOf(req) : '');
      return json(res, 200, { ...result.saved, ok: true,
        pencatat_info: { nama: result.name, kelas: result.classNames, role: 'ketua_kelas',
          siswa_id: id(result.student.id), jumlah: result.saved.tersimpan },
        pesan: `Presensi tersimpan (${result.saved.tersimpan} siswa). Terima kasih, ${result.name}.` });
    } catch (error) { return sendError(res, error); }
  });
};
