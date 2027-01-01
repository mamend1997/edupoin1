'use strict';

function createPostgresMonitorData(postgres, attendance) {
  if (!postgres || typeof postgres.withSchema !== 'function' || !attendance) {
    throw new TypeError('Service Monitoring KBM PostgreSQL tidak lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const num = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const parse = (value, fallback) => {
    if (value && typeof value === 'object') return value;
    try { return value ? JSON.parse(String(value)) : fallback; } catch (_) { return fallback; }
  };
  const idsOf = row => attendance.kelasIdsOf(row);
  const bad = (message, statusCode = 400) => attendance.fail(statusCode, message);
  const dayName = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const isoDate = value => {
    const date = clean(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(`${date}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  };
  const dateLabel = value => isoDate(value)
    ? new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
      .format(new Date(`${value}T00:00:00.000Z`))
    : clean(value);
  const yearDay = value => attendance.dayOf(value);

  async function inTenant(tenantId, fn) {
    return postgres.withSchema(postgres.schemaForTenantId(tenantId), fn);
  }

  async function rowsForDate(date, requestedYear = null) {
    const yearId = await attendance.resolveTa(requestedYear);
    let rows = await attendance.schedulesForDate(date, yearId || null);
    let ta = yearId;
    if (!rows.length) {
      const years = await postgres.query(
        'SELECT id FROM tahun_ajaran WHERE id<>$1 ORDER BY CASE WHEN aktif=1 THEN 0 ELSE 1 END,id DESC',
        [yearId]
      );
      for (const year of years.rows) {
        const candidate = await attendance.schedulesForDate(date, num(year.id));
        if (candidate.length) {
          rows = candidate;
          ta = num(year.id);
          break;
        }
      }
    }
    const classIds = [...new Set(rows.flatMap(idsOf))];
    const classes = classIds.length
      ? (await postgres.query('SELECT id,nama,tingkat,wali_id FROM kelas WHERE id=ANY($1::bigint[])', [classIds])).rows
      : [];
    const classById = new Map(classes.map(item => [num(item.id), item]));
    return {
      ta,
      rows: rows.map(row => {
        const ids = idsOf(row);
        return {
          ...row, kelas_ids: ids,
          kelas: ids.map(id => classById.get(id)).filter(Boolean).map(item => ({ id: num(item.id), nama: item.nama })),
          kelas_nama: ids.map(id => classById.get(id)?.nama).filter(Boolean).join(', ')
        };
      }),
      classes
    };
  }

  function sessionList(cfg, day) {
    const custom = cfg.sessionsByDay && cfg.sessionsByDay[String(Number(day))];
    return Array.isArray(custom) && custom.length ? custom : cfg.sessions;
  }

  function sessionOf(row, cfg) {
    return sessionList(cfg, row.hari).find(item => Number(item.idx) === Number(row.sesi)) || null;
  }

  function groupSlots(row, rows, cfg) {
    const classKey = ids => ids.map(Number).sort((a, b) => a - b).join(',');
    const same = candidate => Number(candidate.mapel_id) === Number(row.mapel_id)
      && Number(candidate.guru_id) === Number(row.guru_id)
      && classKey(idsOf(candidate)) === classKey(idsOf(row));
    const candidates = rows.filter(same);
    const byNumber = new Map(candidates.map(candidate => {
      const session = sessionOf(candidate, cfg);
      return session ? [Number(session.no), candidate] : [0, null];
    }).filter(([key, value]) => key && value));
    const selected = sessionOf(row, cfg);
    if (!selected || !Number(selected.no)) return [row];
    const canJoin = (left, right) => {
      const a = sessionOf(byNumber.get(left) || {}, cfg);
      const b = sessionOf(byNumber.get(right) || {}, cfg);
      const aEnd = attendance.minuteOf(a && a.selesai);
      const bStart = attendance.minuteOf(b && b.mulai);
      return aEnd !== null && bStart !== null && bStart - aEnd <= 30;
    };
    let first = Number(selected.no), last = first;
    while (byNumber.has(first - 1) && canJoin(first - 1, first)) first--;
    while (byNumber.has(last + 1) && canJoin(last, last + 1)) last++;
    return Array.from({ length: last - first + 1 }, (_, index) => byNumber.get(first + index)).filter(Boolean);
  }

  async function dayData(date, rows, ta) {
    const ids = rows.map(row => num(row.id));
    if (!ids.length) return {
      abs: new Map(), izin: new Map(), inactive: new Map(), changes: new Map(), calendar: null
    };
    const [abs, izin, inactive, changes, calendar] = await Promise.all([
      postgres.query('SELECT * FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) AND ta_id=$3', [date, ids, ta]),
      postgres.query('SELECT * FROM absensi_guru_izin WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, ids]),
      postgres.query('SELECT * FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, ids]),
      postgres.query(
        `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,m.kode AS mapel_kode
         FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru
         LEFT JOIN users k ON k.id=t.ke_guru LEFT JOIN mapel m ON m.id=t.mapel_id
         WHERE t.tanggal=$1 AND t.status='diterima' AND t.jadwal_id=ANY($2::bigint[])
         ORDER BY CASE WHEN t.jenis='penugasan' THEN 0 ELSE 1 END,t.id DESC`, [date, ids]
      ),
      postgres.query('SELECT id,kategori,judul,keterangan,nonaktif FROM kalender_akademik WHERE tanggal=$1 AND nonaktif=1 LIMIT 1', [date])
    ]);
    return {
      abs: new Map(abs.rows.map(row => [num(row.jadwal_id), row])),
      izin: new Map(izin.rows.map(row => [num(row.jadwal_id), row])),
      inactive: new Map(inactive.rows.map(row => [num(row.jadwal_id), row])),
      changes: new Map(changes.rows.map(row => [num(row.jadwal_id), row])),
      calendar: calendar.rows[0] || null
    };
  }

  function summarize(row, date, cfg, data, currentMinute) {
    const session = sessionOf(row, cfg) || {};
    const start = attendance.minuteOf(session.mulai);
    const end = attendance.minuteOf(session.selesai);
    const change = data.changes.get(num(row.id)) || null;
    const record = data.abs.get(num(row.id)) || null;
    const leave = data.izin.get(num(row.id))
      || (record && ['izin', 'sakit', 'alpha'].includes(String(record.status)) ? record : null);
    const status = record ? String(record.status) : leave ? String(leave.status) : '';
    const nowMinute = date === attendance.today() ? currentMinute : date < attendance.today() ? 1440 : -1;
    let phase = 'lain';
    if (start !== null && end !== null) {
      phase = nowMinute < start ? 'belum' : nowMinute > end ? 'selesai' : 'berlangsung';
    }
    const teacherId = change ? num(change.ke_guru) : num(row.guru_id);
    const teacherName = change ? clean(change.ke_nama) : clean(row.guru_nama);
    const subjectId = num(change && change.mapel_id) || num(row.mapel_id);
    const subjectName = change && change.mapel_nama || row.mapel_nama || '';
    const subjectCode = change && change.mapel_kode || row.mapel_kode || '';
    const material = clean(record && record.materi);
    const journalComplete = material.length >= Math.max(4, cfg.jurnalMin);
    const statusLabel = change
      ? (change.jenis === 'penugasan' ? 'Diganti' : 'Ditukar')
      : status === 'alpha' ? 'Alpha'
        : status === 'sakit' ? 'Sakit'
          : status === 'izin' ? 'Izin'
            : status === 'hadir' && phase === 'berlangsung' ? 'Sedang berlangsung'
              : status === 'hadir' ? 'Hadir'
                : phase === 'belum' ? 'Akan datang' : 'Belum check-in';
    return {
      jadwal_id: num(row.id), sesi: num(row.sesi),
      label_sesi: session.istirahat ? session.label
        : session.no ? `Jam ke-${session.no}` : session.label || `Sesi ${row.sesi}`,
      jam: session.mulai ? `${session.mulai}–${session.selesai}` : '',
      mulai: session.mulai || '', selesai: session.selesai || '',
      mapel_id: subjectId, mapel_nama: subjectName, mapel_kode: subjectCode,
      mapel_asal_nama: row.mapel_nama || '',
      kelas_ids: idsOf(row), kelas_nama: row.kelas_nama || '',
      guru_id: num(row.guru_id), guru_nama: row.guru_nama || '',
      guru_efektif_id: teacherId, guru_efektif_nama: teacherName,
      ruang: row.ruang || '', fase: phase, status_guru: status,
      status_label: statusLabel, status_detail: change && ['izin', 'sakit', 'alpha'].includes(status) ? status : '',
      hadir: status === 'hadir', belum_checkin: !record && !leave && phase !== 'belum',
      jurnal_isi: journalComplete, jurnal_panjang: material.length,
      pengganti: change ? {
        id: num(change.id), jenis: change.jenis || 'tukar', dari_nama: change.dari_nama || row.guru_nama || '',
        ke_nama: change.ke_nama || '', ke_guru: num(change.ke_guru), alasan: change.alasan || ''
      } : null,
      diawasi: !!leave
    };
  }

  async function statusData(tenantId, date, requestedYear, cfg) {
    const resolved = await rowsForDate(date, requestedYear);
    const data = await dayData(date, resolved.rows, resolved.ta);
    const nowText = attendance.now();
    const minuteNow = attendance.minuteOf(nowText.slice(11));
    const currentMinute = date === attendance.today()
      ? minuteNow : date < attendance.today() ? 1440 : -1;
    return { ...resolved, data, currentMinute, minuteNow, cfg };
  }

  async function monitor(tenantId, query = {}, user) {
    const date = isoDate(query.tanggal) ? clean(query.tanggal) : attendance.today();
    const matrixDate = isoDate(query.tanggal_matriks) ? clean(query.tanggal_matriks) : date;
    const cfg = await attendance.config();
    if (date === attendance.today()) await attendance.autoAlpha(date);
    if (matrixDate === attendance.today() && matrixDate !== date) await attendance.autoAlpha(matrixDate);
    const requestedYear = query.ta;
    const [primary, matrix] = await Promise.all([
      statusData(tenantId, date, requestedYear, cfg),
      matrixDate === date ? Promise.resolve(null) : statusData(tenantId, matrixDate, requestedYear, cfg)
    ]);
    const matrixData = matrix || primary;
    const primaryRows = primary.rows.filter(row => !row.istirahat);
    const matrixRows = matrixData.rows.filter(row => !row.istirahat);
    const mainSlots = primaryRows
      .filter(row => !primary.data.inactive.has(num(row.id)))
      .map(row => summarize(row, date, cfg, primary.data, primary.currentMinute));
    const groupDone = new Map();
    const monitorRows = [];
    const emitted = new Set();
    for (const row of matrixRows) {
      if (emitted.has(num(row.id))) continue;
      const group = groupSlots(row, matrixRows, cfg);
      const groupIds = group.map(slot => num(slot.id));
      groupIds.forEach(id => emitted.add(id));
      let done = true;
      for (const slot of group) {
        const result = await attendance.workflow(num(slot.id), matrixDate);
        if (result.status !== 'hadir' || !result.selesai) done = false;
      }
      groupIds.forEach(id => groupDone.set(id, done));
      for (const slot of group) {
        const summary = summarize(slot, matrixDate, cfg, matrixData.data, matrixData.currentMinute);
        const inactive = matrixData.data.inactive.get(num(slot.id));
        monitorRows.push({
          ...summary, group_ids: groupIds, preview_primary: num(slot.id) === num(group[0].id),
          nonaktif: !!inactive, nonaktif_alasan: inactive && inactive.alasan || '',
          alur_selesai: done && !inactive,
          status_label: inactive ? 'KBM tidak berlaku' : done ? 'Selesai' : summary.status_label
        });
      }
    }
    const inProgress = mainSlots.filter(item => item.fase === 'berlangsung');
    const ended = mainSlots.filter(item => item.fase === 'selesai');
    const upcoming = mainSlots.filter(item => item.fase === 'belum');
    const unavailable = mainSlots.filter(item => ['izin', 'sakit', 'alpha'].includes(item.status_guru));
    const notChecked = mainSlots.filter(item => item.belum_checkin && item.fase !== 'belum');
    const journal = mainSlots.filter(item => item.jurnal_isi);
    const rawById = new Map(primaryRows.map(row => [num(row.id), row]));
    const sameContext = (a, b) => num(a.guru_efektif_id) === num(b.guru_efektif_id)
      && num(a.mapel_id) === num(b.mapel_id)
      && a.kelas_ids.map(Number).sort((x, y) => x - y).join(',') === b.kelas_ids.map(Number).sort((x, y) => x - y).join(',');
    const merge = (items, statusSame) => {
      const byId = new Map(items.map(item => [num(item.jadwal_id), item]));
      const merged = [];
      const emittedIds = new Set();
      const flush = group => {
        if (!group.length) return;
        const first = group[0];
        const range = group.map(item => rawById.get(num(item.jadwal_id))).filter(Boolean);
        const start = range.length ? sessionOf(range[0], cfg) : null;
        const end = range.length ? sessionOf(range[range.length - 1], cfg) : null;
        merged.push({
          ...first, jadwal_ids: group.map(item => num(item.jadwal_id)),
          label_sesi: range.length > 1 ? `Jam ke-${start.no}–${end.no}` : first.label_sesi,
          jam: start && end ? `${start.mulai}–${end.selesai}` : first.jam
        });
      };
      for (const item of [...items].sort((a, b) => a.sesi - b.sesi)) {
        const id = num(item.jadwal_id);
        if (emittedIds.has(id)) continue;
        const raw = rawById.get(id);
        const chain = raw ? groupSlots(raw, primaryRows, cfg) : [];
        let run = [];
        for (const scheduled of chain) {
          const next = byId.get(num(scheduled.id));
          if (!next || emittedIds.has(num(scheduled.id))) { flush(run); run = []; continue; }
          if (run.length && (!sameContext(run[run.length - 1], next) || !statusSame(run[run.length - 1], next))) {
            flush(run);
            run = [];
          }
          run.push(next);
          emittedIds.add(num(next.jadwal_id));
        }
        flush(run);
      }
      return merged;
    };
    const perClass = new Map();
    for (const item of mainSlots) {
      for (const classId of item.kelas_ids) {
        const summary = perClass.get(classId) || {
          kelas_id: classId, kelas_nama: '', slot: 0, berlangsung: 0, selesai: 0,
          hadir: 0, belum_checkin: 0, berhalangan: 0, jurnal: 0
        };
        const cls = primary.classes.find(entry => num(entry.id) === classId);
        summary.kelas_nama = summary.kelas_nama || cls && cls.nama || '';
        summary.slot++;
        if (item.fase === 'berlangsung') summary.berlangsung++;
        if (item.fase === 'selesai') summary.selesai++;
        if (item.hadir) summary.hadir++;
        if (item.belum_checkin && item.fase !== 'belum') summary.belum_checkin++;
        if (['izin', 'sakit', 'alpha'].includes(item.status_guru)) summary.berhalangan++;
        if (item.jurnal_isi) summary.jurnal++;
        perClass.set(classId, summary);
      }
    }
    const total = mainSlots.length;
    const countJournal = journal.length;
    const percentage = (part, whole) => whole ? Math.round(part / whole * 100) : 0;
    const [classes, teachers] = await Promise.all([
      postgres.query('SELECT id,nama,tingkat,wali_id FROM kelas ORDER BY nama'),
      postgres.query("SELECT id,nama,nip,username FROM users WHERE aktif=1 AND (role='guru' OR roles::text LIKE '%guru%') ORDER BY nama")
    ]);
    const session = sessionList(cfg, yearDay(date)).find(item => {
      const start = attendance.minuteOf(item.mulai);
      const end = attendance.minuteOf(item.selesai);
      return !item.istirahat && start !== null && end !== null
        && primary.currentMinute >= start && primary.currentMinute < end;
    });
    const roles = attendance.parseRoles(user || {});
    const calendar = primary.data.calendar;
    return {
      ok: true, tanggal: date, tanggal_label: dateLabel(date), hari: yearDay(date), hari_label: dayName[yearDay(date)] || '',
      sekarang: nowLabel(primary.minuteNow), jam_sekarang: nowLabel(primary.minuteNow), ta: primary.ta,
      tanggal_matriks: matrixDate, tanggal_matriks_label: dateLabel(matrixDate),
      hari_matriks: yearDay(matrixDate), hari_matriks_label: dayName[yearDay(matrixDate)] || '', ta_matriks: matrixData.ta,
      kbm_libur: !!calendar,
      boleh_nonaktifkan: roles.some(role => ['admin', 'kepala_sekolah', 'wakasek_kurikulum'].includes(role)),
      kalender: calendar ? {
        id: num(calendar.id), kategori: calendar.kategori, label: calendar.kategori || '',
        judul: calendar.judul || '', keterangan: calendar.keterangan || '', nonaktif: num(calendar.nonaktif)
      } : null,
      sesi_berjalan: session ? {
        label: session.no ? `Jam ke-${session.no}` : session.label,
        jam: `${session.mulai}–${session.selesai}`, mulai: session.mulai, selesai: session.selesai
      } : null,
      stats: {
        slot: total, kelas: perClass.size, berlangsung: inProgress.length, selesai: ended.length,
        belum: upcoming.length, hadir: mainSlots.filter(item => item.hadir).length,
        belum_checkin: notChecked.length, berhalangan: unavailable.length,
        digantikan: unavailable.filter(item => item.pengganti).length,
        perlu_pengganti: unavailable.filter(item => !item.pengganti).length,
        jurnal_isi: countJournal, jurnal_belum: total - countJournal,
        persen_jurnal: percentage(countJournal, total), persen_belum_jurnal: 100 - percentage(countJournal, total),
        persen_hadir: percentage(mainSlots.filter(item => item.hadir).length, total)
      },
      sedang_belajar: inProgress, berhalangan: unavailable,
      berhalangan_rekap: merge(unavailable, (a, b) => sameContext(a, b)
        && a.status_guru === b.status_guru
        && num(a.pengganti && a.pengganti.ke_guru) === num(b.pengganti && b.pengganti.ke_guru)
        && clean(a.pengganti && a.pengganti.jenis) === clean(b.pengganti && b.pengganti.jenis)),
      belum_checkin: notChecked,
      jurnal: { sudah: merge(journal, () => true), belum: merge(mainSlots.filter(item => !item.jurnal_isi), () => true) },
      sesi: { berlangsung: inProgress, selesai: ended, belum: upcoming },
      per_kelas: [...perClass.values()].sort((a, b) => a.kelas_nama.localeCompare(b.kelas_nama)),
      monitor_jadwal: monitorRows, kelas: classes.rows, guru: teachers.rows,
      jurnal_min: Math.max(4, cfg.jurnalMin), terakhir: attendance.now()
    };
  }

  function nowLabel(minutes) {
    if (minutes < 0) return '00:00';
    const value = Math.max(0, Math.min(1439, minutes));
    return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
  }

  async function preview(tenantId, source = {}) {
    const id = num(source.jadwal_id);
    const date = isoDate(source.tanggal) ? clean(source.tanggal) : attendance.today();
    const row = await attendance.schedule(id);
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    if (num(row.hari) !== yearDay(date)) throw bad('Tanggal tidak sesuai dengan hari jadwal.');
    const cfg = await attendance.config();
    const all = await attendance.schedulesForDate(date, num(row.ta_id) || await attendance.resolveTa(source.ta));
    const group = groupSlots(row, all, cfg);
    const ids = group.map(item => num(item.id));
    const inactive = await postgres.query(
      'SELECT alasan FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids]
    );
    if (inactive.rowCount) throw bad(`KBM reguler pada slot ini dinonaktifkan: ${inactive.rows[0].alasan}`, 409);
    const flows = await Promise.all(ids.map(slotId => attendance.workflow(slotId, date)));
    if (flows.some(flow => flow.status !== 'hadir' || !flow.selesai)) {
      throw bad('Pratinjau hanya tersedia setelah absensi siswa, jurnal, dan dokumentasi wajib selesai.', 409);
    }
    const sessionRows = await postgres.query(
      'SELECT * FROM absensi_sesi WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) ORDER BY jadwal_id', [date, ids]
    );
    const session = sessionRows.rows.find(item => num(item.jadwal_id) === num(group[0].id)) || sessionRows.rows[0];
    const detail = session ? await attendance.studentSessionDetail(session, false) : null;
    if (!detail) throw bad('Sesi presensi tidak ditemukan.', 404);
    const teacherAttendance = await attendance.teacherAttendance(num(group[0].id), date) || {};
    const students = detail.siswa.map((student, index) => ({
      no: index + 1, nama: student.nama || '', kelas_id: num(student.kelas_id),
      kelas_nama: student.kelas_nama || '', status: student.status || 'H',
      keterangan: student.keterangan || ''
    }));
    const summary = { H: 0, S: 0, I: 0, A: 0, B: 0 };
    for (const student of students) if (Object.prototype.hasOwnProperty.call(summary, student.status)) summary[student.status]++;
    const rangeStart = sessionOf(group[0], cfg);
    const rangeEnd = sessionOf(group[group.length - 1], cfg);
    const change = await attendance.effectiveTeacher(group[0], date);
    const teacherId = change ? num(change.ke_guru) : num(teacherAttendance.guru_id) || num(group[0].guru_id);
    const teacher = await postgres.query('SELECT id,nama FROM users WHERE id=$1', [teacherId]);
    const subjectId = change && num(change.mapel_id) || num(group[0].mapel_id);
    const subject = await postgres.query('SELECT id,nama,kode FROM mapel WHERE id=$1', [subjectId]);
    const classes = await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id', [idsOf(group[0])]);
    const range = group.length > 1 ? `Jam ke-${rangeStart.no}–${rangeEnd.no}` : clean(rangeStart && rangeStart.label);
    const slot = {
      jadwal_id: num(group[0].id), group_ids: ids, sesi: num(group[0].sesi),
      label_sesi: range, jam: rangeStart && rangeEnd ? `${rangeStart.mulai}–${rangeEnd.selesai}` : '',
      mapel_nama: subject.rows[0]?.nama || '', mapel_kode: subject.rows[0]?.kode || '',
      guru_nama: teacher.rows[0]?.nama || '', kelas_ids: idsOf(group[0]),
      absensi_siswa: students, ringkasan: summary,
      jurnal: { materi: teacherAttendance.materi || '', catatan: teacherAttendance.catatan || '', waktu: teacherAttendance.waktu_submit || '' },
      dokumentasi: { url: teacherAttendance.foto_url || '', wajib: flows[0].foto.wajib, ada: flows.some(flow => flow.foto.ada) }
    };
    return {
      ok: true, tanggal: date, tanggal_label: dateLabel(date),
      kelas_nama: students[0]?.kelas_nama || classes.rows[0]?.nama || '',
      mapel_nama: slot.mapel_nama, guru_nama: slot.guru_nama, slots: [slot]
    };
  }

  async function validateDisable(date, scheduleId, reason, requestedYear) {
    if (!isoDate(date)) throw bad('Tanggal matriks tidak valid.');
    if (date < attendance.today()) throw bad('KBM hanya dapat dinonaktifkan sebelum tanggal pembelajaran.');
    const row = await attendance.schedule(scheduleId);
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    if (num(row.hari) !== yearDay(date)) throw bad('Tanggal yang dipilih tidak sesuai dengan hari jadwal mapel.');
    const calendar = await postgres.query(
      'SELECT id FROM kalender_akademik WHERE tanggal=$1 AND nonaktif=1 LIMIT 1', [date]
    );
    if (calendar.rowCount) throw bad('KBM reguler pada tanggal ini sudah dinonaktifkan melalui Kalender Akademik.', 409);
    const cfg = await attendance.config();
    const year = num(row.ta_id) || await attendance.resolveTa(requestedYear);
    const rows = await attendance.schedulesForDate(date, year);
    const group = groupSlots(row, rows, cfg);
    if (!group.length) throw bad('Rentang mapel pada jadwal ini tidak ditemukan.', 404);
    const ids = group.map(item => num(item.id));
    const window = await attendance.windowFor(row, date, cfg, group);
    const starts = attendance.minuteOf(window.sesi && window.sesi.mulai);
    const nowMinute = date === attendance.today() ? attendance.minuteOf(attendance.now().slice(11)) : null;
    if (date === attendance.today() && starts !== null && nowMinute >= starts) {
      throw bad('KBM tidak dapat dinonaktifkan karena rentang mapel sudah dimulai.', 409);
    }
    const [checkins, leaves, sessions, swaps, existing] = await Promise.all([
      postgres.query('SELECT 1 FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids]),
      postgres.query('SELECT 1 FROM absensi_guru_izin WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids]),
      postgres.query('SELECT 1 FROM absensi_sesi WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids]),
      postgres.query("SELECT 1 FROM jadwal_tukar WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) AND status IN ('pending','diterima') LIMIT 1", [date, ids]),
      postgres.query('SELECT 1 FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids])
    ]);
    if (checkins.rowCount || leaves.rowCount || sessions.rowCount) {
      throw bad('Rentang mapel sudah memiliki check-in atau sesi presensi sehingga tidak dapat dinonaktifkan.', 409);
    }
    if (swaps.rowCount) throw bad('Batalkan atau selesaikan pertukaran/penggantian jadwal sebelum menonaktifkan KBM.', 409);
    if (existing.rowCount) throw bad('Rentang mapel sudah dinonaktifkan.', 409);
    return { row, group, ids, window, reason };
  }

  async function disable(tenantId, user, source, ip = '', mass = false, audit) {
    const date = clean(source.tanggal).slice(0, 10);
    const reason = clean(source.alasan);
    if (reason.length < 5 || reason.length > 500) throw bad('Alasan penonaktifan wajib berisi 5–500 karakter.');
    const ids = mass
      ? [...new Set((Array.isArray(source.jadwal_ids) ? source.jadwal_ids : [])
        .map(num).filter(id => id > 0))]
      : [num(source.jadwal_id)];
    if (!ids.length || ids.some(id => !id)) throw bad(mass ? 'Pilih minimal satu slot mapel mendatang.' : 'Slot jadwal tidak valid.');
    if (ids.length > 100) throw bad('Maksimal 100 slot mapel dapat dinonaktifkan sekaligus.');
    const groups = await postgres.transaction(async () => {
      await postgres.query('SELECT id FROM jadwal WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
      const prepared = [];
      const seen = new Set();
      for (const id of ids) {
        const item = await validateDisable(date, id, reason, source.ta);
        if (item.ids.some(slotId => seen.has(slotId))) {
          throw bad('Pilih satu checkbox untuk setiap rentang mapel; terdapat rentang yang terpilih lebih dari sekali.');
        }
        item.ids.forEach(slotId => seen.add(slotId));
        prepared.push(item);
      }
      const timestamp = attendance.now();
      for (const item of prepared) {
        for (const slotId of item.ids) {
          await postgres.query(
            `INSERT INTO jadwal_kbm_nonaktif(jadwal_id,tanggal,alasan,dibuat_oleh,dibuat_nama,created_at)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [slotId, date, reason, num(user.id) || null, clean(user.nama), timestamp]
          );
        }
      }
      return prepared;
    });
    const names = [];
    for (const item of groups) {
      const subject = await postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(item.row.mapel_id)]);
      const cls = clean(item.group[0].kelas_nama);
      names.push(`${subject.rows[0]?.nama || 'mapel'}${cls ? ` kelas ${cls}` : ''}`);
    }
    const slotIds = groups.flatMap(item => item.ids);
    await audit(tenantId, user, 'UBAH', 'monitor_kbm',
      `${mass ? `Nonaktifkan KBM massal (${groups.length} rentang)` : 'KBM dinonaktifkan sementara'}: `
      + `${names.join('; ')} (${date}) — ${reason}`, ip);
    const firstSession = groups[0]?.window.sesi;
    return {
      ok: true, tanggal: date, jadwal_ids: slotIds, jumlah_mapel: groups.length, alasan: reason,
      pesan: mass
        ? `${groups.length} rentang mapel dinonaktifkan untuk ${dateLabel(date)}.`
        : `KBM ${names[0] || 'mapel'} pada ${firstSession ? `${firstSession.mulai}–${firstSession.selesai}` : date} dinonaktifkan untuk tanggal ini saja.`
    };
  }

  return Object.freeze({
    inTenant,
    monitor: (tenantId, query, user) => inTenant(tenantId, () => monitor(tenantId, query, user)),
    preview: (tenantId, source) => inTenant(tenantId, () => preview(tenantId, source)),
    disable
  });
}

module.exports = { createPostgresMonitorData };
