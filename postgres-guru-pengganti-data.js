'use strict';

function createPostgresGuruPenggantiData(postgres, attendance) {
  if (!postgres || typeof postgres.query !== 'function' || !attendance) {
    throw new TypeError('Service guru pengganti PostgreSQL tidak lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const num = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const bad = (message, statusCode = 400) => attendance.fail(statusCode, message);
  const idsOf = row => attendance.kelasIdsOf(row);
  const isoDate = value => {
    const date = clean(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(`${date}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  };
  const dateLabel = value => new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric'
  }).format(new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`));
  const dayNames = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const isSupervisor = user => attendance.parseRoles(user).some(role =>
    ['admin', 'wakasek_kurikulum', 'kepala_sekolah', 'kesiswaan'].includes(role));
  const isOffice = user => attendance.parseRoles(user).some(role =>
    ['admin', 'kepala_sekolah', 'wakasek_kurikulum'].includes(role));

  async function inTenant(tenantId, fn) {
    return postgres.withSchema(postgres.schemaForTenantId(tenantId), fn);
  }
  async function yearRows(yearId, date = null) {
    const rows = date ? await attendance.schedulesForDate(date, yearId) : await postgres.query(
      `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
       FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=j.guru_id
       WHERE j.ta_id=$1 ORDER BY j.hari,j.sesi,j.id`, [yearId]
    ).then(result => result.rows);
    const classIds = [...new Set(rows.flatMap(idsOf))];
    const classes = classIds.length
      ? (await postgres.query('SELECT id,nama,tingkat,wali_id,tahun_ajaran_id FROM kelas WHERE id=ANY($1::bigint[])', [classIds])).rows
      : [];
    const map = new Map(classes.map(item => [num(item.id), item]));
    return rows.map(row => {
      const ids = idsOf(row);
      return {
        ...row, kelas_ids: ids,
        kelas: ids.map(id => map.get(id)).filter(Boolean),
        kelas_nama: ids.map(id => map.get(id)?.nama).filter(Boolean).join(', ')
      };
    });
  }
  async function allRowsFallback(yearId, date = null) {
    let rows = await yearRows(yearId, date);
    let usedYear = num(yearId);
    if (!rows.length) {
      const years = await postgres.query(
        'SELECT id FROM tahun_ajaran WHERE id<>$1 ORDER BY CASE WHEN aktif=1 THEN 0 ELSE 1 END,id DESC', [usedYear]
      );
      for (const year of years.rows) {
        const next = await yearRows(num(year.id), date);
        if (next.length) { rows = next; usedYear = num(year.id); break; }
      }
    }
    return { rows, yearId: usedYear };
  }
  async function usersForCandidate(rows, source) {
    const sourceSessions = new Set(Array.isArray(source.sesi_ids)
      ? source.sesi_ids.map(num) : [num(source.sesi)]);
    const busy = new Set(rows.filter(row => sourceSessions.has(num(row.sesi)))
      .map(row => num(row.guru_id)).filter(Boolean));
    const sameClass = new Set(rows.filter(row => idsOf(row).some(id => idsOf(source).includes(id)))
      .map(row => num(row.guru_id)).filter(Boolean));
    const candidates = await postgres.query(
      'SELECT id,nama,nip,username,role,roles,jabatan FROM users WHERE aktif=1 ORDER BY nama'
    );
    return candidates.rows.filter(user => num(user.id) !== num(source.guru_id)).map(user => {
      const unavailable = busy.has(num(user.id));
      const roles = attendance.parseRoles(user);
      return {
        id: num(user.id), nama: user.nama || '', nip: user.nip || '',
        jabatan: user.jabatan || '', role_label: roles.join(', '),
        sibuk: unavailable, kelas_sama: sameClass.has(num(user.id)), bisa: !unavailable
      };
    }).sort((a, b) => Number(b.bisa) - Number(a.bisa)
      || Number(b.kelas_sama) - Number(a.kelas_sama)
      || String(a.nama).localeCompare(String(b.nama)));
  }
  async function activeAssignment(date, ids) {
    if (!ids.length) return new Map();
    const result = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,m.kode AS mapel_kode
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id
       WHERE t.tanggal=$1 AND t.status='diterima' AND t.jadwal_id=ANY($2::bigint[])
       ORDER BY CASE WHEN t.jenis='penugasan' THEN 0 ELSE 1 END,t.id DESC`,
      [date, ids]
    );
    return new Map(result.rows.map(row => [num(row.jadwal_id), row]));
  }
  async function rowGroup(row, date, rows, cfg) {
    const currentRows = rows || await attendance.schedulesForDate(date, num(row.ta_id));
    return attendance.groupedSlots(row, date, cfg || await attendance.config());
  }
  async function classesOf(rows) {
    const ids = [...new Set(rows.flatMap(idsOf))];
    if (!ids.length) return [];
    return (await postgres.query('SELECT id,nama,tingkat,tahun_ajaran_id,wali_id FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY nama', [ids])).rows;
  }
  async function nonAttendanceRows(date) {
    const [leaves, records] = await Promise.all([
      postgres.query(
        `SELECT z.*,u.nama AS guru_nama,m.nama AS mapel_nama,j.sesi,j.hari,j.kelas_ids
         FROM absensi_guru_izin z JOIN jadwal j ON j.id=z.jadwal_id
         LEFT JOIN users u ON u.id=z.guru_id LEFT JOIN mapel m ON m.id=j.mapel_id
         WHERE z.tanggal=$1 ORDER BY j.sesi`, [date]
      ),
      postgres.query(
        `SELECT g.id,g.jadwal_id,g.guru_id,g.status,g.catatan,g.waktu_submit,u.nama AS guru_nama,
         m.nama AS mapel_nama,j.sesi,j.hari,j.kelas_ids
         FROM absensi_guru g JOIN jadwal j ON j.id=g.jadwal_id
         LEFT JOIN users u ON u.id=g.guru_id LEFT JOIN mapel m ON m.id=j.mapel_id
         WHERE g.tanggal=$1 AND g.status IN ('izin','sakit','alpha')
         AND NOT EXISTS(SELECT 1 FROM absensi_guru_izin z WHERE z.tanggal=g.tanggal AND z.jadwal_id=g.jadwal_id)
         ORDER BY j.sesi`, [date]
      )
    ]);
    return [...leaves.rows, ...records.rows].map(row => ({
      ...row, kelas_ids: idsOf(row), guru_id: num(row.guru_id), jadwal_id: num(row.jadwal_id)
    }));
  }
  async function historicalRows(query, date, yearId, user) {
    const period = ['mingguan', 'bulanan', 'tahun', 'custom', 'semua'].includes(clean(query.riwayat_periode))
      ? clean(query.riwayat_periode) : 'bulanan';
    const reference = isoDate(query.riwayat_tanggal) ? clean(query.riwayat_tanggal) : date;
    let from = reference, to = reference;
    if (period === 'mingguan') {
      const start = new Date(`${reference}T00:00:00.000Z`);
      start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
      from = start.toISOString().slice(0, 10);
      const end = new Date(`${from}T00:00:00.000Z`);
      end.setUTCDate(end.getUTCDate() + 6);
      to = end.toISOString().slice(0, 10);
    } else if (period === 'bulanan') {
      from = `${reference.slice(0, 7)}-01`;
      to = new Date(Date.UTC(Number(reference.slice(0, 4)), Number(reference.slice(5, 7)), 0))
        .toISOString().slice(0, 10);
    } else if (period === 'tahun') {
      const year = await postgres.query('SELECT tanggal_mulai,tanggal_selesai FROM tahun_ajaran WHERE id=$1', [yearId]);
      from = year.rows[0]?.tanggal_mulai || '0000-01-01';
      to = year.rows[0]?.tanggal_selesai || '9999-12-31';
    } else if (period === 'custom') {
      const a = isoDate(query.riwayat_dari) ? clean(query.riwayat_dari) : reference;
      const b = isoDate(query.riwayat_sampai) ? clean(query.riwayat_sampai) : a;
      from = a <= b ? a : b;
      to = a <= b ? b : a;
    } else if (period === 'semua') {
      from = '0000-01-01'; to = '9999-12-31';
    }
    const result = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,
       j.sesi,j.kelas_ids,j.mapel_id AS mapel_asal_id,ma.nama AS mapel_asal_nama
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       LEFT JOIN mapel ma ON ma.id=j.mapel_id
       WHERE t.tanggal BETWEEN $1 AND $2 ORDER BY t.created_at DESC,t.id DESC LIMIT 5000`,
      [from, to]
    );
    const joined = result.rows.map(row => ({ ...row, kelas_ids: idsOf(row), kelas_nama: '' }));
    const allClassIds = [...new Set(joined.flatMap(idsOf))];
    const classes = allClassIds.length
      ? (await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[])', [allClassIds])).rows : [];
    const classById = new Map(classes.map(item => [num(item.id), item.nama]));
    joined.forEach(row => { row.kelas_nama = idsOf(row).map(id => classById.get(id)).filter(Boolean).join(', '); });
    const keyOf = row => num(row.permintaan_id) ? `p:${num(row.permintaan_id)}`
      : `${row.jenis || 'tukar'}|${row.created_at}|${row.dari_guru}|${row.ke_guru}`;
    const groups = new Map();
    for (const row of joined) {
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const resultRows = [];
    const q = clean(query.riwayat_q).toLowerCase();
    for (const members of groups.values()) {
      const primary = members.find(row => num(row.id) === (num(row.permintaan_id) || num(row.id))) || members[0];
      const classNames = [...new Set(members.map(row => row.kelas_nama).filter(Boolean))];
      const subjects = [...new Set(members.map(row => row.mapel_nama || row.mapel_asal_nama).filter(Boolean))];
      const classesForGroup = members.flatMap(idsOf);
      const guruMatch = !num(query.riwayat_guru) || members.some(row =>
        num(row.dari_guru) === num(query.riwayat_guru) || num(row.ke_guru) === num(query.riwayat_guru));
      const classMatch = !num(query.riwayat_kelas) || classesForGroup.includes(num(query.riwayat_kelas));
      const subjectMatch = !num(query.riwayat_mapel) || members.some(row =>
        num(row.mapel_id) === num(query.riwayat_mapel) || num(row.mapel_asal_id) === num(query.riwayat_mapel));
      const queryMatch = !q || members.some(row =>
        `${row.dari_nama} ${row.ke_nama} ${row.mapel_nama} ${row.mapel_asal_nama} ${row.kelas_nama}`.toLowerCase().includes(q));
      const visible = isSupervisor(user) || members.some(row =>
        num(row.dari_guru) === num(user.id) || num(row.ke_guru) === num(user.id));
      if (!guruMatch || !classMatch || !subjectMatch || !queryMatch || !visible) continue;
      resultRows.push({
        ...primary, group_ids: members.map(row => num(row.jadwal_id)),
        jumlah_slot: members.length, riwayat_ids: members.map(row => num(row.id)),
        kelas_nama: classNames.join(', '), mapel_nama: subjects.join(' ↔ '),
        mapel_asal_nama: primary.mapel_asal_nama || '',
        pasangan_sesi: members.filter(row => num(row.id) !== num(primary.id)).map(row => row.sesi).filter(Boolean).join(', ')
      });
    }
    return {
      rows: resultRows,
      filter: {
        periode: period, dari: from, sampai: to, kelas: num(query.riwayat_kelas),
        guru: num(query.riwayat_guru), mapel: num(query.riwayat_mapel)
      }
    };
  }

  async function overview(tenantId, query, user) {
    const date = isoDate(query.tanggal) ? clean(query.tanggal) : attendance.today();
    const year = await attendance.resolveTa(query.ta);
    const cfg = await attendance.config();
    const selected = await allRowsFallback(year, date);
    const rows = selected.rows.filter(row => num(row.hari) === attendance.dayOf(date));
    const classes = await classesOf(rows);
    const allIds = rows.map(row => num(row.id));
    const [abs, leave, assignment, unavailable, history] = await Promise.all([
      allIds.length ? postgres.query('SELECT * FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, allIds]) : { rows: [] },
      allIds.length ? postgres.query('SELECT * FROM absensi_guru_izin WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, allIds]) : { rows: [] },
      activeAssignment(date, allIds),
      nonAttendanceRows(date),
      historicalRows(query, date, year, user)
    ]);
    const absMap = new Map(abs.rows.map(row => [num(row.jadwal_id), row]));
    const leaveMap = new Map(leave.rows.map(row => [num(row.jadwal_id), row]));
    const classById = new Map(classes.map(item => [num(item.id), item]));
    const currentMinute = attendance.minuteOf(attendance.now().slice(11));
    const slots = [];
    for (const row of rows) {
      const group = await attendance.groupedSlots(row, date, cfg);
      const change = assignment.get(num(row.id)) || null;
      const record = absMap.get(num(row.id)) || null;
      const absence = leaveMap.get(num(row.id))
        || (record && ['izin', 'sakit', 'alpha'].includes(clean(record.status)) ? record : null);
      const window = await attendance.windowFor(row, date, cfg, group);
      const mapelId = num(change && change.mapel_id) || num(row.mapel_id);
      const substituteName = change ? clean(change.ke_nama) : '';
      slots.push({
        jadwal_id: num(row.id), sesi: num(row.sesi),
        label_sesi: window.sesi
          ? `Jam ke-${window.sesi.no}${window.sesi_akhir && window.sesi_akhir.no !== window.sesi.no ? `–${window.sesi_akhir.no}` : ''}`
          : `Sesi ${row.sesi}`,
        jam: window.sesi ? `${window.sesi.mulai}–${window.selesai}` : '',
        group_ids: group.map(item => num(item.id)), kelas_ids: idsOf(row),
        istirahat: !!(window.sesi && window.sesi.istirahat), mapel_id: mapelId,
        mapel_nama: change && change.mapel_nama || row.mapel_nama || '',
        kelas_nama: row.kelas_nama || '', guru_id: num(row.guru_id), guru_nama: row.guru_nama || '',
        guru_efektif_id: change ? num(change.ke_guru) : num(row.guru_id),
        guru_efektif_nama: substituteName || row.guru_nama || '',
        absensi: record ? {
          status: record.status, waktu: record.waktu_submit || '', oleh: record.guru_id,
          materi: record.materi || '', catatan: record.catatan || '', foto_url: record.foto_url || ''
        } : null,
        izin: absence ? { status: absence.status, catatan: absence.catatan || '', waktu: absence.waktu_submit || '' } : null,
        pengganti: change ? {
          id: num(change.id), jenis: change.jenis || 'tukar', dari_guru: change.dari_guru,
          dari_nama: change.dari_nama || '', ke_guru: change.ke_guru, ke_nama: change.ke_nama || '',
          alasan: change.alasan || '', dibuat_nama: change.dibuat_nama || '', dibuat_at: change.created_at || ''
        } : null,
        perlu_pengganti: !!absence && ['izin', 'sakit', 'alpha'].includes(clean(absence.status).toLowerCase()),
        window: {
          aktif: !!window.aktif, alasan: window.alasan || '', selesai: window.selesai || '',
          lewat: date < attendance.today() || (date === attendance.today()
            && attendance.minuteOf(window.tutup) !== null && currentMinute > attendance.minuteOf(window.tutup))
        }
      });
    }
    const teacherFilter = num(query.guru), classFilter = num(query.kelas);
    const visible = isSupervisor(user) ? slots : slots.filter(item => num(item.guru_efektif_id) === num(user.id));
    const shownSlots = visible.filter(item =>
      (!teacherFilter || num(item.guru_efektif_id) === teacherFilter || num(item.guru_id) === teacherFilter)
      && (!classFilter || item.kelas_ids.includes(classFilter)));
    const notPresent = isSupervisor(user) ? unavailable.filter(item =>
      (!teacherFilter || num(item.guru_id) === teacherFilter)
      && (!classFilter || idsOf(item).includes(classFilter))) : [];
    const teachers = isSupervisor(user)
      ? (await postgres.query('SELECT id,nama,nip,username,role,roles,jabatan FROM users WHERE aktif=1 ORDER BY nama')).rows
      : [];
    const allClasses = isSupervisor(user)
      ? (await postgres.query('SELECT id,nama,tingkat,tahun_ajaran_id AS ta_id FROM kelas ORDER BY nama')).rows
      : [];
    const subjects = isSupervisor(user)
      ? (await postgres.query('SELECT id,kode,nama,aktif FROM mapel ORDER BY nama')).rows : [];
    const crossCandidateSource = { hari: attendance.dayOf(date), sesi: -1, kelas_ids: [], guru_id: -1 };
    const availableAll = isSupervisor(user) ? await usersForCandidate(rows, crossCandidateSource) : [];
    return {
      ok: true, tanggal: date, tanggal_label: dateLabel(date), hari: attendance.dayOf(date),
      hari_label: dayNames[attendance.dayOf(date)] || '', hari_ini: date === attendance.today(),
      sekarang: attendance.now().slice(11, 16), slots: shownSlots, tidak_hadir: notPresent,
      riwayat: isSupervisor(user) ? history.rows : history.rows.filter(item =>
        num(item.ke_guru) === num(user.id) || num(item.dari_guru) === num(user.id)),
      guru: teachers, kelas: allClasses, mapel: subjects, filter_riwayat: history.filter,
      jurnal_min: cfg.jurnalMin,
      config: { jurnal_min: cfg.jurnalMin, foto_wajib: cfg.fotoWajib ? 1 : 0,
        max_upload_kb: Math.max(64, num((await attendance.settings()).upload_max_kb) || 2048) },
      jumlah_slot: shownSlots.length, jumlah_pengganti: shownSlots.filter(item => item.pengganti).length,
      jumlah_perlu: isSupervisor(user) ? shownSlots.filter(item => item.perlu_pengganti && !item.pengganti).length : 0,
      kandidat_semua: availableAll.map(item => ({ ...item, sibuk: false, bisa: true }))
    };
  }

  async function candidates(tenantId, query) {
    const row = await attendance.schedule(num(query.jadwal_id));
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    const date = isoDate(query.tanggal) ? clean(query.tanggal) : attendance.today();
    const cfg = await attendance.config();
    const year = num(row.ta_id) || await attendance.resolveTa(query.ta);
    const all = await yearRows(year);
    const group = await attendance.groupedSlots(row, date, cfg);
    const window = await attendance.windowFor(row, date, cfg, group);
    const allDay = all.filter(item => num(item.hari) === num(row.hari));
    const sameDaySessionIds = group.map(item => num(item.sesi));
    const busy = new Set(allDay.filter(item => sameDaySessionIds.includes(num(item.sesi))
      && !group.some(slot => num(slot.id) === num(item.id))).map(item => num(item.guru_id)));
    const candidates = await usersForCandidate(allDay, { ...row, sesi_ids: group.map(item => num(item.sesi)) });
    const actual = candidates.map(item => ({
      ...item,
      sibuk: item.sibuk || busy.has(num(item.id)),
      bisa: item.bisa && !busy.has(num(item.id))
    }));
    const subject = await postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(row.mapel_id)]);
    const teacher = await postgres.query('SELECT nama FROM users WHERE id=$1', [num(row.guru_id)]);
    const classes = await classesOf([row]);
    const change = (await activeAssignment(date, [num(row.id)])).get(num(row.id)) || null;
    return {
      ok: true, tanggal: date, tanggal_label: dateLabel(date),
      slot: {
        jadwal_id: num(row.id), sesi: num(row.sesi), group_ids: group.map(item => num(item.id)),
        label_sesi: window.sesi ? `Jam ke-${window.sesi.no}${window.sesi_akhir && window.sesi_akhir.no !== window.sesi.no ? `–${window.sesi_akhir.no}` : ''}` : `Sesi ${row.sesi}`,
        jam: window.sesi ? `${window.sesi.mulai}–${window.selesai}` : '',
        mapel_nama: subject.rows[0]?.nama || '', kelas_nama: idsOf(row).map(id => classes.find(item => num(item.id) === id)?.nama).filter(Boolean).join(', '),
        guru_id: num(row.guru_id), guru_nama: teacher.rows[0]?.nama || ''
      },
      kandidat: actual, pengganti: change
    };
  }

  async function assign(tenantId, user, source, ip, audit) {
    const row = await attendance.schedule(num(source.jadwal_id));
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    const date = isoDate(source.tanggal) ? clean(source.tanggal) : attendance.today();
    if (num(row.hari) !== attendance.dayOf(date)) {
      throw bad(`Slot ini untuk hari ${dayNames[num(row.hari)] || '-'}, bukan ${dayNames[attendance.dayOf(date)] || date}.`);
    }
    if (date < attendance.today()) throw bad('Guru pengganti tidak dapat ditunjuk untuk tanggal yang sudah lewat.', 403);
    const cfg = await attendance.config();
    const year = num(row.ta_id) || await attendance.resolveTa(source.ta);
    const all = await yearRows(year, date);
    const group = await attendance.groupedSlots(row, date, cfg);
    const window = await attendance.windowFor(row, date, cfg, group);
    if (!window.sesi || (date === attendance.today() && window.tutup
      && attendance.minuteOf(attendance.now().slice(11)) > attendance.minuteOf(window.tutup))) {
      throw bad('Jam pelajaran sudah berakhir. Guru pengganti tidak dapat ditunjuk atau diganti setelah sesi terlewat.', 403);
    }
    const substituteId = num(source.ke_guru);
    if (!substituteId) throw bad('Pilih guru pengganti terlebih dahulu.');
    const substitute = await postgres.query('SELECT * FROM users WHERE id=$1 AND aktif=1', [substituteId]);
    if (!substitute.rowCount) throw bad('Guru pengganti tidak ditemukan / tidak aktif.', 404);
    if (substituteId === num(row.guru_id)) throw bad('Guru pengganti tidak boleh guru pemilik slot.');
    const groupSessionIds = group.map(item => num(item.sesi));
    const conflict = all.find(item => groupSessionIds.includes(num(item.sesi))
      && num(item.guru_id) === substituteId && !group.some(slot => num(slot.id) === num(item.id)));
    if (conflict) {
      throw bad(`${substitute.rows[0].nama} sudah mengajar ${conflict.mapel_nama || 'mapel lain'} pada jam yang sama sehingga tidak dapat ditunjuk.`, 409);
    }
    const status = ['sakit', 'izin'].includes(clean(source.status).toLowerCase())
      ? clean(source.status).toLowerCase() : 'izin';
    const reason = clean(source.catatan || source.alasan).slice(0, 240);
    if (source.status && reason.length < 5) throw bad('Catatan sakit/izin wajib diisi minimal 5 karakter.');
    const ids = group.map(item => num(item.id));
    const currentAbsences = await postgres.query(
      'SELECT * FROM absensi_guru WHERE tanggal=$1 AND jadwal_id=ANY($2::bigint[])', [date, ids]
    );
    if (currentAbsences.rows.some(item => item.status === 'hadir')) {
      throw bad('Guru utama sudah check-in hadir. Penugasan pengganti tidak dapat menggantikan sesi yang sudah berjalan.', 409);
    }
    const existing = (await activeAssignment(date, ids)).get(num(row.id)) || null;
    const now = attendance.now();
    let mainId = 0;
    await postgres.transaction(async () => {
      await postgres.query('SELECT id FROM jadwal WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
      for (const slot of group) {
        await postgres.query(
          `UPDATE jadwal_tukar SET status='batal',catatan_putus='Diganti dengan penunjukan baru',
           diputus_at=$1,diputus_oleh=$2,diputus_nama=$3,updated_at=$1
           WHERE jadwal_id=$4 AND tanggal=$5 AND status='diterima'`,
          [now, num(user.id), clean(user.nama), num(slot.id), date]
        );
        const abs = currentAbsences.rows.find(item => num(item.jadwal_id) === num(slot.id));
        const statusAbsence = ['sakit', 'izin'].includes(clean(source.status).toLowerCase())
          ? status : abs && ['sakit', 'izin'].includes(clean(abs.status)) ? clean(abs.status) : status;
        const note = abs && !source.status && abs.catatan ? abs.catatan : reason;
        await postgres.query(
          `INSERT INTO absensi_guru_izin(jadwal_id,tanggal,ta_id,guru_id,status,catatan,materi,foto_url,waktu_submit,ip,validasi,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT(jadwal_id,tanggal) DO UPDATE SET guru_id=EXCLUDED.guru_id,status=EXCLUDED.status,
           catatan=EXCLUDED.catatan,materi=EXCLUDED.materi,foto_url=EXCLUDED.foto_url,
           waktu_submit=EXCLUDED.waktu_submit,ip=EXCLUDED.ip,validasi=EXCLUDED.validasi,updated_at=EXCLUDED.updated_at`,
          [num(slot.id), date, num(slot.ta_id) || year, num(slot.guru_id), statusAbsence, note,
            abs && abs.materi || '', abs && abs.foto_url || null, abs && abs.waktu_submit || now,
            abs && abs.ip || clean(ip), abs && abs.validasi || JSON.stringify({ sumber: 'penunjukan_pengganti', status: statusAbsence }),
            abs && abs.created_at || now, now]
        );
        if (abs) await postgres.query('DELETE FROM absensi_guru WHERE id=$1', [num(abs.id)]);
        const inserted = await postgres.query(
          `INSERT INTO jadwal_tukar(jadwal_id,tanggal,ta_id,dari_guru,ke_guru,mapel_id,alasan,status,jenis,
           dibuat_oleh,dibuat_nama,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,'diterima','penugasan',$8,$9,$10,$10) RETURNING id`,
          [num(slot.id), date, num(slot.ta_id) || year, num(slot.guru_id), substituteId,
            num(slot.mapel_id), reason, num(user.id), clean(user.nama), now]
        );
        if (num(slot.id) === num(row.id)) mainId = num(inserted.rows[0].id);
      }
    });
    const subject = await postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(row.mapel_id)]);
    const originalTeacher = await postgres.query('SELECT nama FROM users WHERE id=$1', [num(row.guru_id)]);
    await audit(tenantId, user, 'TAMBAH', 'jadwal',
      `Tunjuk guru pengganti ${subject.rows[0]?.nama || 'mapel'} ${group.length > 1 ? `sesi ${group[0].sesi}–${group[group.length - 1].sesi}` : `sesi ${row.sesi}`} (${date}): ${substitute.rows[0].nama} menggantikan ${originalTeacher.rows[0]?.nama || '-'}${existing ? ' (mengganti penugasan sebelumnya)' : ''}`, ip);
    const active = (await activeAssignment(date, [num(row.id)])).get(num(row.id)) || null;
    return {
      ok: true, id: mainId, tanggal: date, pengganti: active,
      pesan: `${substitute.rows[0].nama} ditunjuk sebagai guru pengganti ${group.length > 1 ? `pada rentang ${group[0].sesi}–${group[group.length - 1].sesi}` : `pada sesi ${row.sesi}`} (${date}). Semua slot dalam rentang ini berpindah ke akunnya.`
    };
  }

  async function historyDetail(user, selectedId) {
    const found = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,
       j.sesi,j.hari,j.kelas_ids,j.ta_id,j.mapel_id AS mapel_asal_id,ma.nama AS mapel_asal_nama
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       LEFT JOIN mapel ma ON ma.id=j.mapel_id WHERE t.id=$1`, [num(selectedId)]
    );
    const item = found.rows[0];
    if (!item) throw bad('Riwayat guru pengganti tidak ditemukan.', 404);
    if (!isSupervisor(user) && num(item.dari_guru) !== num(user.id) && num(item.ke_guru) !== num(user.id)) {
      throw bad('Anda hanya dapat melihat detail riwayat yang melibatkan akun Anda.', 403);
    }
    const root = num(item.permintaan_id) || num(item.id);
    const related = await postgres.query(
      `SELECT t.*,d.nama AS dari_nama,k.nama AS ke_nama,m.nama AS mapel_nama,
       j.sesi,j.hari,j.kelas_ids,j.ta_id,j.mapel_id AS mapel_asal_id,ma.nama AS mapel_asal_nama
       FROM jadwal_tukar t LEFT JOIN users d ON d.id=t.dari_guru LEFT JOIN users k ON k.id=t.ke_guru
       LEFT JOIN mapel m ON m.id=t.mapel_id LEFT JOIN jadwal j ON j.id=t.jadwal_id
       LEFT JOIN mapel ma ON ma.id=j.mapel_id WHERE COALESCE(t.permintaan_id,t.id)=$1
       ORDER BY t.tanggal,j.sesi,t.id`, [root]
    );
    const members = related.rows;
    const cfg = await attendance.config();
    const slotDetails = [];
    const groupRows = [];
    for (const member of members) {
      const row = await attendance.schedule(num(member.jadwal_id));
      if (!row) continue;
      groupRows.push(row);
      const sessionList = cfg.sessionsByDay[String(num(row.hari))] || cfg.sessions;
      const lesson = sessionList.find(value => num(value.idx) === num(row.sesi));
      const [abs, leave, session] = await Promise.all([
        attendance.teacherAttendance(num(row.id), clean(item.tanggal)),
        postgres.query('SELECT * FROM absensi_guru_izin WHERE jadwal_id=$1 AND tanggal=$2', [num(row.id), clean(item.tanggal)]),
        postgres.query('SELECT * FROM absensi_sesi WHERE jadwal_id=$1 AND tanggal=$2', [num(row.id), clean(item.tanggal)])
      ]);
      let studentPresence = null;
      if (session.rows[0]) {
        const detail = await attendance.studentSessionDetail(session.rows[0], false);
        const counts = { H: 0, S: 0, I: 0, A: 0, B: 0, belum: 0 };
        const students = detail.siswa.map(student => {
          const status = clean(student.status).toUpperCase();
          if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status]++;
          else counts.belum++;
          return {
            siswa_id: num(student.id), nama: student.nama || '', kelas_nama: student.kelas_nama || '',
            status, keterangan: student.keterangan || ''
          };
        });
        studentPresence = {
          sesi_id: num(session.rows[0].id), pencatat: session.rows[0].pencatat || '',
          total: students.length, tercatat: students.length - counts.belum, hitung: counts, siswa: students
        };
      }
      const mapel = await postgres.query('SELECT nama,kode FROM mapel WHERE id=$1', [num(member.mapel_id) || num(row.mapel_id)]);
      const absTeacher = abs ? {
        status: abs.status, status_label: ({ hadir: 'Hadir', sakit: 'Sakit', izin: 'Izin', alpha: 'Alpha' })[abs.status] || abs.status,
        guru_id: num(abs.guru_id), guru_nama: abs.guru_nama || '', waktu_submit: abs.waktu_submit || ''
      } : null;
      const leaveTeacher = leave.rows[0] ? {
        status: leave.rows[0].status, status_label: ({ hadir: 'Hadir', sakit: 'Sakit', izin: 'Izin', alpha: 'Alpha' })[leave.rows[0].status] || leave.rows[0].status,
        guru_id: num(leave.rows[0].guru_id), guru_nama: '', catatan: leave.rows[0].catatan || '',
        waktu_submit: leave.rows[0].waktu_submit || ''
      } : null;
      const classes = await classesOf([row]);
      slotDetails.push({
        jadwal_id: num(row.id), sesi: num(row.sesi),
        label_sesi: lesson ? lesson.no ? `Jam ke-${lesson.no}` : lesson.label : `Sesi ${row.sesi}`,
        jam: lesson ? `${lesson.mulai}–${lesson.selesai}` : '',
        mapel_nama: mapel.rows[0]?.nama || member.mapel_nama || member.mapel_asal_nama || '',
        mapel_kode: mapel.rows[0]?.kode || '', kelas_nama: idsOf(row).map(id => classes.find(item => num(item.id) === id)?.nama).filter(Boolean).join(', '),
        guru_absensi: absTeacher, guru_izin: leaveTeacher,
        jurnal: abs ? { materi: abs.materi || '', catatan: abs.catatan || '', foto_url: abs.foto_url || '' } : null,
        presensi_siswa: studentPresence
      });
    }
    const firstSession = groupRows.length ? (cfg.sessionsByDay[String(num(groupRows[0].hari))] || cfg.sessions)
      .find(value => num(value.idx) === num(groupRows[0].sesi)) : null;
    const lastRow = groupRows[groupRows.length - 1];
    const lastSession = lastRow ? (cfg.sessionsByDay[String(num(lastRow.hari))] || cfg.sessions)
      .find(value => num(value.idx) === num(lastRow.sesi)) : null;
    const classes = await classesOf(groupRows);
    const mapels = [...new Set(members.map(row => row.mapel_nama || row.mapel_asal_nama).filter(Boolean))];
    return {
      ok: true,
      riwayat: {
        id: num(item.id), tanggal: item.tanggal, status: item.status, jenis: item.jenis || 'tukar',
        dari_nama: item.dari_nama || 'Guru', ke_nama: item.ke_nama || 'Guru',
        alasan: item.alasan || '', catatan_putus: item.catatan_putus || '',
        dibuat_nama: item.dibuat_nama || '', dibuat_at: item.created_at || '',
        kelas_nama: [...new Set(classes.map(value => value.nama))].join(', '),
        mapel_nama: mapels.join(' ↔ '),
        label_sesi: groupRows.length > 1 ? `Jam ke-${firstSession && firstSession.no}–${lastSession && lastSession.no}` : firstSession && firstSession.label || '',
        jam: firstSession && lastSession ? `${firstSession.mulai}–${lastSession.selesai}` : '', jumlah_slot: members.length
      },
      slots: slotDetails
    };
  }

  async function deleteHistory(tenantId, user, source, ip, audit) {
    const selectedIds = [...new Set((Array.isArray(source.ids) ? source.ids : [])
      .map(num).filter(id => id > 0))];
    if (!selectedIds.length) throw bad('Pilih minimal satu riwayat yang dapat dihapus.');
    if (selectedIds.length > 500) throw bad('Maksimal 500 baris riwayat dapat dihapus sekaligus.');
    const deletedCount = await postgres.transaction(async () => {
      const selected = await postgres.query('SELECT * FROM jadwal_tukar WHERE id=ANY($1::bigint[]) FOR UPDATE', [selectedIds]);
      if (selected.rowCount !== selectedIds.length) throw bad('Sebagian riwayat yang dipilih tidak ditemukan.', 404);
      const allIds = new Set();
      for (const row of selected.rows) {
        const rootId = num(row.permintaan_id) || num(row.id);
        const related = await postgres.query(
          'SELECT id,status FROM jadwal_tukar WHERE COALESCE(permintaan_id,id)=$1 FOR UPDATE', [rootId]
        );
        if (related.rows.some(item => !['batal', 'ditolak'].includes(clean(item.status)))) {
          throw bad('Riwayat yang masih aktif atau menunggu tidak dapat dihapus. Batalkan atau selesaikan prosesnya terlebih dahulu.', 409);
        }
        related.rows.forEach(item => allIds.add(num(item.id)));
      }
      if (allIds.size > 1000) throw bad('Pilihan mencakup terlalu banyak baris riwayat.');
      const ids = [...allIds];
      if (ids.length) await postgres.query('DELETE FROM jadwal_tukar WHERE id=ANY($1::bigint[])', [ids]);
      return ids.length;
    });
    await audit(tenantId, user, 'HAPUS', 'jadwal', `Hapus ${deletedCount} baris riwayat guru piket/pengganti`, ip);
    return { ok: true, dihapus: deletedCount, pesan: `${deletedCount} baris riwayat dihapus.` };
  }

  async function cancelAssignment(tenantId, user, assignmentId, ip, audit) {
    const counts = await postgres.transaction(async () => {
      const selected = await postgres.query('SELECT * FROM jadwal_tukar WHERE id=$1 FOR UPDATE', [num(assignmentId)]);
      const item = selected.rows[0];
      if (!item) throw bad('Penugasan tidak ditemukan.', 404);
      if (item.status !== 'diterima') throw bad('Penugasan ini sudah tidak aktif.', 409);
      if (clean(item.jenis || '') !== 'penugasan') throw bad('Hanya penugasan guru pengganti yang dapat dibatalkan dari menu ini.');
      const siblings = item.created_at
        ? await postgres.query(
          `SELECT * FROM jadwal_tukar WHERE tanggal=$1 AND created_at=$2 AND dari_guru=$3 AND ke_guru=$4
           AND jenis='penugasan' AND status='diterima' FOR UPDATE`,
          [item.tanggal, item.created_at, num(item.dari_guru), num(item.ke_guru)]
        ) : { rows: [item] };
      let studentsDeleted = 0, sessionsDeleted = 0, journalsDeleted = 0;
      for (const assignment of siblings.rows) {
        const scheduleId = num(assignment.jadwal_id);
        const [absResult, leaveResult, sessionResult] = await Promise.all([
          postgres.query('SELECT * FROM absensi_guru WHERE jadwal_id=$1 AND tanggal=$2', [scheduleId, item.tanggal]),
          postgres.query('SELECT * FROM absensi_guru_izin WHERE jadwal_id=$1 AND tanggal=$2', [scheduleId, item.tanggal]),
          postgres.query('SELECT id FROM absensi_sesi WHERE jadwal_id=$1 AND tanggal=$2', [scheduleId, item.tanggal])
        ]);
        const abs = absResult.rows[0] || null;
        const originalLeave = leaveResult.rows[0] || null;
        if (abs && num(abs.guru_id) !== num(assignment.ke_guru) && num(abs.guru_id) !== num(assignment.dari_guru)) {
          throw bad('Data absensi pada sesi berubah. Muat ulang halaman sebelum membatalkan penugasan.', 409);
        }
        const sessionIds = sessionResult.rows.map(row => num(row.id));
        if (sessionIds.length) {
          const studentRows = await postgres.query('SELECT id FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[])', [sessionIds]);
          const attendanceIds = studentRows.rows.map(row => num(row.id));
          if (attendanceIds.length) {
            await postgres.query("DELETE FROM kejadian WHERE sumber='absensi' AND ref_id=ANY($1::bigint[])", [attendanceIds]);
            const removed = await postgres.query('DELETE FROM absensi_siswa WHERE id=ANY($1::bigint[])', [attendanceIds]);
            studentsDeleted += removed.rowCount;
          }
          await postgres.query('DELETE FROM absensi_pencatat WHERE sesi_id=ANY($1::bigint[])', [sessionIds]);
          const removedSessions = await postgres.query('DELETE FROM absensi_sesi WHERE id=ANY($1::bigint[])', [sessionIds]);
          sessionsDeleted += removedSessions.rowCount;
        }
        if (abs && num(abs.guru_id) === num(assignment.ke_guru)) {
          if (clean(abs.materi)) journalsDeleted++;
          const uploadIds = [...new Set([num(abs.foto_id), ...(
            await postgres.query("SELECT id FROM uploads WHERE ref_tabel='absensi_guru' AND ref_id=$1", [num(abs.id)])
          ).rows.map(row => num(row.id))].filter(Boolean))];
          if (uploadIds.length) await postgres.query('DELETE FROM uploads WHERE id=ANY($1::bigint[])', [uploadIds]);
          await postgres.query('DELETE FROM absensi_guru WHERE id=$1', [num(abs.id)]);
        }
        await postgres.query(
          `UPDATE jadwal_tukar SET status='batal',catatan_putus=$1,diputus_at=$2,diputus_oleh=$3,
           diputus_nama=$4,updated_at=$2 WHERE id=$5`,
          [`Dibatalkan oleh ${clean(user.nama) || 'sekolah'}`, attendance.now(), num(user.id), clean(user.nama), num(assignment.id)]
        );
        if (originalLeave) {
          const exists = await postgres.query('SELECT id FROM absensi_guru WHERE jadwal_id=$1 AND tanggal=$2', [scheduleId, item.tanggal]);
          if (!exists.rowCount) {
            await postgres.query(
              `INSERT INTO absensi_guru(jadwal_id,tanggal,guru_id,ta_id,status,materi,catatan,foto_url,foto_id,
               waktu_submit,ip,validasi,created_at,updated_at)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10,$11,$12,$13)`,
              [scheduleId, originalLeave.tanggal, num(originalLeave.guru_id), num(originalLeave.ta_id) || null,
                originalLeave.status, originalLeave.materi || '', originalLeave.catatan || '',
                originalLeave.foto_url || null, originalLeave.waktu_submit || '', originalLeave.ip || '',
                originalLeave.validasi || '', originalLeave.created_at || attendance.now(), attendance.now()]
            );
          }
          await postgres.query('DELETE FROM absensi_guru_izin WHERE id=$1', [num(originalLeave.id)]);
        }
      }
      return { studentsDeleted, sessionsDeleted, journalsDeleted, item, siblingCount: siblings.rows.length };
    });
    const [schedule, subject, substitute] = await Promise.all([
      attendance.schedule(num(counts.item.jadwal_id)),
      postgres.query('SELECT nama FROM mapel WHERE id=$1', [num(counts.item.mapel_id)]),
      postgres.query('SELECT nama FROM users WHERE id=$1', [num(counts.item.ke_guru)])
    ]);
    await audit(tenantId, user, 'UBAH', 'jadwal',
      `Batalkan penunjukan guru pengganti ${subject.rows[0]?.nama || 'mapel'} sesi ${schedule && schedule.sesi || '-'} (${counts.item.tanggal}): ${substitute.rows[0]?.nama || '-'}; hapus ${counts.studentsDeleted} presensi siswa dan ${counts.journalsDeleted} jurnal`, ip);
    return {
      ok: true, presensi_siswa_dihapus: counts.studentsDeleted,
      sesi_dihapus: counts.sessionsDeleted, jurnal_dihapus: counts.journalsDeleted,
      pesan: `Penunjukan ${substitute.rows[0]?.nama || 'guru pengganti'} dibatalkan. Presensi siswa dan jurnal pengganti dihapus; status guru semula dipulihkan.`
    };
  }

  return Object.freeze({
    inTenant, overview, candidates, assign, historyDetail, deleteHistory, cancelAssignment
  });
}

module.exports = { createPostgresGuruPenggantiData };
