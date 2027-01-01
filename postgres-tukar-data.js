'use strict';

function createPostgresTukarData(postgres, attendance) {
  if (!postgres || typeof postgres.query !== 'function' || !attendance) {
    throw new TypeError('Service tukar jadwal PostgreSQL tidak lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const num = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const bad = (message, statusCode = 400) => attendance.fail(statusCode, message);
  const isoDate = value => {
    const date = clean(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(`${date}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  };
  const dayOf = date => attendance.dayOf(date);
  const sameClasses = (a, b) => idsOf(a).slice().sort((x, y) => x - y).join(',')
    === idsOf(b).slice().sort((x, y) => x - y).join(',');
  const idsOf = row => attendance.kelasIdsOf(row);
  const weekOf = value => {
    const date = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const start = date.toISOString().slice(0, 10);
    date.setUTCDate(date.getUTCDate() + 6);
    return { start, end: date.toISOString().slice(0, 10) };
  };
  const addDays = (date, amount) => {
    const value = new Date(`${String(date).slice(0, 10)}T00:00:00.000Z`);
    value.setUTCDate(value.getUTCDate() + Number(amount));
    return value.toISOString().slice(0, 10);
  };
  const rowsForDay = async (date, year) => attendance.schedulesForDate(date, year);
  const mapOfGroup = async group => {
    const first = group[0];
    const last = group[group.length - 1];
    const cfg = await attendance.config();
    const sessions = cfg.sessionsByDay[String(num(first.hari))] || cfg.sessions;
    const start = sessions.find(item => num(item.idx) === num(first.sesi));
    const end = sessions.find(item => num(item.idx) === num(last.sesi));
    const classes = idsOf(first).length
      ? (await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id', [idsOf(first)])).rows
      : [];
    return {
      jadwal_id: num(first.id), group_ids: group.map(item => num(item.id)),
      mapel_id: num(first.mapel_id), mapel_nama: first.mapel_nama || '',
      mapel_kode: first.mapel_kode || '', hari: num(first.hari),
      hari_label: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'][num(first.hari)] || '',
      sesi: group.length > 1 ? `Jam ke-${start && start.no}–${end && end.no}` : start && start.label || '',
      jam: start && end ? `${start.mulai}–${end.selesai}` : '',
      tanggal: '', tanggal_label: '', kelas_nama: classes.map(item => item.nama).join(', ')
    };
  };

  async function noBlockingRecords(date, ids, allowAutoAlpha = false) {
    const [attendanceRows, sessions] = await Promise.all([
      postgres.query('SELECT status,validasi FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, ids]),
      postgres.query('SELECT 1 FROM absensi_sesi WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids])
    ]);
    const blocking = attendanceRows.rows.some(row => !(allowAutoAlpha && row.status === 'alpha'
      && /"auto"\s*:\s*true/.test(String(row.validasi || ''))));
    return !blocking && !sessions.rowCount;
  }

  async function activeRequest(date, ids) {
    const result = await postgres.query(
      `SELECT jadwal_id,status,ke_guru FROM jadwal_tukar
       WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) AND status IN ('pending','diterima') LIMIT 1`,
      [date, ids]
    );
    return result.rows[0] || null;
  }

  async function availableGroup(group, date, allowStarted = false) {
    if (date < attendance.today()) return false;
    const ids = group.map(item => num(item.id));
    if (!await noBlockingRecords(date, ids)) return false;
    if (await activeRequest(date, ids)) return false;
    const excluded = await postgres.query(
      'SELECT 1 FROM jadwal_kbm_nonaktif WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[]) LIMIT 1', [date, ids]
    );
    if (excluded.rowCount) return false;
    const window = await attendance.windowFor(group[0], date, await attendance.config(), group);
    if (!window.sesi || window.kalender || dayOf(date) !== num(group[0].hari)) return false;
    if (date === attendance.today() && !allowStarted) {
      const start = attendance.minuteOf(window.sesi.mulai);
      const current = attendance.minuteOf(attendance.now().slice(11));
      if (start === null || current >= start) return false;
    }
    if (date === attendance.today() && window.terkunci) return false;
    return true;
  }

  async function candidateGroups(row, date, type) {
    const cfg = await attendance.config();
    const ownerChange = await attendance.effectiveTeacher(row, date);
    const owner = ownerChange ? num(ownerChange.ke_guru) : num(row.guru_id);
    const sourceDayRows = await rowsForDay(date, num(row.ta_id));
    const sourceGroup = await attendance.groupedSlots(row, date, cfg);
    const sourceIds = new Set(sourceGroup.map(item => num(item.id)));
    const sourceSessions = new Set(sourceGroup.map(item => num(item.sesi)));
    const classKey = idsOf(row).slice().sort((a, b) => a - b).join(',');
    const candidates = new Map();

    if (type === 'lainnya') {
      const teachers = [...new Set(sourceDayRows.filter(item => num(item.guru_id) !== owner
        && idsOf(item).slice().sort((a, b) => a - b).join(',') === classKey)
        .map(item => num(item.guru_id)).filter(Boolean))];
      for (const teacherId of teachers) {
        const slots = sourceDayRows.filter(item => num(item.guru_id) === teacherId
          && idsOf(item).slice().sort((a, b) => a - b).join(',') === classKey);
        const seen = new Set();
        const subjects = [];
        for (const target of slots) {
          const group = await attendance.groupedSlots(target, date, cfg);
          const ids = group.map(item => num(item.id));
          const key = ids.slice().sort((a, b) => a - b).join(',');
          if (seen.has(key) || ids.some(id => sourceIds.has(id)) || group.length !== sourceGroup.length) continue;
          seen.add(key);
          if (!await availableGroup(group, date)) continue;
          const targetSessions = new Set(group.map(item => num(item.sesi)));
          const clashSource = sourceDayRows.some(item => num(item.guru_id) === owner
            && targetSessions.has(num(item.sesi)) && !sourceIds.has(num(item.id)));
          const clashTarget = sourceDayRows.some(item => num(item.guru_id) === teacherId
            && sourceSessions.has(num(item.sesi)) && !ids.includes(num(item.id)));
          if (clashSource || clashTarget) continue;
          const info = await mapOfGroup(group);
          info._distance = Math.abs(num(group[0].sesi) - num(row.sesi));
          subjects.push(info);
        }
        subjects.sort((a, b) => a._distance - b._distance || a.sesi - b.sesi);
        const distinct = [...new Map(subjects.map(item => [item.mapel_id, item])).values()]
          .map(({ _distance, ...item }) => item);
        if (distinct.length) candidates.set(teacherId, { id: teacherId, mapel: distinct });
      }
    } else if (['izin', 'sakit'].includes(type)) {
      const currentWeek = weekOf(date);
      for (let offset = 1; offset <= 6; offset++) {
        const targetDate = addDays(currentWeek.start, offset);
        if (targetDate <= date || targetDate > currentWeek.end) continue;
        const targetRows = await rowsForDay(targetDate, num(row.ta_id));
        const teachers = [...new Set(targetRows.filter(item => num(item.guru_id) !== owner
          && idsOf(item).slice().sort((a, b) => a - b).join(',') === classKey)
          .map(item => num(item.guru_id)).filter(Boolean))];
        for (const teacherId of teachers) {
          const slots = targetRows.filter(item => num(item.guru_id) === teacherId
            && idsOf(item).slice().sort((a, b) => a - b).join(',') === classKey);
          const seen = new Set();
          for (const target of slots) {
            const group = await attendance.groupedSlots(target, targetDate, cfg);
            const ids = group.map(item => num(item.id));
            const key = ids.slice().sort((a, b) => a - b).join(',');
            if (seen.has(key) || group.length !== sourceGroup.length) continue;
            seen.add(key);
            if (!await availableGroup(group, targetDate)) continue;
            const sourceSessionsSet = new Set(sourceGroup.map(item => num(item.sesi)));
            const targetSessionsSet = new Set(group.map(item => num(item.sesi)));
            const targetClash = sourceDayRows.some(item => num(item.guru_id) === teacherId
              && sourceSessionsSet.has(num(item.sesi)) && !sourceIds.has(num(item.id)));
            const sourceClash = targetRows.some(item => num(item.guru_id) === owner
              && targetSessionsSet.has(num(item.sesi)) && !ids.includes(num(item.id)));
            if (targetClash || sourceClash) continue;
            const info = await mapOfGroup(group);
            info.tanggal = targetDate;
            info.tanggal_label = new Intl.DateTimeFormat('id-ID', {
              timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric'
            }).format(new Date(`${targetDate}T00:00:00.000Z`));
            const existing = candidates.get(teacherId) || { id: teacherId, mapel: [] };
            existing.mapel.push(info);
            candidates.set(teacherId, existing);
          }
        }
      }
    }
    const ids = [...candidates.keys()];
    if (!ids.length) return [];
    const teachers = await postgres.query(
      'SELECT id,nama,nip FROM users WHERE id=ANY($1::bigint[]) AND aktif=1 ORDER BY nama', [ids]
    );
    return teachers.rows.map(teacher => {
      const item = candidates.get(num(teacher.id));
      return { ...teacher, id: num(teacher.id), nip: teacher.nip || '', mapel: item.mapel, bentrok: false };
    });
  }

  async function candidate(tenantId, user, query = {}) {
    const id = num(query.jadwal_id);
    const row = await attendance.schedule(id);
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    const date = isoDate(query.tanggal) ? clean(query.tanggal) : attendance.today();
    const ownerChange = await attendance.effectiveTeacher(row, date);
    const owner = ownerChange ? num(ownerChange.ke_guru) : num(row.guru_id);
    const roles = attendance.parseRoles(user || {});
    if (owner !== num(user && user.id) && !roles.some(role =>
      ['admin', 'kepala_sekolah', 'wakasek_kurikulum'].includes(role))) {
      throw bad('Anda bukan guru pemilik sesi ini.', 403);
    }
    const type = clean(query.alasan_jenis || 'lainnya').toLowerCase();
    if (!['lainnya', 'izin', 'sakit'].includes(type)) throw bad('Pilih alasan tukar yang valid.');
    const config = await attendance.config();
    const window = await attendance.windowFor(row, date, config);
    const subject = await postgres.query('SELECT id,nama,kode FROM mapel WHERE id=$1', [num(row.mapel_id)]);
    const classes = idsOf(row).length
      ? (await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id', [idsOf(row)])).rows
      : [];
    const ownerRow = await postgres.query('SELECT id,nama FROM users WHERE id=$1', [owner]);
    const swaps = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,m.kode AS mapel_kode,
       j.hari,j.sesi,j.kelas_ids,j.ta_id AS jadwal_ta
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       WHERE t.jadwal_id=$1 AND t.tanggal=$2 ORDER BY t.id DESC`,
      [num(row.id), date]
    );
    return {
      ok: true, tanggal: date, hari: num(row.hari), alasan_jenis: type,
      slot: {
        jadwal_id: num(row.id), mapel_id: num(row.mapel_id), mapel_nama: subject.rows[0]?.nama || '',
        mapel_kode: subject.rows[0]?.kode || '', sesi: num(row.sesi),
        jam: window.sesi ? `${window.sesi.mulai}–${window.sesi.selesai}` : '',
        kelas: classes, kelas_nama: classes.map(item => item.nama).join(', '),
        guru_id: owner, guru_nama: ownerRow.rows[0]?.nama || ''
      },
      kandidat: await candidateGroups(row, date, type),
      riwayat: swaps.rows.map(item => ({ ...item, kelas_ids: idsOf(item) }))
    };
  }

  async function validateRequest(user, source) {
    const row = await attendance.schedule(num(source.jadwal_id));
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    const date = isoDate(source.tanggal) ? clean(source.tanggal) : attendance.today();
    const type = clean(source.alasan_jenis || 'lainnya').toLowerCase();
    if (!['lainnya', 'izin', 'sakit'].includes(type)) throw bad('Pilih alasan tukar yang valid.');
    const week = weekOf(attendance.today());
    if (date < attendance.today() || date > week.end) throw bad(type === 'lainnya'
      ? 'Tukar pada tanggal yang sama hanya dapat diajukan untuk hari ini atau hari mendatang dalam minggu ini.'
      : 'Tukar karena sakit/izin hanya dapat diajukan untuk hari ini atau hari mendatang dalam minggu berjalan.', 403);
    if (num(row.hari) !== dayOf(date)) throw bad(`Slot ini untuk hari ${['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'][num(row.hari)] || '-'}, bukan hari ini.`, 403);
    const changed = await attendance.effectiveTeacher(row, date);
    const owner = changed ? num(changed.ke_guru) : num(row.guru_id);
    if (owner !== num(user.id)) throw bad('Hanya guru pemilik sesi ini yang dapat mengajukan tukar jadwal.', 403);
    const cfg = await attendance.config();
    const group = await attendance.groupedSlots(row, date, cfg);
    const ids = group.map(item => num(item.id));
    const active = await activeRequest(date, ids);
    if (active) {
      const teacher = await postgres.query('SELECT nama FROM users WHERE id=$1', [num(active.ke_guru)]);
      throw bad(active.status === 'diterima'
        ? `Sesi ini sudah ditukar ke ${teacher.rows[0]?.nama || 'guru lain'} untuk tanggal ${date}.`
        : 'Masih ada permintaan tukar jadwal yang menunggu jawaban untuk sesi ini.', 409);
    }
    if (!await noBlockingRecords(date, ids)) throw bad('Absensi sesi ini sudah tercatat — tukar jadwal tidak dapat diajukan lagi.', 409);
    if (type === 'lainnya') {
      const window = await attendance.windowFor(row, date, cfg, group);
      const now = attendance.minuteOf(attendance.now().slice(11));
      const close = attendance.minuteOf(window.tutup);
      if (!window.sesi || close === null || now > close) {
        throw bad(`Sesi ini sudah berakhir (${window.sesi ? `${window.sesi.mulai}–${window.sesi.selesai}` : '-'}) — tukar jadwal tidak dapat diajukan lagi untuk sesi yang sudah lewat.`, 403);
      }
    }
    return { row, date, owner, type, group, cfg };
  }

  async function create(tenantId, user, source, ip, audit) {
    const prepared = await validateRequest(user, source);
    const { row, date, owner, type, group, cfg } = prepared;
    const teacherId = num(source.ke_guru);
    if (!teacherId) throw bad('Pilih guru tujuan terlebih dahulu.');
    if (teacherId === owner) throw bad('Guru tujuan tidak boleh diri sendiri.');
    const teacher = await postgres.query('SELECT id,nama,aktif FROM users WHERE id=$1', [teacherId]);
    if (!teacher.rowCount || num(teacher.rows[0].aktif) !== 1) throw bad('Guru tujuan tidak ditemukan / tidak aktif.', 404);
    const candidates = await candidateGroups(row, date, type);
    const candidateTeacher = candidates.find(item => num(item.id) === teacherId);
    if (!candidateTeacher) {
      const classes = await postgres.query('SELECT nama FROM kelas WHERE id=ANY($1::bigint[])', [idsOf(row)]);
      throw bad(`${teacher.rows[0].nama} tidak memiliki slot mapel pasangan pada kelas ${classes.rows.map(item => item.nama).join(', ') || 'ini'} di pekan ini.`, 409);
    }
    const targetId = num(source.pasangan_jadwal_id);
    const targetDate = isoDate(source.pasangan_tanggal) ? clean(source.pasangan_tanggal) : date;
    const targetSubject = type === 'lainnya'
      ? candidateTeacher.mapel.find(item => num(item.mapel_id) === num(source.mapel_id)) || candidateTeacher.mapel[0]
      : candidateTeacher.mapel.find(item => num(item.jadwal_id) === targetId && item.tanggal === targetDate);
    if (!targetSubject) throw bad(`${teacher.rows[0].nama} tidak memiliki slot mapel yang dapat dipasangkan pekan ini.`, 409);
    if (type === 'lainnya' && targetDate !== date) throw bad('Tukar pada hari yang sama hanya dapat memasangkan sesi pada tanggal yang sama.');
    const week = weekOf(attendance.today());
    if (type !== 'lainnya' && (targetDate <= date || targetDate > week.end || date < attendance.today())) {
      throw bad('Tukar sakit/izin hanya dapat menggeser jadwal sumber ke tanggal yang lebih akhir dalam minggu berjalan.', 403);
    }
    const yearRows = await postgres.query('SELECT id FROM jadwal WHERE id=$1', [num(targetSubject.jadwal_id)]);
    if (!yearRows.rowCount) throw bad('Slot mapel tujuan tidak lagi tersedia.', 409);
    const targetRow = await attendance.schedule(num(targetSubject.jadwal_id));
    const targetGroup = await attendance.groupedSlots(targetRow, targetDate, cfg);
    if (group.length !== targetGroup.length || !sameClasses(row, targetRow)) {
      throw bad('Slot pasangan harus memiliki kelas dan jumlah jam mapel yang sama.', 409);
    }
    const sourceIds = group.map(item => num(item.id));
    const targetIds = targetGroup.map(item => num(item.id));
    const now = attendance.now();
    const reason = clean(source.alasan).slice(0, 240);
    if (type === 'lainnya' && (!reason || /\b(?:izin|sakit)\b/i.test(reason))) {
      throw bad('Alasan tukar hari yang sama wajib diisi dan tidak boleh berupa Izin atau Sakit.');
    }
    if (type !== 'lainnya' && reason.length < 5) throw bad(`Keterangan ${type} wajib diisi minimal 5 karakter.`);
    const reasonSaved = type === 'lainnya' ? reason : `${type[0].toUpperCase()}${type.slice(1)}: ${reason}`;

    const requestId = await postgres.transaction(async () => {
      const lockIds = [...new Set([...sourceIds, ...targetIds])].sort((a, b) => a - b);
      await postgres.query('SELECT id FROM jadwal WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [lockIds]);
      for (const [ids, slotDate] of [[sourceIds, date], [targetIds, targetDate]]) {
        if (await activeRequest(slotDate, ids)) throw bad('Salah satu slot sudah memiliki permintaan atau pertukaran aktif.', 409);
        if (!await noBlockingRecords(slotDate, ids)) throw bad('Salah satu slot sudah diabsen dan tidak dapat ditukar.', 409);
        const window = await attendance.windowFor(ids === sourceIds ? group[0] : targetGroup[0], slotDate, cfg,
          ids === sourceIds ? group : targetGroup);
        if (!window.sesi || window.kalender || dayOf(slotDate) !== num((ids === sourceIds ? group : targetGroup)[0].hari)
          || (slotDate === attendance.today() && window.terkunci)) {
          throw bad('Kedua slot harus memiliki jam pelajaran yang berlaku dan belum terlewat.', 403);
        }
        if (type === 'lainnya' && ids === targetIds && slotDate === attendance.today()) {
          const start = attendance.minuteOf(window.sesi.mulai);
          if (start === null || attendance.minuteOf(attendance.now().slice(11)) >= start) {
            throw bad('Jadwal guru tujuan sudah dimulai. Pilih slot pasangan yang belum masuk jam pelajaran.', 409);
          }
        }
      }
      let rootId = 0;
      const insertedIds = [];
      const insertGroup = async (items, slotDate, fromTeacher, toTeacher, subjectId) => {
        for (const slot of items) {
          const result = await postgres.query(
            `INSERT INTO jadwal_tukar
             (jadwal_id,tanggal,ta_id,dari_guru,ke_guru,mapel_id,alasan,alasan_jenis,status,jenis,created_at,updated_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending','tukar',$9,$9) RETURNING id`,
            [num(slot.id), slotDate, num(slot.ta_id) || num(row.ta_id) || null,
              fromTeacher, toTeacher, subjectId, reasonSaved, type, now]
          );
          const id = num(result.rows[0].id);
          insertedIds.push(id);
          if (!rootId && num(slot.id) === num(row.id) && slotDate === date) rootId = id;
        }
      };
      await insertGroup(group, date, owner, teacherId, num(targetSubject.mapel_id));
      await insertGroup(targetGroup, targetDate, teacherId, owner, num(row.mapel_id));
      if (!rootId) throw bad('Slot utama permintaan tukar tidak ditemukan.', 409);
      await postgres.query('UPDATE jadwal_tukar SET permintaan_id=$1 WHERE id=ANY($2::bigint[])', [rootId, insertedIds]);
      return rootId;
    });
    const sourceSubject = await postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(row.mapel_id)]);
    await audit(tenantId, user, 'TAMBAH', 'absensi_guru',
      `Permintaan tukar jadwal dua arah ${sourceSubject.rows[0]?.nama || 'mapel'} ↔ ${targetSubject.mapel_nama || 'mapel'} (${date}) ${owner} ↔ ${teacher.rows[0].nama}`, ip);
    const root = (await history(date, num(row.id))).find(item => num(item.id) === requestId) || null;
    return {
      ok: true, id: requestId, tukar: root,
      pasangan: {
        jadwal_id: num(targetRow.id), tanggal: targetDate, mapel_id: num(targetRow.mapel_id),
        mapel_nama: targetRow.mapel_nama || '', sesi: num(targetRow.sesi)
      },
      pesan: `Permintaan pertukaran ${sourceSubject.rows[0]?.nama || 'mapel'} ↔ ${targetSubject.mapel_nama || 'mapel'} dikirim ke ${teacher.rows[0].nama}. Setelah diterima, guru dan mapel berpindah pada kedua slot; jadwal rutin tidak berubah.`
    };
  }

  async function history(date, slotId) {
    const result = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,d.nip AS dari_nip,k.nama AS ke_nama,k.nip AS ke_nip,
       m.nama AS mapel_nama,m.kode AS mapel_kode,j.hari,j.sesi,j.kelas_ids,j.ta_id AS jadwal_ta
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       WHERE t.tanggal=$1 AND t.jadwal_id=$2 ORDER BY t.id DESC`, [date, slotId]
    );
    return result.rows.map(item => ({ ...item, kelas_ids: idsOf(item) }));
  }

  async function list(userId) {
    const result = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,d.nip AS dari_nip,k.nama AS ke_nama,k.nip AS ke_nip,
       m.nama AS mapel_nama,m.kode AS mapel_kode,j.hari,j.sesi,j.kelas_ids,j.ta_id AS jadwal_ta
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       WHERE (t.permintaan_id IS NULL OR t.permintaan_id=t.id)
       AND COALESCE(t.jenis,'tukar')<>'mapel' AND (t.dari_guru=$1 OR (t.ke_guru=$1 AND t.status='pending'))
       ORDER BY t.tanggal DESC,t.id DESC LIMIT 100`, [num(userId)]
    );
    const rows = result.rows.map(item => ({ ...item, kelas_ids: idsOf(item) }));
    const incoming = rows.filter(item => num(item.ke_guru) === num(userId) && item.status === 'pending');
    const outgoing = rows.filter(item => num(item.dari_guru) === num(userId)).slice(0, 30);
    return { ok: true, masuk: incoming, keluar: outgoing, jumlah_masuk: incoming.length };
  }

  async function groupRows(requestId) {
    const result = await postgres.query(
      'SELECT * FROM jadwal_tukar WHERE COALESCE(permintaan_id,id)=$1 ORDER BY tanggal,jadwal_id,id', [num(requestId)]
    );
    return result.rows;
  }

  async function requestDecision(tenantId, user, source, ip, audit) {
    const id = num(source.id);
    const action = clean(source.aksi).toLowerCase();
    if (!['terima', 'tolak', 'batal'].includes(action)) throw bad('Aksi tidak dikenal.');
    const now = attendance.now();
    const outcome = await postgres.transaction(async () => {
      const selected = await postgres.query('SELECT * FROM jadwal_tukar WHERE id=$1 FOR UPDATE', [id]);
      const item = selected.rows[0];
      if (!item) throw bad('Permintaan tukar jadwal tidak ditemukan.', 404);
      const rootId = num(item.permintaan_id) || num(item.id);
      await postgres.query('SELECT id FROM jadwal_tukar WHERE id=$1 FOR UPDATE', [rootId]);
      await postgres.query(
        'SELECT id FROM jadwal_tukar WHERE COALESCE(permintaan_id,id)=$1 ORDER BY id FOR UPDATE', [rootId]
      );
      const rows = await groupRows(rootId);
      const root = rows.find(row => num(row.id) === rootId) || item;
      if (root.status !== 'pending') throw bad(`Permintaan ini sudah ${root.status}.`, 409);
      if (action === 'batal') {
        if (num(root.dari_guru) !== num(user.id)) throw bad('Hanya guru pengaju yang dapat membatalkan permintaan.', 403);
      } else {
        if (num(root.ke_guru) !== num(user.id)) throw bad('Hanya guru tujuan yang dapat menerima/menolak permintaan ini.', 403);
        if (clean(root.tanggal) < attendance.today()) throw bad('Permintaan untuk tanggal yang sudah lewat tidak dapat diproses.', 409);
      }
      const status = action === 'terima' ? 'diterima' : action === 'tolak' ? 'ditolak' : 'batal';
      if (action === 'terima') {
        if (!rows.length) throw bad('Slot permintaan tukar jadwal tidak ditemukan.', 409);
        const dates = [...new Set(rows.map(row => clean(row.tanggal)))];
        const type = clean(root.alasan_jenis || 'lainnya');
        const sourceDates = [...new Set(rows.filter(row => num(row.dari_guru) === num(root.dari_guru)).map(row => clean(row.tanggal)))];
        const targetDates = [...new Set(rows.filter(row => num(row.dari_guru) === num(root.ke_guru)).map(row => clean(row.tanggal)))];
        const currentWeek = weekOf(attendance.today());
        if (type === 'lainnya' && (dates.length !== 1 || dates[0] < attendance.today() || dates[0] > currentWeek.end)) {
          throw bad('Tukar pada tanggal yang sama hanya dapat diterima hari ini atau pada hari mendatang dalam minggu ini.', 409);
        }
        if (type !== 'lainnya' && (dates.length !== 2 || sourceDates.length !== 1 || targetDates.length !== 1
          || sourceDates[0] < attendance.today() || sourceDates[0] > currentWeek.end
          || targetDates[0] <= sourceDates[0] || targetDates[0] > currentWeek.end)) {
          throw bad('Permintaan Sakit/Izin hanya dapat menggeser jadwal sumber ke tanggal yang lebih akhir dalam minggu berjalan.', 409);
        }
        const datesMap = new Map();
        for (const row of rows) {
          const list = datesMap.get(clean(row.tanggal)) || [];
          list.push(num(row.jadwal_id));
          datesMap.set(clean(row.tanggal), list);
        }
        for (const [date, slotIds] of datesMap) {
          const unique = [...new Set(slotIds)];
          const schedules = await postgres.query('SELECT * FROM jadwal WHERE id=ANY($1::bigint[])', [unique]);
          if (schedules.rowCount !== unique.length) throw bad('Sebagian slot jadwal sudah tidak tersedia. Permintaan tidak dapat diterima.', 409);
          if (!await noBlockingRecords(date, unique, true)) throw bad('Salah satu sesi sudah mulai diabsen/dibuka. Permintaan tukar jadwal tidak dapat diterima.', 409);
          const cfg = await attendance.config();
          const checked = new Set();
          for (const slot of schedules.rows) {
            const group = await attendance.groupedSlots(slot, date, cfg);
            const key = group.map(entry => num(entry.id)).sort((a, b) => a - b).join(',');
            if (checked.has(key)) continue;
            checked.add(key);
            const window = await attendance.windowFor(slot, date, cfg, group);
            if (!window.sesi || window.kalender || dayOf(date) !== num(slot.hari)
              || (date === attendance.today() && window.terkunci)) {
              throw bad('Salah satu sesi sudah berakhir atau tidak berlaku. Permintaan tidak dapat diterima.', 409);
            }
            const targetIds = new Set(rows.filter(entry => num(entry.dari_guru) === num(root.ke_guru))
              .map(entry => num(entry.jadwal_id)));
            if (type === 'lainnya' && date === attendance.today() && group.some(entry => targetIds.has(num(entry.id)))) {
              const start = attendance.minuteOf(window.sesi.mulai);
              if (start === null || attendance.minuteOf(attendance.now().slice(11)) >= start) {
                throw bad('Jadwal guru tujuan sudah dimulai. Permintaan tukar tidak dapat diterima.', 409);
              }
            }
          }
        }
        const scheduled = await schedulesForRequest(rows);
        if (type === 'lainnya' && scheduled.some(slot => num(slot.hari) !== dayOf(dates[0]))) {
          throw bad('Kedua slot tukar hari yang sama harus berada pada hari dan tanggal pilihan.', 409);
        }
      }
      const note = clean(source.catatan).slice(0, 240);
      await postgres.query(
        `UPDATE jadwal_tukar SET status=$1,catatan_putus=$2,diputus_at=$3,diputus_oleh=$4,diputus_nama=$5,updated_at=$3
         WHERE COALESCE(permintaan_id,id)=$6 AND status='pending'`,
        [status, note, now, num(user.id), clean(user.nama), rootId]
      );
      if (status === 'diterima') {
        for (const row of rows) {
          await postgres.query(
            `DELETE FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=$2 AND status='alpha' AND validasi::text ~ '"auto"\\s*:\\s*true'`,
            [clean(row.tanggal), num(row.jadwal_id)]
          );
          await postgres.query(
            `UPDATE jadwal_tukar SET status='ditolak',catatan_putus='Slot sudah masuk ke pertukaran lain yang diterima',
             diputus_at=$1,diputus_oleh=$2,diputus_nama=$3,updated_at=$1
             WHERE tanggal=$4 AND jadwal_id=$5 AND status='pending'
             AND COALESCE(permintaan_id,id)<>$6`,
            [now, num(user.id), clean(user.nama), clean(row.tanggal), num(row.jadwal_id), rootId]
          );
        }
      }
      return { root, rows, status };
    });
    const [slot, from, to, subject] = await Promise.all([
      attendance.schedule(num(outcome.root.jadwal_id)),
      postgres.query('SELECT nama FROM users WHERE id=$1', [num(outcome.root.dari_guru)]),
      postgres.query('SELECT nama FROM users WHERE id=$1', [num(outcome.root.ke_guru)]),
      postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(outcome.root.mapel_id)])
    ]);
    await audit(tenantId, user, 'UBAH', 'absensi_guru',
      `${outcome.status === 'diterima' ? 'Menerima' : outcome.status === 'ditolak' ? 'Menolak' : 'Membatalkan'} tukar jadwal ${subject.rows[0]?.nama || 'mapel'} sesi ${slot && slot.sesi || '-'} (${outcome.root.tanggal}): ${from.rows[0]?.nama || '-'} → ${to.rows[0]?.nama || '-'}`, ip);
    return {
      ok: true, status: outcome.status,
      pesan: outcome.status === 'diterima'
        ? `Permintaan diterima — jadwal ${from.rows[0]?.nama || 'guru'} dan ${to.rows[0]?.nama || 'guru'} saling bertukar mapel pada pekan ini; pekan berikutnya kembali normal.`
        : outcome.status === 'ditolak' ? 'Permintaan tukar jadwal ditolak. Jadwal tetap seperti semula.'
          : 'Permintaan tukar jadwal dibatalkan.'
    };
  }

  async function schedulesForRequest(rows) {
    const ids = [...new Set(rows.map(row => num(row.jadwal_id)))];
    return (await postgres.query('SELECT id,hari FROM jadwal WHERE id=ANY($1::bigint[])', [ids])).rows;
  }

  async function checkCancelable(requestId) {
    const rows = await groupRows(requestId);
    const cfg = await attendance.config();
    for (const item of rows) {
      const date = clean(item.tanggal);
      if (date < attendance.today()) return 'Tanggal pertukaran sudah terlewat dan tidak dapat dibatalkan.';
      if (!await noBlockingRecords(date, [num(item.jadwal_id)], true)) {
        return 'Pertukaran tidak dapat dibatalkan karena salah satu sesi sudah mulai diabsen.';
      }
      if (date === attendance.today()) {
        const row = await attendance.schedule(num(item.jadwal_id));
        const window = row && await attendance.windowFor(row, date, cfg);
        const now = attendance.minuteOf(attendance.now().slice(11));
        const close = attendance.minuteOf(window && window.tutup);
        if (!window || !window.sesi || close === null || now > close) {
          return 'Pertukaran tidak dapat dibatalkan setelah jam salah satu sesi berakhir.';
        }
      }
    }
    return '';
  }

  async function pendingCancellation(tenantId) {
    const result = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,j.hari,j.sesi,j.kelas_ids
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       WHERE t.status='diterima' AND t.jenis='tukar' AND t.pembatalan_status='pending'
       AND (t.permintaan_id IS NULL OR t.permintaan_id=t.id) ORDER BY t.pembatalan_diminta_at DESC LIMIT 50`
    );
    return { ok: true, permintaan: result.rows.map(item => ({ ...item, kelas_ids: idsOf(item) })) };
  }

  async function requestCancellation(tenantId, user, selectedId, ip, audit) {
    const result = await postgres.transaction(async () => {
      const selected = await postgres.query('SELECT * FROM jadwal_tukar WHERE id=$1 FOR UPDATE', [num(selectedId)]);
      const item = selected.rows[0];
      if (!item) throw bad('Pertukaran jadwal tidak ditemukan.', 404);
      const rootId = num(item.permintaan_id) || num(item.id);
      const rootQuery = await postgres.query('SELECT * FROM jadwal_tukar WHERE id=$1 FOR UPDATE', [rootId]);
      const root = rootQuery.rows[0];
      if (!root || root.status !== 'diterima' || clean(root.jenis || 'tukar') !== 'tukar') {
        throw bad('Hanya pertukaran guru yang sudah disetujui yang dapat dimintakan pembatalan.', 409);
      }
      const group = await groupRows(rootId);
      if (!group.some(row => num(row.dari_guru) === num(user.id) || num(row.ke_guru) === num(user.id))) {
        throw bad('Hanya guru yang terlibat dalam pertukaran ini yang dapat meminta pembatalan.', 403);
      }
      if (root.pembatalan_status === 'pending') throw bad('Permintaan pembatalan pertukaran ini masih menunggu persetujuan sekolah.', 409);
      const locked = await checkCancelable(rootId);
      if (locked) throw bad(locked, 409);
      const now = attendance.now();
      await postgres.query(
        `UPDATE jadwal_tukar SET pembatalan_status='pending',pembatalan_oleh=$1,pembatalan_nama=$2,
         pembatalan_diminta_at=$3,pembatalan_diputus_at=NULL,pembatalan_diputus_oleh=NULL,
         pembatalan_diputus_nama=NULL,pembatalan_catatan='' WHERE id=$4`,
        [num(user.id), clean(user.nama), now, rootId]
      );
      return rootId;
    });
    await audit(tenantId, user, 'TAMBAH', 'absensi_guru', `Meminta pembatalan pertukaran jadwal #${result}`, ip);
    return {
      ok: true, status: 'pending',
      pesan: 'Permintaan pembatalan dikirim. Pertukaran tetap berlaku sampai disetujui pihak sekolah.'
    };
  }

  async function decideCancellation(tenantId, user, source, ip, audit) {
    const id = num(source.id);
    const action = clean(source.aksi).toLowerCase();
    if (!['setujui', 'tolak'].includes(action)) throw bad('Pilih setujui atau tolak pembatalan.');
    const result = await postgres.transaction(async () => {
      const query = await postgres.query('SELECT * FROM jadwal_tukar WHERE id=$1 FOR UPDATE', [id]);
      const root = query.rows[0];
      if (!root) throw bad('Pertukaran jadwal tidak ditemukan.', 404);
      if (root.status !== 'diterima' || root.pembatalan_status !== 'pending') {
        throw bad('Permintaan pembatalan ini sudah tidak menunggu keputusan.', 409);
      }
      if (action === 'setujui') {
        const locked = await checkCancelable(id);
        if (locked) throw bad(locked, 409);
        await postgres.query(
          `UPDATE jadwal_tukar SET status='batal',catatan_putus=$1,diputus_at=$2,diputus_oleh=$3,
           diputus_nama=$4,updated_at=$2 WHERE COALESCE(permintaan_id,id)=$5 AND status='diterima'`,
          [`Pembatalan pertukaran disetujui oleh ${clean(user.nama) || 'pihak sekolah'}`,
            attendance.now(), num(user.id), clean(user.nama), id]
        );
      }
      await postgres.query(
        `UPDATE jadwal_tukar SET pembatalan_status=$1,pembatalan_diputus_at=$2,
         pembatalan_diputus_oleh=$3,pembatalan_diputus_nama=$4,pembatalan_catatan=$5 WHERE id=$6`,
        [action === 'setujui' ? 'disetujui' : 'ditolak', attendance.now(), num(user.id),
          clean(user.nama), clean(source.catatan).slice(0, 240), id]
      );
      return action;
    });
    await audit(tenantId, user, 'UBAH', 'absensi_guru',
      `${result === 'setujui' ? 'Menyetujui' : 'Menolak'} pembatalan pertukaran jadwal #${id}`, ip);
    return {
      ok: true, status: result === 'setujui' ? 'batal' : 'diterima',
      pesan: result === 'setujui'
        ? 'Pembatalan disetujui. Jadwal kembali ke guru dan mata pelajaran semula.'
        : 'Permintaan pembatalan ditolak. Pertukaran tetap berlaku.'
    };
  }

  return Object.freeze({
    inTenant: (tenantId, fn) => postgres.withSchema(postgres.schemaForTenantId(tenantId), fn),
    candidate, create, list, requestDecision, pendingCancellation,
    requestCancellation, decideCancellation
  });
}

module.exports = { createPostgresTukarData };
