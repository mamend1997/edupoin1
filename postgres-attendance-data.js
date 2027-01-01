'use strict';

const crypto = require('node:crypto');
const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function createPostgresAttendanceData(postgres, options = {}) {
  if (!postgres || typeof postgres.query !== 'function' || typeof postgres.withSchema !== 'function') {
    throw new TypeError('Adapter PostgreSQL wajib menyediakan query() dan withSchema().');
  }
  const clockNow = typeof options.now === 'function' ? options.now : () => new Date();
  const now = () => {
    const parts = zonedParts(clockNow());
    return `${parts.date} ${parts.time}`;
  };
  const today = typeof options.today === 'function' ? options.today : () => zonedParts(clockNow()).date;
  const timeZone = options.timeZone || 'Asia/Jakarta';
  const settingsDefaults = {
    jadwal_hari: '[1,2,3,4,5,6]', jadwal_sesi: '',
    absensi_buka_menit: '15', absensi_toleransi_tutup: '0',
    absensi_jurnal_min: '15', absensi_foto_wajib: '1',
    absensi_siswa_aktif: '1', absensi_auto_alpha: '1',
    absensi_auto_poin: '1', absensi_poin_alfa: '5', absensi_poin_bolos: '10',
    upload_max_kb: '2048', ta_aktif: ''
  };
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const num = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const fail = (statusCode, message, detail) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    if (detail) Object.assign(error, detail);
    return error;
  };
  const inSchema = (schema, fn) => postgres.withSchema(schema, fn);

  function zonedParts(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return { date: '', time: '' };
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const get = type => (parts.find(part => part.type === type) || {}).value || '';
    return {
      date: `${get('year')}-${get('month')}-${get('day')}`,
      time: `${get('hour')}:${get('minute')}:${get('second')}`
    };
  }
  const minuteOf = value => {
    const match = /^(\d{1,2}):(\d{2})/.exec(clean(value));
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const dateLabel = value => {
    const date = clean(value);
    if (!isoValid(date)) return date;
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric'
    }).format(new Date(`${date}T00:00:00.000Z`));
  };
  const minuteLabel = value => `${String(Math.floor(Math.max(0, value) / 60) % 24).padStart(2, '0')}:${String(Math.max(0, value) % 60).padStart(2, '0')}`;
  const dayOf = date => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(date));
    return match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay() : -1;
  };
  function parseJson(value, fallback) {
    if (value && typeof value === 'object') return value;
    try { return value ? JSON.parse(String(value)) : fallback; } catch (_) { return fallback; }
  }
  const kelasIdsOf = row => {
    const raw = row && row.kelas_ids;
    const values = Array.isArray(raw) ? raw : parseJson(raw, null);
    return [...new Set((Array.isArray(values) ? values : clean(raw).split(','))
      .map(Number).filter(value => Number.isSafeInteger(value) && value > 0))];
  };
  const isoValid = value => /^\d{4}-\d{2}-\d{2}$/.test(clean(value));

  async function settings() {
    const result = await postgres.query('SELECT key,value FROM settings');
    return { ...settingsDefaults, ...Object.fromEntries(result.rows.map(row => [row.key, row.value])) };
  }
  async function resolveTa(requested = null) {
    if (num(requested)) {
      const requestedRow = await postgres.query('SELECT id FROM tahun_ajaran WHERE id=$1', [num(requested)]);
      if (requestedRow.rowCount) return num(requestedRow.rows[0].id);
    }
    const values = await settings();
    if (num(values.ta_aktif)) {
      const settingRow = await postgres.query('SELECT id FROM tahun_ajaran WHERE id=$1', [num(values.ta_aktif)]);
      if (settingRow.rowCount) return num(settingRow.rows[0].id);
    }
    const active = await postgres.query('SELECT id FROM tahun_ajaran ORDER BY CASE WHEN aktif=1 THEN 0 ELSE 1 END,id DESC LIMIT 1');
    return active.rowCount ? num(active.rows[0].id) : 0;
  }
  async function config() {
    const values = await settings();
    const normalizeSessions = raw => (Array.isArray(raw) ? raw : []).map((item, index) => ({
      idx: Number(item.idx) || index + 1, no: Number(item.no) || index + 1,
      label: clean(item.label) || `Jam ke-${index + 1}`, mulai: clean(item.mulai),
      selesai: clean(item.selesai), istirahat: item.istirahat === true || Number(item.istirahat) === 1
    }));
    const sessions = normalizeSessions(parseJson(values.jadwal_sesi, []));
    const rawByDay = parseJson(values.jadwal_sesi_hari, {});
    const sessionsByDay = {};
    for (const [day, list] of Object.entries(rawByDay && typeof rawByDay === 'object' ? rawByDay : {})) {
      sessionsByDay[day] = normalizeSessions(list);
    }
    return {
      values, sessions, sessionsByDay,
      days: parseJson(values.jadwal_hari, [1, 2, 3, 4, 5, 6]).map(Number),
      bukaMenit: clamp(values.absensi_buka_menit, 0, 240, 15),
      toleransiTutup: clamp(values.absensi_toleransi_tutup, 0, 60, 0),
      jurnalMin: clamp(values.absensi_jurnal_min, 0, 500, 15),
      fotoWajib: String(values.absensi_foto_wajib) !== '0',
      siswaAktif: String(values.absensi_siswa_aktif) !== '0',
      autoAlpha: String(values.absensi_auto_alpha) !== '0'
    };
  }
  function clamp(value, min, max, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  }
  function sessionsForDay(day, cfg) {
    const specific = cfg.sessionsByDay && cfg.sessionsByDay[String(Number(day))];
    return Array.isArray(specific) && specific.length ? specific : cfg.sessions;
  }
  function sessionFor(row, cfg) {
    return sessionsForDay(row.hari, cfg).find(item => Number(item.idx) === Number(row.sesi)) || null;
  }
  async function calendarNonactive(date) {
    try {
      const result = await postgres.query(
        'SELECT id,kategori,judul,keterangan,nonaktif FROM kalender_akademik WHERE tanggal=$1 AND nonaktif=1 LIMIT 1', [date]
      );
      return result.rows[0] || null;
    } catch (error) {
      if (error.code === '42P01') return null;
      throw error;
    }
  }
  async function windowFor(row, date, cfg, grouped = null) {
    const sessions = (grouped || [row]).slice().sort((a, b) => Number(a.sesi) - Number(b.sesi));
    const first = sessionFor(sessions[0], cfg);
    const last = sessionFor(sessions[sessions.length - 1], cfg);
    if (!first || !last || minuteOf(first.mulai) === null || minuteOf(last.selesai) === null) {
      return { aktif: false, terkunci: true, alasan: 'Sesi jam pelajaran tidak ditemukan pada pengaturan jadwal.', sesi: first };
    }
    const currentDate = today();
    const current = zonedParts(clockNow()).time;
    const nowMinute = minuteOf(current);
    const buka = minuteOf(first.mulai) - cfg.bukaMenit;
    const tutup = minuteOf(last.selesai) + cfg.toleransiTutup;
    const calendar = await calendarNonactive(date);
    const hariIni = date === currentDate;
    const hariOk = dayOf(date) === Number(sessions[0].hari);
    let alasan = '';
    if (calendar) alasan = 'KBM tidak berlaku pada tanggal ini.';
    else if (!hariIni) alasan = 'Absensi hanya dapat dilakukan pada hari pelajaran tersebut berlangsung.';
    else if (!hariOk) alasan = 'Jadwal ini bukan untuk hari pelajaran tersebut.';
    else if (nowMinute < buka) alasan = `Absensi dibuka mulai ${minuteLabel(buka)}.`;
    else if (nowMinute > tutup) alasan = `Sesi absensi sudah DITUTUP — jam pelajaran ${first.mulai}–${last.selesai} telah berakhir.`;
    return {
      aktif: !alasan, terkunci: !hariIni || !hariOk || nowMinute > tutup || !!calendar,
      alasan, hariIni, hariOk, buka: minuteLabel(buka), tutup: minuteLabel(tutup),
      selesai: last.selesai, sekarang: current, sesi: first, sesi_akhir: last,
      kalender: calendar
    };
  }
  async function schedule(id) {
    const result = await postgres.query(
      `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
       FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=j.guru_id WHERE j.id=$1`,
      [num(id)]
    );
    return result.rows[0] || null;
  }
  async function schedulesForDate(date, taId = null) {
    const values = [dayOf(date)];
    let where = 'j.hari=$1';
    if (num(taId)) { values.push(num(taId)); where += ` AND j.ta_id=$${values.length}`; }
    const result = await postgres.query(
      `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
       FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=j.guru_id
       WHERE ${where} ORDER BY j.sesi,j.id`, values
    );
    return result.rows;
  }
  async function effectiveTeacher(row, date) {
    const changed = await postgres.query(
      `SELECT * FROM jadwal_tukar WHERE jadwal_id=$1 AND tanggal=$2 AND status='diterima'
       ORDER BY CASE WHEN jenis='penugasan' THEN 0 ELSE 1 END,id DESC LIMIT 1`,
      [num(row.id), date]
    );
    return changed.rows[0] || null;
  }
  async function groupedSlots(row, date, cfg) {
    const all = await schedulesForDate(date, row.ta_id);
    const classes = kelasIdsOf(row).sort((a, b) => a - b).join(',');
    const match = candidate => Number(candidate.mapel_id) === Number(row.mapel_id)
      && Number(candidate.guru_id) === Number(row.guru_id)
      && kelasIdsOf(candidate).sort((a, b) => a - b).join(',') === classes;
    const candidates = all.filter(match).sort((a, b) => Number(a.sesi) - Number(b.sesi));
    const selected = candidates.findIndex(candidate => Number(candidate.id) === Number(row.id));
    if (selected < 0) return [row];
    const valid = candidates.filter(candidate => sessionFor(candidate, cfg));
    const byIndex = new Map(valid.map(candidate => [Number(sessionFor(candidate, cfg).no), candidate]));
    let first = Number(sessionFor(row, cfg)?.no) || 0;
    let last = first;
    const canJoin = (left, right) => {
        const a = sessionFor(byIndex.get(left) || {}, cfg);
        const b = sessionFor(byIndex.get(right) || {}, cfg);
      return a && b && minuteOf(b.mulai) - minuteOf(a.selesai) <= 30;
    };
    while (byIndex.has(first - 1) && canJoin(first - 1, first)) first--;
    while (byIndex.has(last + 1) && canJoin(last, last + 1)) last++;
    return Array.from({ length: last - first + 1 }, (_, index) => byIndex.get(first + index)).filter(Boolean);
  }
  async function teacherAttendance(jadwalId, date) {
    const result = await postgres.query('SELECT * FROM absensi_guru WHERE jadwal_id=$1 AND tanggal=$2', [num(jadwalId), date]);
    return result.rows[0] || null;
  }
  async function getSessionById(id) {
    const result = await postgres.query('SELECT * FROM absensi_sesi WHERE id=$1', [num(id)]);
    return result.rows[0] || null;
  }
  async function sessionForSlot(row, date, user, tenantCode = '') {
    const found = await postgres.query('SELECT * FROM absensi_sesi WHERE jadwal_id=$1 AND tanggal=$2', [num(row.id), date]);
    if (found.rows[0]) return found.rows[0];
    const changed = await effectiveTeacher(row, date);
    const token = `${clean(tenantCode)}.ps.${crypto.randomBytes(9).toString('hex')}`;
    const result = await postgres.query(
      `INSERT INTO absensi_sesi(jadwal_id,tanggal,token,ta_id,mapel_id,guru_id,kelas_ids,pencatat,pencatat_role,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,'','',$8,$9,$9)
       ON CONFLICT(jadwal_id,tanggal) DO UPDATE SET updated_at=EXCLUDED.updated_at RETURNING *`,
      [num(row.id), date, token, num(row.ta_id) || null,
        changed && num(changed.mapel_id) ? num(changed.mapel_id) : num(row.mapel_id) || null,
        changed ? num(changed.ke_guru) : num(row.guru_id) || null, JSON.stringify(kelasIdsOf(row)),
        user ? num(user.id) || null : null, now()]
    );
    return result.rows[0];
  }
  async function studentsForClasses(ids) {
    if (!ids.length) return [];
    const result = await postgres.query(
      `SELECT DISTINCT ON (s.id) s.id,s.nama,s.nis,s.nisn,COALESCE(sc.kelas_id,s.kelas_id) AS kelas_id,k.nama AS kelas_nama
       FROM siswa s LEFT JOIN siswa_kelas sc ON sc.siswa_id=s.id
       LEFT JOIN kelas k ON k.id=COALESCE(sc.kelas_id,s.kelas_id)
       WHERE s.status='aktif' AND COALESCE(sc.kelas_id,s.kelas_id)=ANY($1::bigint[])
       ORDER BY s.id,COALESCE(sc.kelas_id,s.kelas_id)`, [ids]
    );
    return result.rows;
  }
  async function attendanceRows(sessionId) {
    const result = await postgres.query('SELECT * FROM absensi_siswa WHERE sesi_id=$1 ORDER BY id', [num(sessionId)]);
    return result.rows;
  }
  async function auditAttendance({ tenantId, user, action, module, description, ip }) {
    if (typeof options.audit !== 'function') return;
    await options.audit(tenantId, user, action, module, description, ip || '');
  }
  async function studentSessionDetail(session, auth = false) {
    const row = await schedule(session.jadwal_id);
    if (!row) throw fail(404, 'Slot jadwal tidak ditemukan.');
    const cfg = await config();
    const group = await groupedSlots(row, session.tanggal, cfg);
    const ids = kelasIdsOf(session);
    const students = await studentsForClasses(ids);
    const attendance = await attendanceRows(session.id);
    const byStudent = new Map(attendance.map(item => [num(item.siswa_id), item]));
    const currentWindow = await windowFor(row, session.tanggal, cfg, group);
    const classes = ids.length ? (await postgres.query('SELECT id,nama,tingkat FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id', [ids])).rows : [];
    const changed = await effectiveTeacher(row, session.tanggal);
    const teacherId = changed ? num(changed.ke_guru) : num(session.guru_id) || num(row.guru_id);
    const teacher = (await postgres.query('SELECT id,nama,nip FROM users WHERE id=$1', [teacherId])).rows[0] || {};
    const mapel = (await postgres.query('SELECT id,nama,kode FROM mapel WHERE id=$1', [num(session.mapel_id) || num(row.mapel_id)])).rows[0] || {};
    const pencatat = (await postgres.query(
      'SELECT * FROM absensi_pencatat WHERE sesi_id=$1 ORDER BY id DESC LIMIT 1', [num(session.id)]
    )).rows[0] || null;
    const total = students.length;
    const filled = attendance.length;
    const rangeStart = sessionFor(group[0], cfg);
    const rangeEnd = sessionFor(group[group.length - 1], cfg);
    const closed = currentWindow.terkunci;
    const detail = {
      sesi: {
        id: num(session.id), token: session.token, tanggal: session.tanggal,
        jadwal_id: num(session.jadwal_id), group_ids: group.map(item => num(item.id)),
        pencatat: pencatat ? pencatat.nama : clean(session.pencatat),
        pencatat_role: pencatat ? pencatat.role : clean(session.pencatat_role),
        updated_at: session.updated_at || session.created_at || ''
      },
      pencatat_info: pencatat ? {
        nama: pencatat.nama || '', kelas: pencatat.kelas || '', role: pencatat.role || 'ketua_kelas',
        siswa_id: num(pencatat.siswa_id) || null, jumlah: num(pencatat.jumlah), at: pencatat.created_at || ''
      } : null,
      jadwal: {
        hari: num(row.hari), hari_label: DAY_NAMES[num(row.hari)] || '',
        sesi: num(group[0].sesi), label_sesi: group.length > 1
          ? `Jam ke-${num(rangeStart && rangeStart.no)}–${num(rangeEnd && rangeEnd.no)}`
          : clean(rangeStart && rangeStart.label),
        group_ids: group.map(item => num(item.id)),
        jam: rangeStart && rangeEnd ? `${rangeStart.mulai}–${rangeEnd.selesai}` : '', ruang: row.ruang || ''
      },
      mapel, guru: teacher, kelas: classes, tanggal: session.tanggal,
      tanggal_label: dateLabel(session.tanggal),
      siswa: students.map((student, index) => {
        const value = byStudent.get(num(student.id));
        return { ...student, no: index + 1, status: value ? value.status : 'H',
          keterangan: value ? value.keterangan || '' : '', terisi: !!value };
      }),
      status_list: ['H', 'S', 'I', 'A', 'B'].map(key => ({ key, label: ({ H: 'Hadir', S: 'Sakit', I: 'Izin', A: 'Alpha', B: 'Bolos' })[key] })),
      window: {
        terbuka: currentWindow.aktif, hari_ok: currentWindow.hariOk, hari_ini: currentWindow.hariIni,
        lewat: closed && currentWindow.hariIni, buka: currentWindow.buka, tutup: currentWindow.tutup,
        selesai: currentWindow.selesai, terkunci: closed, nonaktif: !!currentWindow.kalender,
        sekarang: currentWindow.sekarang, kalender: currentWindow.kalender,
        keterangan: currentWindow.alasan || ''
      },
      siswa_aktif: cfg.siswaAktif, terisi: filled, total, auth: !!auth
    };
    detail.kbm_libur = !!currentWindow.kalender;
    const settingValues = await settings();
    detail.sekolah = { nama: settingValues.sekolah_nama || '', alamat: settingValues.sekolah_alamat || '', logo: settingValues.logo || '' };
    detail.app_nama = settingValues.app_nama || '';
    return detail;
  }
  async function classManager(user, row, date, changed = null) {
    const roles = parseRoles(user);
    const effectiveId = changed ? num(changed.ke_guru) : num(row.guru_id);
    if (effectiveId === num(user.id) || roles.includes('admin')) return true;
    if (roles.some(role => ['wakasek_kurikulum', 'kesiswaan', 'kepala_sekolah'].includes(role))) return false;
    if (!changed && num(row.mapel_id)) {
      const taught = await postgres.query('SELECT 1 FROM guru_mapel WHERE mapel_id=$1 AND guru_id=$2 LIMIT 1', [num(row.mapel_id), num(user.id)]);
      if (taught.rowCount) return true;
    }
    if (roles.includes('wali_kelas') && kelasIdsOf(row).length) {
      const result = await postgres.query('SELECT 1 FROM kelas WHERE id=ANY($1::bigint[]) AND wali_id=$2 LIMIT 1', [kelasIdsOf(row), num(user.id)]);
      if (result.rowCount) return true;
    }
    return false;
  }
  function parseRoles(user) {
    const roles = parseJson(user && user.roles, []);
    return [...new Set([clean(user && user.role), ...(Array.isArray(roles) ? roles : [])].filter(Boolean))];
  }
  async function checkinHadir(user, row, date, group) {
    const changed = await effectiveTeacher(row, date);
    const owner = changed ? num(changed.ke_guru) : num(row.guru_id);
    if (parseRoles(user).includes('admin')) return true;
    const ids = group.map(item => num(item.id));
    const records = await postgres.query(
      `SELECT jadwal_id,guru_id,status FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])`,
      [date, ids]
    );
    const map = new Map(records.rows.map(item => [num(item.jadwal_id), item]));
    return owner === num(user.id) && group.every(item => {
      const record = map.get(num(item.id));
      return record && record.status === 'hadir' && num(record.guru_id) === num(user.id);
    });
  }
  async function workflow(jadwalId, date) {
    const row = await schedule(jadwalId);
    if (!row) throw fail(404, 'Slot jadwal tidak ditemukan.');
    const cfg = await config();
    const group = await groupedSlots(row, date, cfg);
    const records = await postgres.query(
      'SELECT * FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, group.map(item => num(item.id))]
    );
    const record = records.rows.find(item => num(item.jadwal_id) === num(jadwalId)) || null;
    const students = await studentsForClasses(kelasIdsOf(row));
    const sessionIds = (await postgres.query(
      'SELECT id,jadwal_id FROM absensi_sesi WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])',
      [date, group.map(item => num(item.id))]
    )).rows;
    const session = sessionIds.find(item => num(item.jadwal_id) === num(group[0].id)) || sessionIds[0] || null;
    const count = session ? num((await postgres.query('SELECT COUNT(*) AS count FROM absensi_siswa WHERE sesi_id=$1', [num(session.id)])).rows[0].count) : 0;
    const journalText = clean(record && record.materi);
    const journalComplete = record && record.status !== 'hadir' ? true : journalText.length >= Math.max(4, cfg.jurnalMin);
    const attendanceComplete = !!session && students.length > 0 && count >= students.length;
    return {
      ada: !!record, status: record ? record.status : '',
      absensi_siswa: { sesi_id: session ? num(session.id) : null, total: students.length, terisi: count, lengkap: attendanceComplete, sebagian: count > 0 && count < students.length },
      jurnal: { teks: journalText, lengkap: journalComplete, min: cfg.jurnalMin },
      foto: { wajib: cfg.fotoWajib, ada: !!(record && record.foto_url) },
      perlu_absensi_siswa: !!record && record.status === 'hadir',
      selesai: !!record && record.status === 'hadir'
        ? (!cfg.fotoWajib || !!record.foto_url) && journalComplete && attendanceComplete : !!record
    };
  }

  async function autoAlpha(date = today()) {
    const targetDate = clean(date).slice(0, 10);
    if (targetDate !== today()) return { dibuat: 0, tgl: targetDate };
    const cfg = await config();
    if (!cfg.autoAlpha) return { dibuat: 0, tgl: targetDate, nonaktif: true };
    if (await calendarNonactive(targetDate)) return { dibuat: 0, tgl: targetDate, libur: true };
    const taId = await resolveTa(cfg.values.ta_aktif);
    const slots = await schedulesForDate(targetDate, taId || null);
    let created = 0, lowered = 0;
    await postgres.transaction(async () => {
      for (const row of slots) {
        const group = await groupedSlots(row, targetDate, cfg);
        const w = await windowFor(row, targetDate, cfg, group);
        if (!w.hariOk || !w.sesi || minuteOf(zonedParts(clockNow()).time) <= minuteOf(w.tutup)) continue;
        const disabled = await postgres.query(
          'SELECT 1 FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1',
          [targetDate, group.map(item => num(item.id))]
        );
        if (disabled.rowCount) continue;
        const existing = await postgres.query(
          'SELECT * FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])',
          [targetDate, group.map(item => num(item.id))]
        );
        if (existing.rowCount) {
          for (const record of existing.rows) {
            if (record.status !== 'hadir') continue;
            const flow = await workflow(record.jadwal_id, targetDate);
            if (flow.selesai) continue;
            const missing = [];
            if (!flow.absensi_siswa.lengkap) missing.push('absensi siswa belum lengkap');
            if (!flow.jurnal.lengkap) missing.push('jurnal mengajar belum lengkap');
            if (flow.foto.wajib && !flow.foto.ada) missing.push('foto bukti belum diunggah');
            await postgres.query(
              `UPDATE absensi_guru SET status='alpha',catatan=$1,validasi=$2,updated_at=$3 WHERE id=$4`,
              [`Otomatis ALFA — ${missing.join(', ')}`, JSON.stringify({
                auto: true, group_ids: group.map(item => num(item.id)),
                alasan: missing.join(', '), jendela: w.tutup
              }), now(), num(record.id)]
            );
            lowered++;
          }
          continue;
        }
        for (const slot of group) {
          const change = await effectiveTeacher(slot, targetDate);
          const teacherId = change ? num(change.ke_guru) : num(slot.guru_id);
          const result = await postgres.query(
            `INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,catatan,foto_url,foto_id,waktu_submit,ip,validasi,created_at,updated_at)
             VALUES($1,$2,$3,$4,'alpha','','Otomatis ALFA — guru tidak melakukan check-in hingga jam pelajaran berakhir',NULL,NULL,$5,'sistem',$6,$5,$5)
             ON CONFLICT(jadwal_id,tanggal) DO NOTHING RETURNING id`,
            [num(slot.id), targetDate, teacherId, num(slot.ta_id) || taId || null, now(),
              JSON.stringify({ auto: true, group_ids: group.map(item => num(item.id)), alasan: 'Tidak ada check-in sampai jam pelajaran berakhir', jendela: w.tutup })]
          );
          created += result.rowCount;
        }
      }
    });
    return { dibuat: created, diturunkan: lowered, tgl: targetDate };
  }

  async function saveAttendancePoints(session, user, pencatat, role) {
    const cfg = await settings();
    if (String(cfg.absensi_auto_poin) === '0') {
      const students = await postgres.query('SELECT DISTINCT siswa_id FROM absensi_siswa WHERE sesi_id=$1', [num(session.id)]);
      if (!students.rowCount) return { dibuat: 0, diperbarui: 0, dihapus: 0 };
      const ids = students.rows.map(row => num(row.siswa_id)).filter(Boolean);
      const deleted = await postgres.query(
        "DELETE FROM kejadian WHERE sumber='absensi' AND tanggal=$1 AND siswa_id=ANY($2::bigint[])",
        [clean(session.tanggal), ids]
      );
      return { dibuat: 0, diperbarui: 0, dihapus: deleted.rowCount };
    }
    const present = await postgres.query(
      `SELECT a.*,s.nama AS siswa_nama,k.nama AS kelas_nama,COALESCE(se.mapel_id,j.mapel_id) AS mapel_id,
        COALESCE(se.ta_id,j.ta_id) AS ta_id,j.hari,j.sesi
       FROM absensi_siswa a LEFT JOIN siswa s ON s.id=a.siswa_id
       LEFT JOIN kelas k ON k.id=a.kelas_id LEFT JOIN absensi_sesi se ON se.id=a.sesi_id
       LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
       WHERE a.sesi_id=$1 ORDER BY a.id`, [num(session.id)]
    );
    const studentIds = [...new Set(present.rows.map(row => num(row.siswa_id)).filter(Boolean))];
    let made = 0, updated = 0, deleted = 0;
    for (const studentId of studentIds) {
      const rows = present.rows.filter(row => num(row.siswa_id) === studentId);
      const allDay = await postgres.query(
        `SELECT a.id,a.status,a.siswa_id,a.tanggal,a.kelas_id,a.jadwal_id,se.mapel_id AS sesi_mapel,j.mapel_id,j.ta_id,j.hari,j.sesi,k.nama AS kelas_nama
         FROM absensi_siswa a LEFT JOIN absensi_sesi se ON se.id=a.sesi_id LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
         LEFT JOIN kelas k ON k.id=a.kelas_id WHERE a.siswa_id=$1 AND a.tanggal=$2 ORDER BY a.id`,
        [studentId, clean(session.tanggal)]
      );
      const miss = allDay.rows.filter(row => ['A', 'B'].includes(row.status));
      const target = miss.find(row => row.status === 'B') || miss[0] || null;
      const existing = await postgres.query("SELECT * FROM kejadian WHERE sumber='absensi' AND siswa_id=$1 AND tanggal=$2 ORDER BY id", [studentId, clean(session.tanggal)]);
      if (!target) {
        if (existing.rowCount) {
          const removed = await postgres.query("DELETE FROM kejadian WHERE sumber='absensi' AND siswa_id=$1 AND tanggal=$2", [studentId, clean(session.tanggal)]);
          deleted += removed.rowCount;
        }
        continue;
      }
      const key = target.status === 'B' ? 'absensi_bolos' : 'absensi_alfa';
      const categoryResult = await postgres.query('SELECT id,nama,poin,aktif FROM kategori WHERE auto_key=$1 LIMIT 1', [key]);
      const category = categoryResult.rows[0];
      const weight = category ? num(category.poin) : num(target.status === 'B' ? cfg.absensi_poin_bolos : cfg.absensi_poin_alfa);
      if (category && !num(category.aktif)) continue;
      if (!category) continue;
      const mapel = (await postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(target.sesi_mapel) || num(target.mapel_id)])).rows[0] || {};
      const teacher = clean(pencatat) || 'Sistem';
      const label = target.status === 'B' ? 'Bolos' : 'Alpha';
      const description = `Otomatis dari Absensi ${mapel.nama || 'Mata Pelajaran'} tanggal ${dateLabel(session.tanggal)} - Status: ${label}`
        + (target.kelas_nama ? ` · Kelas ${target.kelas_nama}` : '') + ` · Pencatat: ${teacher}`;
      const existingRow = existing.rows.find(item => num(item.ref_id) === num(target.id)) || existing.rows[0];
      const hour = (await postgres.query('SELECT value FROM settings WHERE key=$1', ['jadwal_sesi'])).rows[0];
      const sessionList = parseJson(hour && hour.value, []);
      const slot = sessionList.find(item => Number(item.idx) === num(target.sesi)) || {};
      const time = clean(slot.mulai);
      const semester = Number(clean(session.tanggal).slice(5, 7)) >= 7 ? 'ganjil' : 'genap';
      if (existingRow) {
        await postgres.query(
          `UPDATE kejadian SET siswa_id=$1,kategori_id=$2,judul=$3,jenis='pelanggaran',poin=$4,tanggal=$5,jam=$6,
           keterangan=$7,ta_id=$8,semester=$9,oleh=$10,oleh_nama=$11,ref_id=$12 WHERE id=$13`,
          [studentId, num(category.id), `${label} — ${mapel.nama || 'Mata Pelajaran'}`, weight,
            clean(session.tanggal), time, description, num(target.ta_id) || num(session.ta_id) || null,
            semester, num(user && user.id) || null, teacher, num(target.id), num(existingRow.id)]
        );
        updated++;
      } else {
        await postgres.query(
          `INSERT INTO kejadian(siswa_id,kategori_id,judul,jenis,poin,tanggal,jam,keterangan,ta_id,semester,oleh,oleh_nama,created_at,sumber,ref_id)
           VALUES($1,$2,$3,'pelanggaran',$4,$5,$6,$7,$8,$9,$10,$11,$12,'absensi',$13)
           ON CONFLICT(sumber,ref_id) WHERE sumber IS NOT NULL AND ref_id IS NOT NULL DO UPDATE
           SET siswa_id=EXCLUDED.siswa_id,kategori_id=EXCLUDED.kategori_id,judul=EXCLUDED.judul,poin=EXCLUDED.poin,
             tanggal=EXCLUDED.tanggal,jam=EXCLUDED.jam,keterangan=EXCLUDED.keterangan,ta_id=EXCLUDED.ta_id,
             semester=EXCLUDED.semester,oleh=EXCLUDED.oleh,oleh_nama=EXCLUDED.oleh_nama`,
          [studentId, num(category.id), `${label} — ${mapel.nama || 'Mata Pelajaran'}`, weight,
            clean(session.tanggal), time, description, num(target.ta_id) || num(session.ta_id) || null,
            semester, num(user && user.id) || null, teacher, now(), num(target.id)]
        );
        made++;
      }
      if (existing.rowCount > 1) {
        await postgres.query("DELETE FROM kejadian WHERE sumber='absensi' AND siswa_id=$1 AND tanggal=$2 AND ref_id<>$3",
          [studentId, clean(session.tanggal), num(target.id)]);
      }
    }
    return { dibuat: made, diperbarui: updated, dihapus: deleted };
  }
  async function saveStudentAttendance({ session, items, user, pencatat, pencatatRole, ip, publicSubmission = false }) {
    const students = await studentsForClasses(kelasIdsOf(session));
    const validIds = new Set(students.map(item => num(item.id)));
    const list = Array.isArray(items) ? items : [];
    const statusSet = new Set(['H', 'S', 'I', 'A', 'B']);
    const wanted = list.filter(item => validIds.has(num(item && item.siswa_id)) && ['A', 'B'].includes(clean(item.status)));
    const ids = [...new Set(wanted.map(item => num(item.siswa_id)))];
    if (ids.length) {
      const conflict = await postgres.query(
        `SELECT a.siswa_id,s.nama,a.status,m.nama AS mapel FROM absensi_siswa a
         LEFT JOIN absensi_sesi se ON se.id=a.sesi_id LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
         LEFT JOIN mapel m ON m.id=COALESCE(se.mapel_id,j.mapel_id) LEFT JOIN siswa s ON s.id=a.siswa_id
         WHERE a.tanggal=$1 AND a.sesi_id<>$2 AND a.siswa_id=ANY($3::bigint[]) AND a.status IN ('A','B')
           AND COALESCE(se.mapel_id,j.mapel_id)<>$4 ORDER BY a.id`,
        [clean(session.tanggal), num(session.id), ids, num(session.mapel_id)]
      );
      const distinct = new Map();
      for (const row of conflict.rows) if (!distinct.has(num(row.siswa_id))) distinct.set(num(row.siswa_id), {
        siswa_id: num(row.siswa_id), nama: row.nama || `Siswa #${row.siswa_id}`, status: row.status, mapel: row.mapel || ''
      });
      if (distinct.size) {
        const error = fail(409, 'Siswa sudah tercatat Alfa atau Bolos pada mata pelajaran lain di tanggal yang sama.');
        error.duplikat_harian = [...distinct.values()];
        throw error;
      }
    }
    let saved = 0, skipped = 0;
    await postgres.transaction(async () => {
      await postgres.query('SELECT id FROM absensi_sesi WHERE id=$1 FOR UPDATE', [num(session.id)]);
      for (const item of list) {
        const studentId = num(item && item.siswa_id);
        if (!validIds.has(studentId)) { skipped++; continue; }
        const status = statusSet.has(clean(item.status)) ? clean(item.status) : 'H';
        const existing = await postgres.query('SELECT id FROM absensi_siswa WHERE sesi_id=$1 AND siswa_id=$2 ORDER BY id LIMIT 1', [num(session.id), studentId]);
        const values = [num(session.jadwal_id), clean(session.tanggal), studentId,
          num(students.find(row => num(row.id) === studentId).kelas_id) || null, status,
          clean(item.keterangan).slice(0, 240), clean(pencatat), clean(pencatatRole), num(user && user.id) || null, now()];
        if (existing.rows[0]) {
          await postgres.query(
            `UPDATE absensi_siswa SET jadwal_id=$1,tanggal=$2,siswa_id=$3,kelas_id=$4,status=$5,keterangan=$6,
             oleh_nama=$7,oleh_role=$8,oleh_id=$9,updated_at=$10 WHERE id=$11`,
            [...values, num(existing.rows[0].id)]
          );
        } else {
          await postgres.query(
            `INSERT INTO absensi_siswa(sesi_id,jadwal_id,tanggal,siswa_id,kelas_id,status,keterangan,oleh_nama,oleh_role,oleh_id,created_at,updated_at)
             VALUES($11,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)`,
            [...values, num(session.id)]
          );
        }
        saved++;
      }
      await postgres.query(
        'UPDATE absensi_sesi SET pencatat=$1,pencatat_role=$2,updated_at=$3 WHERE id=$4',
        [clean(pencatat), clean(pencatatRole), now(), num(session.id)]
      );
      await saveAttendancePoints(session, user, pencatat, pencatatRole);
    });
    return { tersimpan: saved, dilewati: skipped, duplicate_daily: [], duplikat_harian: null };
  }

  return Object.freeze({
    config, settings, resolveTa, schedule, schedulesForDate, groupedSlots, windowFor, effectiveTeacher,
    teacherAttendance, getSessionById, sessionForSlot, studentsForClasses, studentSessionDetail,
    classManager, checkinHadir, workflow, autoAlpha, saveStudentAttendance, auditAttendance,
    today, now, fail, parseRoles, kelasIdsOf, clean, minuteOf, dayOf
  });
}

module.exports = { createPostgresAttendanceData };
