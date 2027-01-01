'use strict';

const timetableEngine = require('./timetable').susunJadwal;

function createPostgresTimetableData(postgres, identity, tenantData, dbm, options = {}) {
  if (!postgres || typeof postgres.query !== 'function' || typeof postgres.withSchema !== 'function'
    || typeof identity?.recordTenantAudit !== 'function'
    || typeof tenantData?.resolveYear !== 'function' || !dbm) {
    throw new TypeError('Service AI timetable PostgreSQL tidak lengkap.');
  }

  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const generate = typeof options.generate === 'function' ? options.generate : timetableEngine;
  const defaults = dbm.JADWAL_AI_ATURAN_DEFAULT;
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const num = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const bad = (message, statusCode = 400, extra = {}) =>
    Object.assign(new Error(message), { statusCode, ...extra });
  const parseArray = value => {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string') return [];
    try {
      const parsed = JSON.parse(value || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) { return []; }
  };
  const parseDays = value => [...new Set(parseArray(value).map(Number)
    .filter(day => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
  const parseIds = value => [...new Set(parseArray(value).map(Number)
    .filter(id => Number.isSafeInteger(id) && id > 0))];
  const inTenant = (tenantId, fn) =>
    postgres.withSchema(postgres.schemaForTenantId(tenantId), fn);
  const audit = (tenantId, user, action, description, ip) =>
    identity.recordTenantAudit(tenantId, user, action, 'jadwal', description, ip || '');
  const setting = async key => {
    const result = await postgres.query('SELECT value FROM settings WHERE key=$1', [key]);
    return result.rows[0]?.value || '';
  };
  const saveSetting = async (key, value) => postgres.query(
    `INSERT INTO settings(key,value) VALUES($1,$2)
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
    [key, value]
  );

  function normalizedConfig(raw) {
    let saved = {};
    try { saved = JSON.parse(raw || '{}') || {}; } catch (_) { saved = {}; }
    const supplied = saved.aturan && typeof saved.aturan === 'object' ? saved.aturan : {};
    const aturan = {};
    for (const [key, fallback] of Object.entries(defaults)) {
      const value = supplied[key];
      aturan[key] = value === undefined || value === null || value === ''
        ? fallback : (value === 1 || value === '1' || value === true || String(value).toLowerCase() === 'true' ? 1 : 0);
    }
    aturan.hormati_ruang = 1;
    const seed = Number(saved.seed);
    return {
      aturan, mode: String(saved.mode) === 'ganti' ? 'ganti' : 'tambah',
      kelas_ids: [...new Set((Array.isArray(saved.kelas_ids) ? saved.kelas_ids : [])
        .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))],
      seed: Number.isFinite(seed) && seed > 0 ? Math.floor(seed) : 0,
      diperbarui: String(saved.diperbarui || '')
    };
  }

  async function resolveYear(tenantId, requested) {
    const result = await tenantData.resolveYear(tenantId, requested);
    const id = num(result && result.selected && result.selected.id);
    if (!id) throw bad('Tahun pelajaran belum tersedia.');
    return id;
  }

  async function context(tenantId, requestedYear) {
    const [taId, scheduleSettings, rawConfig, rawLast] = await Promise.all([
      resolveYear(tenantId, requestedYear),
      tenantData.scheduleSettings(tenantId),
      setting('jadwal_ai_cfg'),
      setting('jadwal_ai_terakhir')
    ]);
    const cfg = scheduleSettings.config || {};
    const [allClasses, mapelResult, roomResult, userResult, targetResult, assignmentResult,
      loadResult, scheduleResult] = await Promise.all([
      postgres.query('SELECT id,nama,tingkat,tahun_ajaran_id AS ta_id FROM kelas ORDER BY urut,tingkat,nama'),
      postgres.query(`SELECT m.id,m.kode,m.nama,m.kelompok,m.urut,m.max_jam_hari,m.aktif,m.ruang_id,
          r.nama AS ruang_wajib_nama,r.aktif AS ruang_wajib_aktif
        FROM mapel m LEFT JOIN jadwal_ruang r ON r.id=m.ruang_id ORDER BY m.urut,m.nama`),
      postgres.query('SELECT * FROM jadwal_ruang ORDER BY aktif DESC,jenis,nama'),
      postgres.query('SELECT id,nama,username,jabatan,role,roles,nip,aktif FROM users WHERE aktif=1 ORDER BY nama'),
      postgres.query('SELECT guru_id,target_minggu,target_bulan,max_jam,tidak_hadir,catatan FROM guru_jam_target'),
      postgres.query('SELECT guru_id,mapel_id FROM guru_mapel ORDER BY id'),
      postgres.query(`SELECT b.*,k.nama AS kelas_nama,k.tingkat,k.tahun_ajaran_id,
          m.nama AS mapel_nama,m.kode AS mapel_kode,m.max_jam_hari,m.urut AS mapel_urut,
          u.nama AS guru_nama
        FROM jadwal_beban b LEFT JOIN kelas k ON k.id=b.kelas_id
        LEFT JOIN mapel m ON m.id=b.mapel_id LEFT JOIN users u ON u.id=b.guru_id
        ORDER BY k.tahun_ajaran_id,k.urut,k.tingkat,k.nama,m.urut,m.nama`),
      postgres.query('SELECT * FROM jadwal WHERE ta_id=$1 ORDER BY hari,sesi,id', [taId])
    ]);

    let classes = allClasses.rows.filter(row => !row.ta_id || num(row.ta_id) === taId);
    if (!classes.length) classes = allClasses.rows;
    const classMap = new Map(classes.map(row => [num(row.id), row]));
    const mapel = mapelResult.rows.map(row => ({
      ...row, id: num(row.id), urut: num(row.urut), max_jam_hari: num(row.max_jam_hari),
      aktif: num(row.aktif), ruang_id: num(row.ruang_id),
      ruang_wajib_nama: row.ruang_wajib_nama || '',
      ruang_wajib_aktif: num(row.ruang_wajib_aktif)
    }));
    const mapelMap = new Map(mapel.map(row => [row.id, row]));
    const rooms = roomResult.rows.map(row => ({ ...row, id: num(row.id), aktif: num(row.aktif), kapasitas: num(row.kapasitas) }));
    const targetMap = new Map(targetResult.rows.map(row => [num(row.guru_id), row]));
    const assignments = new Map();
    for (const row of assignmentResult.rows) {
      const id = num(row.guru_id);
      if (!assignments.has(id)) assignments.set(id, []);
      assignments.get(id).push(num(row.mapel_id));
    }
    const schedule = scheduleResult.rows.map(row => ({ ...row, kelas_ids: parseIds(row.kelas_ids) }));
    const hoursByTeacher = new Map();
    const placedByClassSubject = new Map();
    for (const row of schedule) {
      const teacherId = num(row.guru_id);
      if (teacherId) hoursByTeacher.set(teacherId, (hoursByTeacher.get(teacherId) || 0) + 1);
      for (const classId of row.kelas_ids) {
        const key = `${classId}:${num(row.mapel_id)}`;
        placedByClassSubject.set(key, (placedByClassSubject.get(key) || 0) + 1);
      }
    }
    const guru = userResult.rows.map(row => {
      const target = targetMap.get(num(row.id)) || {};
      return {
        guru_id: num(row.id), nama: row.nama, username: row.username, nip: row.nip || '',
        jabatan: row.jabatan || '', role: row.role, roles: parseArray(row.roles),
        target_minggu: num(target.target_minggu), target_bulan: num(target.target_bulan),
        max_jam: num(target.max_jam), tidak_hadir: parseDays(target.tidak_hadir),
        catatan: target.catatan || '', mapel: (assignments.get(num(row.id)) || []).map(id => {
          const subject = mapelMap.get(id) || {};
          return { id, nama: subject.nama || '', kode: subject.kode || '' };
        }),
        jam_minggu: hoursByTeacher.get(num(row.id)) || 0,
        batas: num(target.max_jam) || num(target.target_minggu)
      };
    });
    const beban = loadResult.rows.map(row => {
      const count = placedByClassSubject.get(`${num(row.kelas_id)}:${num(row.mapel_id)}`) || 0;
      return {
        ...row, kelas_id: num(row.kelas_id), mapel_id: num(row.mapel_id), guru_id: num(row.guru_id),
        jam_minggu: num(row.jam_minggu), terpasang: count,
        kurang: Math.max(0, num(row.jam_minggu) - count),
        guru_terpasang: [...new Set(schedule.filter(slot => slot.kelas_ids.includes(num(row.kelas_id))
          && num(slot.mapel_id) === num(row.mapel_id)).map(slot => num(slot.guru_id)).filter(Boolean))],
        ruang_terpasang: schedule.find(slot => slot.kelas_ids.includes(num(row.kelas_id))
          && num(slot.mapel_id) === num(row.mapel_id))?.ruang || ''
      };
    });
    let last = null;
    try { last = JSON.parse(rawLast || 'null'); } catch (_) { last = null; }
    return {
      taId, cfg, classes: classes.map(row => ({ ...row, id: num(row.id), ta_id: num(row.ta_id) })),
      mapel, guru, beban, rooms, schedule, pengaturan: normalizedConfig(rawConfig), last: last || {}
    };
  }

  function buildInput(data, body = {}) {
    const saved = data.pengaturan;
    const aturan = Object.assign({}, saved.aturan,
      body.aturan && typeof body.aturan === 'object' ? body.aturan : {});
    aturan.hormati_ruang = 1;
    const mode = ['tambah', 'ganti'].includes(String(body.mode))
      ? String(body.mode) : saved.mode;
    const requested = Array.isArray(body.kelas_ids) ? body.kelas_ids
      : saved.kelas_ids;
    const selected = [...new Set(requested.map(Number)
      .filter(id => Number.isSafeInteger(id) && data.classes.some(row => row.id === id)))];
    const seed = Number(body.seed) || saved.seed || 0;
    return {
      taId: data.taId, cfg: data.cfg, kelas: data.classes, mapel: data.mapel,
      guru: data.guru, beban: data.beban, ruang: data.rooms, aturan, mode,
      kelasIds: selected.length ? selected : data.classes.map(row => row.id),
      seed, jadwal: data.schedule,
      aturanBersih: Object.fromEntries(Object.entries(aturan).filter(([key]) => !key.startsWith('_')))
    };
  }

  async function configuration(tenantId, query = {}) {
    return inTenant(tenantId, async () => {
      const data = await context(tenantId, query.ta);
      const firstDay = Array.isArray(data.cfg.hari) && data.cfg.hari.length ? data.cfg.hari[0] : 1;
      const daySessions = data.cfg.sesiHari && data.cfg.sesiHari[firstDay] || data.cfg.sesi || [];
      return {
        ok: true, ta_id: data.taId, hari_label: dbm.HARI_LABEL,
        hari: data.cfg.hari || [], sesi: data.cfg.sesi || [], sesi_hari: data.cfg.sesiHari || {},
        batas_guru_hari: num(data.cfg.maxGuruJam) || 8,
        batas_mapel_hari: num(data.cfg.maxMapelJam) || 2,
        aturan_default: defaults, pengaturan: data.pengaturan,
        kelas: data.classes, mapel: data.mapel, guru: data.guru, beban: data.beban, ruang: data.rooms,
        ringkasan: {
          beban_total: data.beban.reduce((sum, row) => sum + num(row.jam_minggu), 0),
          slot_terpasang: data.schedule.length,
          guru_terpakai: new Set(data.beban.map(row => num(row.guru_id)).filter(Boolean)).size,
          ruang_aktif: data.rooms.filter(row => num(row.aktif) === 1).length,
          hari: (data.cfg.hari || []).length,
          jam_per_hari: parseArray(daySessions).filter(row => !row.istirahat).length
        }
      };
    });
  }

  async function saveConfig(tenantId, user, source, ip = '') {
    return inTenant(tenantId, async () => {
      const body = source || {};
      const data = await context(tenantId, body.ta);
      const prior = data.pengaturan;
      const input = {
        aturan: { ...prior.aturan, ...(body.aturan && typeof body.aturan === 'object' ? body.aturan : {}) },
        mode: body.mode === undefined ? prior.mode : (String(body.mode) === 'ganti' ? 'ganti' : 'tambah'),
        kelas_ids: body.kelas_ids === undefined ? prior.kelas_ids : parseIds(body.kelas_ids),
        seed: body.seed === undefined ? prior.seed : (Number(body.seed) > 0 ? Math.floor(Number(body.seed)) : 0)
      };
      if (input.kelas_ids.some(id => !data.classes.some(row => row.id === id))) {
        throw bad('Satu atau lebih kelas tidak termasuk tahun pelajaran terpilih.');
      }
      const aturan = {};
      for (const [key, fallback] of Object.entries(defaults)) {
        const value = input.aturan[key];
        aturan[key] = value === undefined ? fallback
          : (value === 1 || value === '1' || value === true || String(value).toLowerCase() === 'true' ? 1 : 0);
      }
      aturan.hormati_ruang = 1;
      const saved = {
        aturan, mode: input.mode, kelas_ids: input.kelas_ids,
        seed: Number.isFinite(input.seed) ? input.seed : 0, diperbarui: now()
      };
      await postgres.transaction(async () => {
        await saveSetting('jadwal_ai_cfg', JSON.stringify(saved));
        await audit(tenantId, user, 'UBAH',
          `Konfigurasi AI Timetable: mode ${saved.mode}, ${saved.kelas_ids.length} kelas`, ip);
      });
      return { ok: true, pengaturan: saved };
    });
  }

  async function saveTeachers(tenantId, user, source, ip = '') {
    const items = Array.isArray(source.items) ? source.items : (source.guru_id ? [source] : []);
    if (!items.length) throw bad('Tidak ada data guru yang dikirim.');
    const rows = [];
    const seen = new Set();
    for (const item of items) {
      const guruId = num(item.guru_id);
      const max = Math.round(Number(item.max_jam) || 0);
      if (!guruId || seen.has(guruId)) throw bad('Guru tidak valid atau dikirim lebih dari satu kali.');
      if (max < 0 || max > 40) throw bad('Batas jam maksimal guru harus antara 0 dan 40.');
      seen.add(guruId);
      rows.push({ guruId, max, days: parseDays(item.tidak_hadir),
        catatan: clean(item.catatan).slice(0, 240) });
    }
    return inTenant(tenantId, async () => {
      await postgres.transaction(async () => {
        const valid = await postgres.query('SELECT id FROM users WHERE aktif=1 AND id=ANY($1::bigint[])', [[...seen]]);
        if (valid.rowCount !== seen.size) throw bad('Satu atau lebih guru tidak aktif atau tidak ditemukan.');
        for (const row of rows) await postgres.query(
          `INSERT INTO guru_jam_target(guru_id,target_minggu,target_bulan,max_jam,tidak_hadir,catatan,
             oleh,oleh_nama,created_at,updated_at)
           VALUES($1,0,0,$2,$3,$4,$5,$6,$7,$7)
           ON CONFLICT(guru_id) DO UPDATE SET max_jam=EXCLUDED.max_jam,
             tidak_hadir=EXCLUDED.tidak_hadir,catatan=EXCLUDED.catatan,
             oleh=EXCLUDED.oleh,oleh_nama=EXCLUDED.oleh_nama,updated_at=EXCLUDED.updated_at`,
          [row.guruId, row.max, JSON.stringify(row.days), row.catatan, num(user.id), clean(user.nama), now()]
        );
        await audit(tenantId, user, 'UBAH', `Batasan mengajar guru (AI): ${rows.length} guru diperbarui`, ip);
      });
      const data = await context(tenantId, source.ta);
      return { ok: true, jumlah: rows.length, guru: data.guru };
    });
  }

  async function saveLoads(tenantId, user, source, ip = '') {
    const items = Array.isArray(source.items) ? source.items
      : source.kelas_id && source.mapel_id ? [source] : [];
    if (!items.length) throw bad('Tidak ada baris beban yang dikirim.');
    const yearId = await resolveYear(tenantId, source.ta);
    const rows = [];
    for (const item of items) {
      const classId = num(item.kelas_id), subjectId = num(item.mapel_id);
      const hours = Math.round(Number(item.jam_minggu) || 0);
      if (!classId || !subjectId) throw bad('Kelas dan mata pelajaran pada beban wajib dipilih.');
      if (hours < 0 || hours > 40) throw bad('Beban jam per minggu harus antara 0 dan 40.');
      rows.push({
        classId, subjectId, hours, teacherId: num(item.guru_id),
        room: clean(item.ruang).slice(0, 40)
      });
    }
    return inTenant(tenantId, async () => {
      let added = 0, deleted = 0;
      await postgres.transaction(async () => {
        const [classes, subjects, teachers] = await Promise.all([
          postgres.query('SELECT id FROM kelas WHERE id=ANY($1::bigint[])', [[...new Set(rows.map(row => row.classId))]]),
          postgres.query('SELECT id FROM mapel WHERE id=ANY($1::bigint[])', [[...new Set(rows.map(row => row.subjectId))]]),
          rows.some(row => row.teacherId) ? postgres.query('SELECT id FROM users WHERE aktif=1 AND id=ANY($1::bigint[])',
            [[...new Set(rows.map(row => row.teacherId).filter(Boolean))]]) : { rows: [] }
        ]);
        const classIds = new Set(classes.rows.map(row => num(row.id)));
        const subjectIds = new Set(subjects.rows.map(row => num(row.id)));
        const teacherIds = new Set(teachers.rows.map(row => num(row.id)));
        for (const row of rows) {
          if (!classIds.has(row.classId) || !subjectIds.has(row.subjectId)) {
            throw bad('Satu atau lebih kelas atau mata pelajaran tidak ditemukan.');
          }
          if (row.teacherId && !teacherIds.has(row.teacherId)) throw bad('Guru pengampu tidak aktif atau tidak ditemukan.');
          if (row.hours === 0) {
            const result = await postgres.query(
              'DELETE FROM jadwal_beban WHERE kelas_id=$1 AND mapel_id=$2', [row.classId, row.subjectId]
            );
            deleted += result.rowCount;
          } else {
            await postgres.query(
              `INSERT INTO jadwal_beban(ta_id,kelas_id,mapel_id,guru_id,jam_minggu,ruang,created_at,updated_at)
               VALUES($1,$2,$3,$4,$5,$6,$7,$7)
               ON CONFLICT(kelas_id,mapel_id) DO UPDATE SET ta_id=EXCLUDED.ta_id,guru_id=EXCLUDED.guru_id,
                 jam_minggu=EXCLUDED.jam_minggu,ruang=EXCLUDED.ruang,updated_at=EXCLUDED.updated_at`,
              [yearId, row.classId, row.subjectId, row.teacherId || null, row.hours, row.room, now()]
            );
            added++;
          }
        }
        await audit(tenantId, user, added ? 'UBAH' : 'HAPUS',
          `Beban mengajar AI: ${added} baris disimpan, ${deleted} dihapus`, ip);
      });
      const data = await context(tenantId, source.ta);
      return { ok: true, masuk: added, hapus: deleted, dilewati: 0, beban: data.beban };
    });
  }

  async function synchronizeLoads(tenantId, user, source, ip = '') {
    const yearId = await resolveYear(tenantId, source.ta);
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        'SELECT ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,ruang FROM jadwal WHERE ta_id=$1 AND mapel_id IS NOT NULL',
        [yearId]
      );
      const grouped = new Map();
      for (const row of result.rows) for (const classId of parseIds(row.kelas_ids)) {
        const key = `${classId}:${num(row.mapel_id)}`;
        const current = grouped.get(key) || {
          kelas_id: classId, mapel_id: num(row.mapel_id), guru_id: num(row.guru_id),
          jam_minggu: 0, ruang: row.ruang || ''
        };
        current.jam_minggu++;
        if (!current.guru_id) current.guru_id = num(row.guru_id);
        grouped.set(key, current);
      }
      const items = [...grouped.values()];
      if (!items.length) throw bad('Belum ada slot jadwal yang dapat disinkronkan.');
      return saveLoads(tenantId, user, { ta: yearId, items }, ip);
    });
  }

  async function saveRoom(tenantId, user, source, ip = '') {
    const data = source || {};
    const name = clean(data.nama).slice(0, 60);
    if (!name) throw bad('Nama ruangan wajib diisi.');
    const types = ['kelas', 'lab', 'lapangan', 'aula', 'lain'];
    const type = types.includes(String(data.jenis)) ? String(data.jenis) : 'kelas';
    const capacity = Math.max(0, Math.min(5000, Math.round(Number(data.kapasitas) || 0)));
    const active = data.aktif === 0 || data.aktif === '0' || data.aktif === false ? 0 : 1;
    const note = clean(data.catatan).slice(0, 200);
    const id = num(data.id);
    return inTenant(tenantId, async () => {
      let roomId = id;
      await postgres.transaction(async () => {
        const duplicate = await postgres.query(
          'SELECT id FROM jadwal_ruang WHERE lower(nama)=lower($1) AND id<>$2', [name, id]
        );
        if (duplicate.rowCount) throw bad(`Ruang "${name}" sudah ada.`);
        if (id) {
          const current = await postgres.query('SELECT * FROM jadwal_ruang WHERE id=$1 FOR UPDATE', [id]);
          const room = current.rows[0];
          if (!room) throw bad('Ruang tidak ditemukan.', 404);
          if (!active) {
            const uses = await postgres.query(
              `SELECT (SELECT COUNT(*) FROM mapel WHERE ruang_id=$1) AS mapel,
                (SELECT COUNT(*) FROM jadwal_beban WHERE lower(trim(ruang))=lower(trim($2))) AS beban,
                (SELECT COUNT(*) FROM jadwal WHERE lower(trim(ruang))=lower(trim($2))) AS slot`,
              [id, room.nama]
            );
            const used = uses.rows[0] || {};
            if (num(used.mapel) || num(used.beban) || num(used.slot)) {
              throw bad(`Ruang "${room.nama}" tidak dapat dinonaktifkan saat masih diwajibkan mapel atau dipakai jadwal.`, 409);
            }
          }
          await postgres.query(
            `UPDATE jadwal_ruang SET nama=$1,jenis=$2,kapasitas=$3,aktif=$4,catatan=$5,updated_at=$6 WHERE id=$7`,
            [name, type, capacity, active, note, now(), id]
          );
          if (String(room.nama).toLowerCase() !== name.toLowerCase()) {
            await postgres.query('UPDATE jadwal SET ruang=$1 WHERE lower(trim(ruang))=lower(trim($2))', [name, room.nama]);
            await postgres.query('UPDATE jadwal_beban SET ruang=$1 WHERE lower(trim(ruang))=lower(trim($2))', [name, room.nama]);
          }
        } else {
          const inserted = await postgres.query(
            `INSERT INTO jadwal_ruang(nama,jenis,kapasitas,aktif,catatan,created_at,updated_at)
             VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING id`,
            [name, type, capacity, active, note, now()]
          );
          roomId = num(inserted.rows[0].id);
        }
        await audit(tenantId, user, id ? 'UBAH' : 'TAMBAH', `Ruang/lab ${id ? 'diperbarui' : 'baru'}: ${name}`, ip);
      });
      const rows = await postgres.query('SELECT * FROM jadwal_ruang ORDER BY aktif DESC,jenis,nama');
      return { ok: true, id: roomId, ruang: rows.rows };
    });
  }

  async function deleteRoom(tenantId, user, roomId, ip = '') {
    return inTenant(tenantId, async () => {
      const result = await postgres.transaction(async () => {
        const selected = await postgres.query('SELECT * FROM jadwal_ruang WHERE id=$1 FOR UPDATE', [num(roomId)]);
        const room = selected.rows[0];
        if (!room) throw bad('Ruang tidak ditemukan.', 404);
        const usage = await postgres.query(
          `SELECT (SELECT COUNT(*) FROM jadwal_beban WHERE lower(trim(ruang))=lower($1)) AS beban,
            (SELECT COUNT(*) FROM mapel WHERE ruang_id=$2) AS mapel,
            (SELECT COUNT(*) FROM jadwal WHERE lower(trim(ruang))=lower($1)) AS slot`,
          [room.nama, num(room.id)]
        );
        const counts = usage.rows[0] || {};
        const messages = [];
        if (num(counts.mapel)) messages.push(`${num(counts.mapel)} mapel mewajibkan ruangan ini`);
        if (num(counts.beban)) messages.push(`${num(counts.beban)} beban mengajar menggunakan ruangan ini`);
        if (num(counts.slot)) messages.push(`${num(counts.slot)} slot jadwal menggunakan ruangan ini`);
        if (messages.length) throw bad(`Ruang "${room.nama}" tidak dapat dihapus: ${messages.join(', ')}.`, 409);
        await postgres.query('DELETE FROM jadwal_ruang WHERE id=$1', [num(room.id)]);
        await audit(tenantId, user, 'HAPUS', `Ruang/lab dihapus (id ${num(room.id)})`, ip);
        return true;
      });
      const rooms = await postgres.query('SELECT * FROM jadwal_ruang ORDER BY aktif DESC,jenis,nama');
      return { ok: result, ruang: rooms.rows };
    });
  }

  async function generatePreview(tenantId, user, query, body, ip = '') {
    return inTenant(tenantId, async () => {
      const data = await context(tenantId, body.ta || query.ta);
      const input = buildInput(data, body);
      if (!input.kelasIds.length) throw bad('Pilih minimal satu kelas yang akan disusun.');
      const result = generate(input);
      result.aturan = input.aturanBersih;
      const last = {
        ta_id: input.taId, mode: input.mode, seed: input.seed, waktu: now(),
        terpasang: result.ringkasan.terpasang, total: result.ringkasan.total_unit,
        slot: result.slots.length, sisa: result.ringkasan.sisa
      };
      await postgres.transaction(async () => {
        await saveSetting('jadwal_ai_terakhir', JSON.stringify(last));
        await audit(tenantId, user, 'TA', `AI Timetable generate (mode ${input.mode}): ${last.terpasang}/${last.total} jam, ${last.slot} slot baru`, ip);
      });
      return { ok: true, hasil: result };
    });
  }

  function checkConflicts(input, result) {
    const removed = new Set(result.hapus.map(row => num(row.id)).filter(Boolean));
    const existing = input.jadwal.filter(row => !removed.has(num(row.id)));
    const conflicts = [];
    const label = day => dbm.HARI_LABEL[Number(day)] || 'hari tersebut';
    for (const slot of result.slots) {
      for (const row of existing) {
        if (num(row.hari) !== num(slot.hari) || num(row.sesi) !== num(slot.sesi)) continue;
        if (slot.kelas_ids.some(id => row.kelas_ids.includes(num(id)))) {
          conflicts.push({ jenis: 'kelas', pesan: `Kelas sudah terisi pada ${label(slot.hari)} sesi ${slot.sesi}.` });
        }
        if (num(slot.guru_id) && num(row.guru_id) === num(slot.guru_id)) {
          const teacher = input.guru.find(item => item.guru_id === num(row.guru_id));
          conflicts.push({ jenis: 'guru', pesan: `Guru ${teacher?.nama || ''} sudah mengajar pada ${label(slot.hari)} sesi ${slot.sesi}.` });
        }
        const room = clean(slot.ruang).toLowerCase(), existingRoom = clean(row.ruang).toLowerCase();
        if (room && existingRoom && room === existingRoom) {
          conflicts.push({ jenis: 'ruang', pesan: `Ruang "${slot.ruang}" sudah dipakai pada ${label(slot.hari)} sesi ${slot.sesi}.` });
        }
      }
    }
    const seen = new Set();
    for (const slot of result.slots) {
      for (const classId of slot.kelas_ids || []) {
        const key = `class:${slot.hari}:${slot.sesi}:${classId}`;
        if (seen.has(key)) conflicts.push({ jenis: 'kelas', pesan: `Usulan menempatkan kelas yang sama dua kali pada ${label(slot.hari)} sesi ${slot.sesi}.` });
        seen.add(key);
      }
      if (slot.guru_id) {
        const key = `teacher:${slot.hari}:${slot.sesi}:${slot.guru_id}`;
        if (seen.has(key)) conflicts.push({ jenis: 'guru', pesan: `Usulan menempatkan guru yang sama pada dua kelas di ${label(slot.hari)} sesi ${slot.sesi}.` });
        seen.add(key);
      }
      const room = clean(slot.ruang).toLowerCase();
      if (room) {
        const key = `room:${slot.hari}:${slot.sesi}:${room}`;
        if (seen.has(key)) conflicts.push({ jenis: 'ruang', pesan: `Usulan memakai ruangan yang sama dua kali pada ${label(slot.hari)} sesi ${slot.sesi}.` });
        seen.add(key);
      }
    }
    return conflicts;
  }

  async function deleteSlotCascade(row) {
    const sessions = await postgres.query('SELECT id FROM absensi_sesi WHERE jadwal_id=$1', [num(row.id)]);
    const ids = sessions.rows.map(item => num(item.id));
    await postgres.query('DELETE FROM absensi_guru WHERE jadwal_id=$1', [num(row.id)]);
    await postgres.query('DELETE FROM absensi_guru_izin WHERE jadwal_id=$1', [num(row.id)]);
    await postgres.query('DELETE FROM absensi_pencatat WHERE jadwal_id=$1', [num(row.id)]);
    if (ids.length) {
      const students = await postgres.query('SELECT id FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[])', [ids]);
      const studentIds = students.rows.map(item => num(item.id));
      if (studentIds.length) {
        await postgres.query("DELETE FROM kejadian WHERE sumber='absensi' AND ref_id=ANY($1::bigint[])", [studentIds]);
        await postgres.query('DELETE FROM absensi_siswa WHERE id=ANY($1::bigint[])', [studentIds]);
      }
      await postgres.query('DELETE FROM absensi_sesi WHERE id=ANY($1::bigint[])', [ids]);
    }
    await postgres.query('DELETE FROM jadwal_tukar WHERE jadwal_id=$1', [num(row.id)]);
    await postgres.query('DELETE FROM jadwal WHERE id=$1', [num(row.id)]);
  }

  async function apply(tenantId, user, query, body, ip = '') {
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const yearId = await resolveYear(tenantId, body.ta || query.ta);
      await postgres.query('LOCK TABLE jadwal IN SHARE ROW EXCLUSIVE MODE');
      const data = await context(tenantId, yearId);
      const input = buildInput(data, body);
      if (!input.kelasIds.length) throw bad('Pilih minimal satu kelas yang akan disusun.');
      if (!input.beban.length) throw bad('Beban mengajar (kelas × mata pelajaran) belum diisi.');
      const result = generate(input);
      result.aturan = input.aturanBersih;
      const conflicts = checkConflicts(input, result);
      if (conflicts.length) throw bad(conflicts[0].pesan, 409, { konflik: conflicts, jenis: 'bentrok' });
      if (!result.slots.length && !result.hapus.length) {
        throw bad('Tidak ada perubahan yang perlu diterapkan.', 400, { ringkasan: result.ringkasan });
      }
      let added = 0, deleted = 0;
      const deleteIds = new Set(result.hapus.map(row => num(row.id)).filter(Boolean));
      const deletions = deleteIds.size
        ? await postgres.query('SELECT * FROM jadwal WHERE ta_id=$1 AND id=ANY($2::bigint[]) FOR UPDATE',
          [input.taId, [...deleteIds]])
        : { rows: [] };
      for (const row of deletions.rows) {
        await deleteSlotCascade(row);
        deleted++;
      }
      for (const slot of result.slots) {
        const classIds = parseIds(slot.kelas_ids);
        const teacherId = num(slot.guru_id);
        const subjectId = num(slot.mapel_id);
        if (!classIds.length || !teacherId || !subjectId) continue;
        await postgres.query(
          `INSERT INTO jadwal(ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,ruang,merged,catatan,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)`,
          [input.taId, num(slot.hari), num(slot.sesi), subjectId, teacherId,
            JSON.stringify(classIds), clean(slot.ruang), classIds.length > 1 ? 1 : 0,
            'AI Timetable Generator', now()]
        );
        await postgres.query(
          `INSERT INTO guru_mapel(guru_id,mapel_id,created_at) VALUES($1,$2,$3)
           ON CONFLICT(guru_id,mapel_id) DO NOTHING`,
          [teacherId, subjectId, now()]
        );
        added++;
      }
      const summary = `AI Timetable apply: ${added} slot ditambahkan, ${deleted} slot dibongkar (mode ${input.mode}, ${result.ringkasan.terpasang}/${result.ringkasan.total_unit} jam)`;
      await audit(tenantId, user, 'UBAH', summary, ip);
      await saveSetting('jadwal_ai_terakhir', JSON.stringify({
        ta_id: input.taId, mode: input.mode, seed: input.seed, waktu: now(),
        terpasang: result.ringkasan.terpasang, total: result.ringkasan.total_unit,
        slot: added, sisa: result.ringkasan.sisa
      }));
      return {
        ok: true, masuk: added, dihapus: deleted, sisa: result.ringkasan.sisa,
        ringkasan: result.ringkasan,
        pesan: `Jadwal diterapkan: ${added} slot baru${deleted ? `, ${deleted} slot dibongkar` : ''}.`
      };
    }));
  }

  async function last(tenantId) {
    return inTenant(tenantId, async () => {
      const raw = await setting('jadwal_ai_terakhir');
      let info = null;
      try { info = JSON.parse(raw || 'null'); } catch (_) { info = null; }
      return { ok: true, info: info || {} };
    });
  }

  return Object.freeze({
    inTenant, configuration, saveConfig, saveTeachers, saveLoads, synchronizeLoads,
    saveRoom, deleteRoom, generatePreview, apply, last
  });
}

module.exports = { createPostgresTimetableData };
