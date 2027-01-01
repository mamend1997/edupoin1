'use strict';

function createPostgresScheduleData(postgres, identity, dbm, tenantData, options = {}) {
  if (!postgres || typeof postgres.withSchema !== 'function'
    || !identity || typeof identity.recordTenantAudit !== 'function'
    || !tenantData || typeof tenantData.resolveYear !== 'function') {
    throw new TypeError('Service jadwal PostgreSQL tidak lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const schemaFor = tenantId => postgres.schemaForTenantId(tenantId);
  const inTenant = (tenantId, fn) => postgres.withSchema(schemaFor(tenantId), fn);
  const bad = (message, statusCode = 400, extra = {}) =>
    Object.assign(new Error(message), { statusCode, ...extra });
  const int = value => {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : 0;
  };
  const bool = value => value === true || value === 1 || value === '1' || value === 'true';
  const parseIds = value => {
    let rows = value;
    if (typeof rows === 'string') {
      try { rows = JSON.parse(rows || '[]'); } catch (_) { rows = []; }
    }
    return Array.isArray(rows)
      ? [...new Set(rows.map(Number).filter(value => Number.isSafeInteger(value) && value > 0))]
      : [];
  };
  const sessionRows = config => {
    const rows = Array.isArray(config) ? config
      : config && Array.isArray(config.sesi) ? config.sesi : [];
    return rows.map((row, index) => ({
      ...row, idx: Number(row.idx) || index + 1, no: Number(row.no) || index + 1,
      istirahat: bool(row.istirahat)
    }));
  };
  const teacherBySubject = async subjectId => {
    const result = await postgres.query(
      `SELECT u.id,u.nama,u.username FROM guru_mapel gm JOIN users u ON u.id=gm.guru_id
       WHERE gm.mapel_id=$1 AND u.aktif=1 ORDER BY gm.id,u.id`, [subjectId]
    );
    return result.rows.map(row => ({ ...row, id: Number(row.id) }));
  };
  const audit = (tenantId, user, action, description, ip) =>
    identity.recordTenantAudit(tenantId, user, action, 'jadwal', description, ip || '');

  async function resolvedYear(tenantId, requested) {
    const year = await tenantData.resolveYear(tenantId, requested);
    const selected = year && year.selected;
    if (!selected) throw bad('Tahun pelajaran belum tersedia.', 400);
    return Number(selected.id);
  }

  async function scheduleContext(tenantId, requestedYear) {
    const [yearId, settings] = await Promise.all([
      resolvedYear(tenantId, requestedYear),
      tenantData.scheduleSettings(tenantId)
    ]);
    return { yearId, config: settings.config || {} };
  }

  async function slotRows(yearId, excludeId = 0) {
    const result = await postgres.query(
      `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
       FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id
       LEFT JOIN users u ON u.id=j.guru_id
       WHERE j.ta_id=$1 AND j.id<>$2 ORDER BY j.hari,j.sesi,j.id`,
      [yearId, excludeId]
    );
    return result.rows.map(row => ({ ...row, kelas_ids: parseIds(row.kelas_ids) }));
  }

  async function normalizeSlot(tenantId, source, requestedYear, excludeId = 0) {
    const data = source && typeof source === 'object' ? source : {};
    const { yearId, config } = await scheduleContext(tenantId, requestedYear);
    const day = Number(data.hari);
    const sessionId = Number(data.sesi);
    const subjectId = Number(data.mapel_id) || 0;
    let classIds = parseIds(data.kelas_ids);
    if (!classIds.length && data.kelas_id) classIds = parseIds([data.kelas_id]);
    if (!Number.isInteger(day) || day < 0 || day > 6
      || !(Array.isArray(config.hari) && config.hari.map(Number).includes(day))) {
      throw bad('Hari bukan hari pembelajaran aktif.');
    }
    if (!Number.isSafeInteger(sessionId) || sessionId < 1) throw bad('Sesi jam pelajaran tidak valid.');
    const sessions = sessionRows(config.sesiHari && config.sesiHari[day] || config.sesi);
    const session = sessions.find(row => Number(row.idx) === sessionId);
    if (!session || session.istirahat) throw bad('Pilih sesi jam pelajaran yang aktif (bukan waktu istirahat).');
    if (!classIds.length) throw bad('Pilih minimal satu kelas.');
    if (classIds.length > 50) throw bad('Maksimal 50 kelas dapat digabung dalam satu slot.');

    const classes = await postgres.query(
      `SELECT id,nama,tahun_ajaran_id FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY id`,
      [classIds]
    );
    if (classes.rows.length !== classIds.length) throw bad('Satu atau lebih kelas tidak ditemukan.');
    const outOfYear = classes.rows.filter(row =>
      row.tahun_ajaran_id && Number(row.tahun_ajaran_id) !== yearId);
    if (outOfYear.length) throw bad('Kelas harus berasal dari tahun pelajaran yang dipilih.');

    const subjects = await postgres.query(
      `SELECT m.id,m.nama,m.kode,m.aktif,m.max_jam_hari,m.ruang_id,r.nama AS ruang_nama,r.aktif AS ruang_aktif
       FROM mapel m LEFT JOIN jadwal_ruang r ON r.id=m.ruang_id WHERE m.id=$1`,
      [subjectId]
    );
    const subject = subjects.rows[0];
    if (!subject || Number(subject.aktif) !== 1) throw bad('Mata pelajaran tidak ditemukan atau nonaktif.');
    const teachers = await teacherBySubject(subjectId);
    let teacherId = Number(data.guru_id) || 0;
    if (teachers.length === 1) teacherId = teachers[0].id;
    else if (teachers.length > 1) {
      const current = excludeId
        ? await postgres.query('SELECT guru_id FROM jadwal WHERE id=$1 AND ta_id=$2', [excludeId, yearId])
        : { rows: [] };
      const currentId = Number(current.rows[0] && current.rows[0].guru_id) || 0;
      if (currentId && teachers.some(row => row.id === currentId)) teacherId = currentId;
      if (!teachers.some(row => row.id === teacherId)) {
        throw bad(`Pilih salah satu guru pengampu ${subject.nama}: ${teachers.map(row => row.nama).join(', ')}.`);
      }
    }
    const teacher = await postgres.query(
      'SELECT id,nama FROM users WHERE id=$1 AND aktif=1', [teacherId]
    );
    if (!teacherId || !teacher.rows.length) throw bad('Guru pengampu tidak ditemukan atau nonaktif.');

    let room = clean(data.ruang).slice(0, 80);
    if (Number(subject.ruang_id)) {
      if (!subject.ruang_nama || Number(subject.ruang_aktif) !== 1) {
        throw bad('Ruang wajib mata pelajaran tidak ditemukan atau sedang nonaktif.');
      }
      room = subject.ruang_nama;
    } else if (room) {
      const roomMaster = await postgres.query(
        'SELECT nama,aktif FROM jadwal_ruang WHERE lower(trim(nama))=lower(trim($1)) LIMIT 1', [room]
      );
      if (roomMaster.rows.length) {
        if (Number(roomMaster.rows[0].aktif) !== 1) throw bad('Ruang yang dipilih sedang nonaktif.');
        room = roomMaster.rows[0].nama;
      }
    }
    const conflicts = await slotRows(yearId, excludeId);
    const hard = [];
    const soft = [];
    for (const row of conflicts) {
      if (Number(row.hari) !== day || Number(row.sesi) !== sessionId) continue;
      if (row.kelas_ids.some(id => classIds.includes(id))) {
        hard.push({
          jenis: 'kelas',
          pesan: `Kelas ${classes.rows.filter(item => row.kelas_ids.includes(Number(item.id))).map(item => item.nama).join(', ')} sudah memiliki jadwal pada sesi ini.`
        });
      }
      if (Number(row.guru_id) === teacherId) {
        hard.push({ jenis: 'guru', pesan: `${teacher.rows[0].nama} sudah mengajar kelas lain pada sesi ini.` });
      }
      if (room && clean(row.ruang).toLowerCase() === room.toLowerCase()) {
        hard.push({ jenis: 'ruang', pesan: `Ruang "${room}" digunakan oleh ${row.mapel_nama || 'mapel lain'} di ${row.kelas_nama || 'kelas lain'} pada sesi yang sama.` });
      }
    }
    if (hard.length) throw bad(hard[0].pesan, 409, { konflik: hard, jenis: 'bentrok' });

    const maxMapel = Math.max(1, Number(config.maxMapelJam) || 2);
    const maxGuru = Math.max(1, Number(config.maxGuruJam) || 8);
    const subjectLimit = Math.min(maxMapel, Number(subject.max_jam_hari) || 99);
    for (const classId of classIds) {
      const mapelCount = conflicts.filter(row => Number(row.hari) === day
        && Number(row.mapel_id) === subjectId
        && Number(row.id) !== excludeId && row.kelas_ids.includes(classId)).length + 1;
      if (mapelCount > subjectLimit) {
        const className = (classes.rows.find(item => Number(item.id) === classId) || {}).nama || classId;
        soft.push({
          jenis: 'mapel-max',
          pesan: `Mapel ${subject.nama} menjadi ${mapelCount} jam di ${className} pada ${dbm.HARI_LABEL[day] || 'hari tersebut'} (batas ${subjectLimit} jam/hari).`
        });
      }
    }
    const teacherCount = conflicts.filter(row => Number(row.hari) === day && Number(row.guru_id) === teacherId).length;
    if (teacherCount + 1 > maxGuru) {
      soft.push({
        jenis: 'guru-max',
        pesan: `Guru ini akan mengajar ${teacherCount + 1} jam pada ${dbm.HARI_LABEL[day] || 'hari tersebut'} (batas ${maxGuru} jam/hari).`
      });
    }
    const ignoreSoft = bool(data.abaikan);
    if (soft.length && !ignoreSoft) {
      throw bad(soft[0].pesan, 409, { konflik: soft, butuh_konfirmasi: true, jenis: 'peringatan' });
    }
    return {
      yearId, day, sessionId, subject, teacher: teacher.rows[0], teacherAssignments: teachers,
      classIds, room, note: clean(data.catatan).slice(0, 500), merged: classIds.length > 1,
      warnings: soft.map(item => item.pesan)
    };
  }

  async function saveSlot(tenantId, user, source, ip = '') {
    const data = source || {};
    const id = Number(data.id) || 0;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      let existingYear = 0;
      if (id) {
        const existing = await postgres.query('SELECT id,ta_id FROM jadwal WHERE id=$1 FOR UPDATE', [id]);
        if (!existing.rows.length) throw bad('Slot jadwal tidak ditemukan.', 404);
        existingYear = Number(existing.rows[0].ta_id) || 0;
      }
      const slot = await normalizeSlot(tenantId, data, data.ta, id);
      if (id && existingYear && existingYear !== slot.yearId) {
        throw bad('Slot tidak dapat dipindahkan ke tahun pelajaran lain. Buat slot baru pada tahun pelajaran tujuan.', 400);
      }
      const stamp = now();
      let slotId = id;
      if (id) {
        const updated = await postgres.query(
          `UPDATE jadwal SET ta_id=$1,hari=$2,sesi=$3,mapel_id=$4,guru_id=$5,
             kelas_ids=$6,ruang=$7,merged=$8,catatan=$9,updated_at=$10 WHERE id=$11 RETURNING id`,
          [slot.yearId, slot.day, slot.sessionId, Number(slot.subject.id), Number(slot.teacher.id),
            JSON.stringify(slot.classIds), slot.room, slot.merged ? 1 : 0, slot.note, stamp, id]
        );
        if (!updated.rows.length) throw bad('Slot jadwal tidak ditemukan.', 404);
      } else {
        const inserted = await postgres.query(
          `INSERT INTO jadwal(ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,ruang,merged,catatan,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id`,
          [slot.yearId, slot.day, slot.sessionId, Number(slot.subject.id), Number(slot.teacher.id),
            JSON.stringify(slot.classIds), slot.room, slot.merged ? 1 : 0, slot.note, stamp]
        );
        slotId = Number(inserted.rows[0].id);
      }
      if (!slot.teacherAssignments.length) {
        await postgres.query(
          `INSERT INTO guru_mapel(guru_id,mapel_id,created_at) VALUES($1,$2,$3)
           ON CONFLICT(guru_id,mapel_id) DO NOTHING`,
          [Number(slot.teacher.id), Number(slot.subject.id), stamp]
        );
      }
      const classNames = await postgres.query('SELECT nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY nama', [slot.classIds]);
      await audit(tenantId, user, id ? 'UBAH' : 'TAMBAH',
        `${id ? 'Ubah' : 'Tambah'} slot ${slot.subject.nama} · ${slot.teacher.nama} · ${classNames.rows.map(row => row.nama).join(', ')}` +
        (slot.warnings.length ? ` (${slot.warnings.length} peringatan dikonfirmasi)` : ''), ip);
      const warning = slot.teacherAssignments.length === 1
        && Number(data.guru_id) && Number(data.guru_id) !== Number(slot.teacher.id)
        ? [`Guru pengampu ${slot.subject.nama} dikunci ke ${slot.teacher.nama} sesuai Data Master Mata Pelajaran.`]
        : [];
      return {
        ok: true, id: slotId, guru_id: Number(slot.teacher.id), guru_nama: slot.teacher.nama,
        guru_pilihan: slot.teacherAssignments, ruang: slot.room,
        peringatan: [...warning, ...slot.warnings],
        pesan: `Jadwal disimpan — guru pengampu ${slot.teacher.nama}${slot.room ? ` · ruang ${slot.room}` : ''}.`
      };
    }));
  }

  async function moveSlot(tenantId, user, source, ip = '') {
    const data = source || {};
    const id = Number(data.id) || 0;
    if (!id) throw bad('Slot jadwal tidak dipilih.');
    const row = await inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT * FROM jadwal WHERE id=$1', [id]);
      return result.rows[0] || null;
    });
    if (!row) throw bad('Slot jadwal tidak ditemukan.', 404);
    return saveSlot(tenantId, user, {
      id, ta: data.ta || row.ta_id, hari: data.hari === undefined ? row.hari : data.hari,
      sesi: data.sesi === undefined ? row.sesi : data.sesi,
      mapel_id: row.mapel_id, guru_id: row.guru_id,
      kelas_ids: parseIds(row.kelas_ids), ruang: row.ruang, catatan: row.catatan,
      abaikan: data.abaikan
    }, ip);
  }

  async function duplicateSlot(tenantId, user, source, ip = '') {
    const data = source || {};
    const sourceId = int(data.id);
    if (!sourceId) throw bad('Slot jadwal yang akan diduplikasi tidak ditemukan.', 404);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query('SELECT * FROM jadwal WHERE id=$1 FOR SHARE', [sourceId]);
      const original = found.rows[0];
      if (!original) throw bad('Slot jadwal yang akan diduplikasi tidak ditemukan.', 404);
      const { config } = await scheduleContext(tenantId, original.ta_id);
      const day = data.hari === undefined || data.hari === null || data.hari === ''
        ? Number(original.hari) : Number(data.hari);
      if (!Number.isInteger(day) || day < 0 || day > 6) throw bad('Hari tujuan tidak valid.');
      const sessions = sessionRows(config.sesiHari && config.sesiHari[day] || config.sesi);
      let sessionId;
      if (data.sesi === undefined || data.sesi === null || data.sesi === '') {
        const position = sessions.findIndex(item => Number(item.idx) === Number(original.sesi));
        const next = (position >= 0 ? sessions.slice(position + 1) : sessions)
          .find(item => !item.istirahat);
        if (!next) throw bad('Tidak ada sesi berikutnya pada hari itu. Pilih hari/sesi tujuan secara manual.');
        sessionId = Number(next.idx);
      } else {
        sessionId = Number(data.sesi);
      }
      const target = sessions.find(item => Number(item.idx) === sessionId);
      if (!target) throw bad('Sesi tujuan tidak ada pada hari itu.');
      if (target.istirahat) throw bad(`Sesi "${target.label}" adalah waktu istirahat — tidak dapat diisi pelajaran.`);

      const slot = await normalizeSlot(tenantId, {
        ta: original.ta_id, hari: day, sesi: sessionId, mapel_id: original.mapel_id,
        guru_id: original.guru_id, kelas_ids: parseIds(original.kelas_ids),
        ruang: original.ruang, catatan: original.catatan, abaikan: true
      }, original.ta_id);
      const stamp = now();
      const inserted = await postgres.query(
        `INSERT INTO jadwal(ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,ruang,merged,catatan,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id`,
        [Number(original.ta_id), slot.day, slot.sessionId, Number(slot.subject.id), Number(slot.teacher.id),
          JSON.stringify(slot.classIds), slot.room, slot.merged ? 1 : 0, slot.note, stamp]
      );
      if (!slot.teacherAssignments.length) {
        await postgres.query(
          `INSERT INTO guru_mapel(guru_id,mapel_id,created_at) VALUES($1,$2,$3)
           ON CONFLICT(guru_id,mapel_id) DO NOTHING`,
          [Number(slot.teacher.id), Number(slot.subject.id), stamp]
        );
      }
      await audit(tenantId, user, 'TAMBAH',
        `Duplikat slot ${dbm.HARI_LABEL[Number(original.hari)]} sesi ${original.sesi} → ${dbm.HARI_LABEL[day]} sesi ${sessionId} (${slot.subject.nama})`,
        ip);
      return {
        ok: true, id: Number(inserted.rows[0].id), hari: day, sesi: sessionId,
        label_sesi: target.mulai && target.selesai ? `${target.mulai}–${target.selesai}` : '',
        pesan: `Slot ${slot.subject.kode || slot.subject.nama || ''} diduplikasi ke ${dbm.HARI_LABEL[day]} sesi ${sessionId}` +
          (target.mulai && target.selesai ? ` (${target.mulai}–${target.selesai})` : '') + '.',
        peringatan: slot.warnings
      };
    }));
  }

  async function deleteSchedulesInTransaction(rows) {
    const ids = rows.map(row => Number(row.id)).filter(Boolean);
    if (!ids.length) return;
    const sessions = await postgres.query('SELECT id FROM absensi_sesi WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    const sessionIds = sessions.rows.map(row => Number(row.id));
    if (sessionIds.length) {
      await postgres.query(
        `DELETE FROM kejadian WHERE sumber='absensi' AND ref_id IN
         (SELECT id FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[]))`, [sessionIds]
      );
      await postgres.query('DELETE FROM absensi_pencatat WHERE sesi_id=ANY($1::bigint[])', [sessionIds]);
      await postgres.query('DELETE FROM absensi_siswa WHERE sesi_id=ANY($1::bigint[])', [sessionIds]);
      await postgres.query('DELETE FROM absensi_sesi WHERE id=ANY($1::bigint[])', [sessionIds]);
    }
    await postgres.query('DELETE FROM absensi_guru_abaikan WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM absensi_guru_izin WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM absensi_guru WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM absensi_pencatat WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM jadwal_tukar WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM jadwal_kbm_nonaktif WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM jadwal_mapel_histori WHERE jadwal_id=ANY($1::bigint[])', [ids]);
    await postgres.query('DELETE FROM jadwal WHERE id=ANY($1::bigint[])', [ids]);
    return ids.length;
  }

  async function deleteSlots(tenantId, user, yearValue, idsValue, ip = '', reset = false) {
    const yearId = await resolvedYear(tenantId, yearValue);
    const ids = [...new Set((Array.isArray(idsValue) ? idsValue : [])
      .map(Number).filter(value => Number.isSafeInteger(value) && value > 0))];
    if (!reset && !ids.length) throw bad('Pilih minimal satu slot jadwal.');
    if (ids.length > 1000) throw bad('Maksimal 1.000 slot dapat dihapus sekaligus.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = reset
        ? await postgres.query('SELECT id,mapel_id,hari,sesi FROM jadwal WHERE ta_id=$1 ORDER BY id', [yearId])
        : await postgres.query(
          'SELECT id,mapel_id,hari,sesi FROM jadwal WHERE ta_id=$1 AND id=ANY($2::bigint[]) ORDER BY id',
          [yearId, ids]
        );
      if (!reset && result.rows.length !== ids.length) {
        throw bad('Sebagian slot tidak ditemukan pada tahun pelajaran terpilih.', 404);
      }
      if (!result.rows.length) throw bad(reset ? 'Tidak ada slot jadwal pada tahun pelajaran terpilih.' : 'Slot jadwal tidak ditemukan.', reset ? 400 : 404);
      const count = await deleteSchedulesInTransaction(result.rows);
      await audit(tenantId, user, 'HAPUS', reset
        ? `Reset matriks jadwal: hapus ${count} slot pada TA ${yearId}`
        : `Hapus ${count} slot jadwal terpilih pada TA ${yearId}`, ip);
      return { ok: true, jumlah: count, pesan: `${count} slot jadwal dihapus.` };
    }));
  }

  async function deleteSlot(tenantId, user, idValue, ip = '') {
    const id = Number(idValue) || 0;
    if (!id) throw bad('Slot jadwal tidak dipilih.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        `SELECT j.id,j.hari,j.sesi,m.nama AS mapel_nama FROM jadwal j
         LEFT JOIN mapel m ON m.id=j.mapel_id WHERE j.id=$1 FOR UPDATE OF j`, [id]
      );
      if (!result.rows.length) throw bad('Slot jadwal tidak ditemukan.', 404);
      await deleteSchedulesInTransaction(result.rows);
      const row = result.rows[0];
      await audit(tenantId, user, 'HAPUS',
        `Hapus slot hari ${row.hari} sesi ${row.sesi} (${row.mapel_nama || '-'})`, ip);
      return { ok: true, jumlah: 1, pesan: '1 slot jadwal dihapus.' };
    }));
  }

  async function saveRoom(tenantId, user, source, ip = '') {
    const data = source || {};
    const id = Number(data.id) || 0;
    const name = clean(data.nama).slice(0, 60);
    const type = ['kelas', 'lab', 'lapangan', 'aula', 'lain'].includes(clean(data.jenis))
      ? clean(data.jenis) : 'kelas';
    const capacity = Math.max(0, Math.min(5000, Math.round(Number(data.kapasitas) || 0)));
    const active = data.aktif === false || data.aktif === 0 || data.aktif === '0' ? 0 : 1;
    const note = clean(data.catatan).slice(0, 200);
    if (!name) throw bad('Nama ruangan wajib diisi.');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const duplicate = await postgres.query(
        'SELECT id FROM jadwal_ruang WHERE lower(trim(nama))=lower(trim($1)) AND id<>$2 LIMIT 1',
        [name, id]
      );
      if (duplicate.rows.length) throw bad(`Ruang "${name}" sudah ada.`);
      let oldName = '';
      if (id) {
        const existing = await postgres.query('SELECT * FROM jadwal_ruang WHERE id=$1 FOR UPDATE', [id]);
        if (!existing.rows.length) throw bad('Ruang tidak ditemukan.', 404);
        oldName = existing.rows[0].nama;
        if (!active) {
          const used = await postgres.query(
            `SELECT
              (SELECT COUNT(*) FROM mapel WHERE ruang_id=$1) AS mapel,
              (SELECT COUNT(*) FROM jadwal_beban WHERE lower(trim(ruang))=lower(trim($2))) AS beban,
              (SELECT COUNT(*) FROM jadwal WHERE lower(trim(ruang))=lower(trim($2))) AS slot`,
            [id, oldName]
          );
          const row = used.rows[0];
          if (Number(row.mapel) || Number(row.beban) || Number(row.slot)) {
            throw bad(`Ruang "${oldName}" tidak dapat dinonaktifkan saat masih diwajibkan mapel atau dipakai jadwal.`);
          }
        }
        await postgres.query(
          `UPDATE jadwal_ruang SET nama=$1,jenis=$2,kapasitas=$3,aktif=$4,catatan=$5,updated_at=$6 WHERE id=$7`,
          [name, type, capacity, active, note, now(), id]
        );
        if (oldName.toLowerCase() !== name.toLowerCase()) {
          await postgres.query('UPDATE jadwal SET ruang=$1 WHERE lower(trim(ruang))=lower(trim($2))', [name, oldName]);
          await postgres.query('UPDATE jadwal_beban SET ruang=$1 WHERE lower(trim(ruang))=lower(trim($2))', [name, oldName]);
        }
      } else {
        const inserted = await postgres.query(
          `INSERT INTO jadwal_ruang(nama,jenis,kapasitas,aktif,catatan,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING id`,
          [name, type, capacity, active, note, now()]
        );
        await audit(tenantId, user, 'TAMBAH', `Ruang/lab baru: ${name}`, ip);
        return { ok: true, id: Number(inserted.rows[0].id) };
      }
      await audit(tenantId, user, 'UBAH', `Ruang/lab diperbarui: ${name}`, ip);
      return { ok: true, id };
    }));
  }

  async function deleteRoom(tenantId, user, idValue, ip = '') {
    const id = Number(idValue) || 0;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query('SELECT * FROM jadwal_ruang WHERE id=$1 FOR UPDATE', [id]);
      if (!result.rows.length) throw bad('Ruang tidak ditemukan.', 404);
      const room = result.rows[0];
      const counts = await postgres.query(
        `SELECT
          (SELECT COUNT(*) FROM jadwal_beban WHERE lower(trim(ruang))=lower(trim($1))) AS beban,
          (SELECT COUNT(*) FROM mapel WHERE ruang_id=$2) AS mapel,
          (SELECT COUNT(*) FROM jadwal WHERE lower(trim(ruang))=lower(trim($1))) AS slot`,
        [room.nama, id]
      );
      const row = counts.rows[0];
      if (Number(row.beban) || Number(row.mapel) || Number(row.slot)) {
        const reasons = [];
        if (Number(row.mapel)) reasons.push(`${row.mapel} mapel mewajibkan ruangan ini`);
        if (Number(row.beban)) reasons.push(`${row.beban} beban mengajar menggunakan ruangan ini`);
        if (Number(row.slot)) reasons.push(`${row.slot} slot jadwal menggunakan ruangan ini`);
        throw bad(`Ruang "${room.nama}" tidak dapat dihapus: ${reasons.join(', ')}.`, 409);
      }
      await postgres.query('DELETE FROM jadwal_ruang WHERE id=$1', [id]);
      await audit(tenantId, user, 'HAPUS', `Ruang/lab dihapus: ${room.nama}`, ip);
      return { ok: true };
    }));
  }

  async function importCatalogs(tenantId, requestedYear) {
    const yearId = await resolvedYear(tenantId, requestedYear);
    return inTenant(tenantId, async () => {
      const [classes, teachers, subjects, assignments, settings] = await Promise.all([
        postgres.query('SELECT id,nama,tahun_ajaran_id FROM kelas ORDER BY nama'),
        postgres.query('SELECT id,nama,username,aktif FROM users WHERE aktif=1 ORDER BY nama'),
        postgres.query('SELECT id,kode,nama,aktif,max_jam_hari,ruang_id FROM mapel ORDER BY id'),
        postgres.query('SELECT mapel_id,guru_id FROM guru_mapel ORDER BY id'),
        tenantData.scheduleSettings(tenantId)
      ]);
      return {
        yearId, config: settings.config || {}, classes: classes.rows, teachers: teachers.rows,
        subjects: subjects.rows, assignments: assignments.rows
      };
    });
  }

  function parseWorkbook(buffer, filename) {
    const reader = options.xlsxRead || require('./xlsx-read');
    const sheets = /\.csv$/i.test(filename || '')
      ? reader.readCsv(buffer.toString('utf8')) : reader.readXlsx(buffer);
    const sheet = sheets.find(item => item.rows.some(row =>
      row.some(cell => /hari/i.test(reader.cellText(cell))))) || sheets[0];
    if (!sheet) throw bad('Berkas tidak memiliki lembar kerja.');
    return { reader, raw: sheet.rows.map(row => row.map(cell => reader.cellText(cell))) };
  }

  async function analyzeImport(tenantId, buffer, filename, requestedYear) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw bad('Berkas tidak terbaca.');
    if (buffer.length > 8 * 1024 * 1024) throw bad('Ukuran berkas maksimal 8 MB.');
    const { reader, raw } = parseWorkbook(buffer, filename);
    let headerIndex = -1;
    for (let index = 0; index < raw.length; index++) {
      const line = raw[index].join(' ').toLowerCase();
      if (/\bhari\b/.test(line) && /(kelas|mapel|guru)/.test(line)) { headerIndex = index; break; }
    }
    if (headerIndex < 0) {
      throw bad('Baris judul kolom tidak ditemukan. Gunakan template (HARI, JAM MULAI, MAPEL, GURU, KELAS).');
    }
    const catalogs = await importCatalogs(tenantId, requestedYear);
    const same = value => clean(value).toLowerCase();
    const headers = raw[headerIndex].map(value => same(value));
    const col = (...keys) => headers.findIndex(value => keys.some(key => value.includes(key)));
    const dayCol = col('hari');
    const timeCol = col('jam mulai', 'jam', 'sesi');
    const codeCol = col('kode');
    const subjectCol = col('mapel', 'mata pelajaran');
    const teacherCol = col('guru', 'username', 'pendidik');
    const classCol = col('kelas', 'rombel');
    const roomCol = col('ruang', 'lokasi');
    if ([dayCol, timeCol, subjectCol, teacherCol, classCol].some(index => index < 0)) {
      throw bad('Kolom wajib belum lengkap: HARI, JAM MULAI, MAPEL, GURU, KELAS.');
    }
    const days = dbm.HARI_LABEL || ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const dayMap = new Map();
    days.forEach((value, index) => {
      dayMap.set(same(value), index);
      dayMap.set(same(value).slice(0, 3), index);
    });
    const result = [];
    const seen = new Map();
    const sessionsFor = day => {
      const special = catalogs.config.sesiHari && catalogs.config.sesiHari[day];
      return sessionRows(special || catalogs.config.sesi);
    };
    for (let index = headerIndex + 1; index < raw.length; index++) {
      const cells = raw[index] || [];
      const get = column => column >= 0 ? clean(cells[column]) : '';
      const dayText = get(dayCol), timeText = get(timeCol), subjectText = get(subjectCol);
      const teacherText = get(teacherCol), classText = get(classCol);
      if (![dayText, timeText, subjectText, teacherText, classText].some(Boolean)) continue;
      if (/^(jumlah|total|catatan|petunjuk|tanda tangan)/i.test(dayText)) continue;
      const row = {
        baris: index + 1, hari: dayText, jam: timeText, kode: get(codeCol).toUpperCase(),
        mapel: subjectText, guru: teacherText, kelas: classText, ruang: get(roomCol),
        status: 'ok', pesan: ''
      };
      const error = message => { row.status = 'error'; row.pesan = message; };
      const day = dayMap.get(same(dayText));
      if (day === undefined) error(`Hari "${dayText}" tidak dikenal.`);
      else if (!(catalogs.config.hari || []).map(Number).includes(day)) error(`${dayText} bukan hari pembelajaran aktif.`);
      const sessions = day === undefined ? sessionRows(catalogs.config.sesi) : sessionsFor(day);
      const number = /^(\d{1,2})$/.exec(timeText);
      const time = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(timeText);
      let session;
      if (number) session = sessions.find(item => !item.istirahat && Number(item.no) === Number(number[1]));
      else if (time) {
        const normalized = `${String(time[1]).padStart(2, '0')}:${time[2]}`;
        session = sessions.find(item => !item.istirahat && item.mulai === normalized)
          || sessions.find(item => !item.istirahat
            && dbm.jamMenit(item.mulai) <= dbm.jamMenit(normalized)
            && dbm.jamMenit(item.selesai) > dbm.jamMenit(normalized));
      }
      if (!session) error(`Jam "${timeText}" tidak cocok dengan sesi jam pelajaran mana pun.`);
      row.hari_no = day;
      row.sesi = session ? Number(session.idx) : null;
      row.jam_pelajaran = session ? `${session.mulai}–${session.selesai}` : timeText;
      const teacher = catalogs.teachers.find(item => same(item.username) === same(teacherText))
        || catalogs.teachers.find(item => same(item.nama) === same(teacherText));
      if (!teacher) error(`Guru "${teacherText}" tidak ditemukan (pakai username atau nama lengkap akun).`);
      row.guru_id = teacher ? Number(teacher.id) : null;
      const classNames = classText.split(/[,;/|]+/).map(same).filter(Boolean);
      const classIds = [];
      const resolvedClasses = [];
      for (const className of classNames) {
        const klass = catalogs.classes.find(item => same(item.nama) === className
          && (!item.tahun_ajaran_id || Number(item.tahun_ajaran_id) === catalogs.yearId))
          || catalogs.classes.find(item => same(item.nama) === className);
        if (!klass) { error(`Kelas "${className}" tidak ditemukan.`); break; }
        if (!classIds.includes(Number(klass.id))) {
          classIds.push(Number(klass.id));
          resolvedClasses.push(klass.nama);
        }
      }
      if (!classIds.length && row.status !== 'error') error('Kelas wajib diisi.');
      row.kelas_ids = classIds;
      row.kelas_nama = resolvedClasses.join(', ');
      const subject = catalogs.subjects.find(item => row.kode && same(item.kode) === same(row.kode))
        || catalogs.subjects.find(item => same(item.nama) === same(subjectText));
      if (!subject && subjectText) {
        row.status = row.status === 'error' ? 'error' : 'mapel-baru';
        row.pesan = row.pesan || `Mapel baru akan dibuat (${row.kode || 'KODE?'} — ${subjectText}).`;
        row.mapel_id = null;
        row.mapel_nama = subjectText;
      } else if (!subject) error('Mapel wajib diisi.');
      else {
        row.mapel_id = Number(subject.id);
        row.mapel_nama = subject.nama;
        row.kode = subject.kode;
        const assigned = catalogs.assignments.filter(item => Number(item.mapel_id) === Number(subject.id))
          .map(item => Number(item.guru_id));
        if (assigned.length === 1) {
          const assignedTeacher = catalogs.teachers.find(item => Number(item.id) === assigned[0]);
          if (assignedTeacher) {
            if (teacher && Number(teacher.id) !== Number(assignedTeacher.id)) {
              row.pesan = `Guru mengikuti pengampu ${subject.nama}: ${assignedTeacher.nama}.`;
            }
            row.guru = assignedTeacher.nama;
            row.guru_id = Number(assignedTeacher.id);
          }
        } else if (assigned.length > 1 && (!teacher || !assigned.includes(Number(teacher.id)))) {
          error(`Guru "${teacherText}" bukan pengampu ${subject.nama}. Pilih salah satu guru pengampu.`);
        }
      }
      if (row.status !== 'error' && day !== undefined && session) {
        for (const classId of classIds) {
          const key = `${day}|${session.idx}|k${classId}`;
          if (seen.has(key)) error(`Bentrok dengan baris ${seen.get(key)} (kelas sama pada jam yang sama).`);
          else seen.set(key, index + 1);
        }
        if (row.guru_id) {
          const key = `${day}|${session.idx}|g${row.guru_id}`;
          if (seen.has(key)) error(`Guru ${row.guru} mengajar dua kelas pada jam yang sama (baris ${seen.get(key)}).`);
          else seen.set(key, index + 1);
        }
      }
      result.push(row);
    }
    return result;
  }

  async function importPreview(tenantId, buffer, filename, requestedYear) {
    const rows = await analyzeImport(tenantId, buffer, filename, requestedYear);
    const error = rows.filter(row => row.status === 'error').length;
    const newSubjects = rows.filter(row => row.status === 'mapel-baru').length;
    return {
      ok: true, rows,
      ringkas: { total: rows.length, siap: rows.length - error, error, mapel_baru: newSubjects },
      pesan: `${rows.length} baris terbaca — ${rows.length - error} siap diimpor, ${error} bermasalah.`
    };
  }

  async function importCommit(tenantId, user, buffer, filename, requestedYear, mode = 'tambah', ip = '') {
    const rows = await analyzeImport(tenantId, buffer, filename, requestedYear);
    if (!rows.length) throw bad('Tidak ada baris data yang terdeteksi pada berkas.');
    if (rows.every(row => row.status === 'error')) {
      throw bad('Tidak ada baris valid untuk diimpor. Perbaiki berkas terlebih dahulu.');
    }
    const yearId = await resolvedYear(tenantId, requestedYear);
    const result = { masuk: 0, dilewati: 0, mapelBaru: 0 };
    return inTenant(tenantId, () => postgres.transaction(async () => {
      if (mode === 'ganti') {
        const existing = await postgres.query('SELECT id FROM jadwal WHERE ta_id=$1 ORDER BY id', [yearId]);
        if (existing.rows.length) await deleteSchedulesInTransaction(existing.rows);
      }
      for (const row of rows) {
        if (row.status === 'error') { result.dilewati++; continue; }
        let subjectId = Number(row.mapel_id) || 0;
        if (!subjectId) {
          const found = await postgres.query('SELECT id FROM mapel WHERE lower(trim(nama))=lower(trim($1)) LIMIT 1', [row.mapel_nama]);
          if (found.rows.length) subjectId = Number(found.rows[0].id);
          else {
            let code = clean(row.kode || row.mapel_nama).toUpperCase().replace(/[^A-Z0-9._-]/g, '').slice(0, 12) || 'MAP';
            const base = code;
            let suffix = 1;
            while ((await postgres.query('SELECT 1 FROM mapel WHERE upper(kode)=upper($1) LIMIT 1', [code])).rows.length) {
              code = `${base.slice(0, 9)}${++suffix}`;
            }
            const order = await postgres.query('SELECT COALESCE(MAX(urut),0)+1 AS next FROM mapel');
            const inserted = await postgres.query(
              `INSERT INTO mapel(kode,nama,kelompok,aktif,urut,max_jam_hari,created_at)
               VALUES($1,$2,'',1,$3,0,$4) RETURNING id`,
              [code, row.mapel_nama, Number(order.rows[0].next) || 1, now()]
            );
            subjectId = Number(inserted.rows[0].id);
            result.mapelBaru++;
          }
        }
        const assignees = await teacherBySubject(subjectId);
        let teacherId = Number(row.guru_id) || 0;
        if (assignees.length === 1) teacherId = assignees[0].id;
        else if (assignees.length > 1 && !assignees.some(item => item.id === teacherId)) {
          result.dilewati++;
          continue;
        }
        if (!assignees.length && teacherId) {
          await postgres.query(
            `INSERT INTO guru_mapel(guru_id,mapel_id,created_at) VALUES($1,$2,$3)
             ON CONFLICT(guru_id,mapel_id) DO NOTHING`, [teacherId, subjectId, now()]
          );
        }
        try {
          const checked = await normalizeSlot(tenantId, {
            ta: yearId, hari: row.hari_no, sesi: row.sesi, kelas_ids: row.kelas_ids,
            mapel_id: subjectId, guru_id: teacherId, ruang: row.ruang, abaikan: 1
          }, yearId);
          await postgres.query(
            `INSERT INTO jadwal(ta_id,hari,sesi,mapel_id,guru_id,kelas_ids,ruang,merged,catatan,created_at,updated_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,'',$9,$9)`,
            [yearId, checked.day, checked.sessionId, subjectId, Number(checked.teacher.id),
              JSON.stringify(checked.classIds), checked.room, checked.merged ? 1 : 0, now()]
          );
          result.masuk++;
        } catch (error) {
          if (Number(error.statusCode) === 409) { result.dilewati++; continue; }
          throw error;
        }
      }
      await audit(tenantId, user, 'IMPORT',
        `Impor jadwal (${mode === 'ganti' ? 'ganti seluruh' : 'tambah'}): ${result.masuk} masuk, ${result.dilewati} dilewati, ${result.mapelBaru} mapel baru`, ip);
      return {
        ok: true, ...result,
        pesan: `${result.masuk} slot jadwal diimpor${result.dilewati ? `, ${result.dilewati} baris dilewati` : ''}${result.mapelBaru ? `, ${result.mapelBaru} mapel baru dibuat` : ''}.`
      };
    }));
  }

  async function publicSettings(tenantId) {
    const [settings, code] = await Promise.all([
      tenantData.settings(tenantId),
      inTenant(tenantId, async () => {
        const result = await postgres.query('SELECT tenant_kode FROM settings ORDER BY key LIMIT 1');
        return clean(result.rows[0] && result.rows[0].tenant_kode);
      })
    ]);
    return {
      token: clean(settings.jadwal_publik_token),
      aktif: String(settings.jadwal_publik_aktif || '0') === '1',
      tenant_kode: code
    };
  }

  async function savePublic(tenantId, user, source, tokenFactory, ip = '') {
    const settings = await publicSettings(tenantId);
    let token = settings.token;
    const rotate = bool(source && source.rotate);
    if (!token || rotate) {
      if (!/^\d{4}$/.test(settings.tenant_kode)) {
        throw bad('Kode tenant untuk tautan publik tidak tersedia.', 503);
      }
      token = tokenFactory(settings.tenant_kode);
    }
    const active = source && source.aktif === undefined ? true : bool(source && source.aktif);
    await tenantData.saveSettingValues(tenantId, user, {
      jadwal_publik_token: token, jadwal_publik_aktif: active ? '1' : '0'
    }, ip, 'UBAH');
    await audit(tenantId, user, 'UBAH',
      `${active ? 'Aktifkan' : 'Nonaktifkan'} tautan publik jadwal${rotate ? ' (token diperbarui)' : ''}`, ip);
    return { ok: true, token, aktif: active };
  }

  async function teacherTargets(tenantId, requestedYear, requestedMonth) {
    const [year, settings, matrix] = await Promise.all([
      tenantData.resolveYear(tenantId, requestedYear),
      tenantData.settings(tenantId),
      tenantData.scheduleMatrix(tenantId, requestedYear)
    ]);
    if (!year || !year.selected) throw bad('Tahun pelajaran belum tersedia.');
    const monthMatch = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(clean(requestedMonth));
    const month = monthMatch ? clean(requestedMonth)
      : typeof dbm.today === 'function' ? String(dbm.today()).slice(0, 7) : now().slice(0, 7);
    const [targetResult, usersResult, calendarResult, scheduleConfig] = await Promise.all([
      inTenant(tenantId, () => postgres.query('SELECT * FROM guru_jam_target')),
      inTenant(tenantId, () => postgres.query(
        `SELECT id,nama,nip,username,jabatan,role,roles,aktif FROM users
         WHERE aktif=1 ORDER BY nama`
      )),
      inTenant(tenantId, () => postgres.query(
        `SELECT tanggal FROM kalender_akademik
         WHERE ta_id=$1 AND nonaktif=1 AND tanggal >= $2 AND tanggal <= $3`,
        [
          Number(year.selected.id),
          `${month}-01`,
          `${month}-${String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0')}`
        ]
      )),
      tenantData.scheduleSettings(tenantId)
    ]);
    const [yearNumber, monthNumber] = month.split('-').map(Number);
    const lastDay = new Date(Date.UTC(yearNumber, monthNumber, 0)).getUTCDate();
    const closedDates = new Set(calendarResult.rows.map(row => String(row.tanggal)));
    const activeDays = [...new Set((scheduleConfig.config.hari || []).map(Number))];
    let effectiveDays = 0, closedWorkingDays = 0;
    for (let day = 1; day <= lastDay; day++) {
      const date = new Date(Date.UTC(yearNumber, monthNumber - 1, day));
      const dateText = `${month}-${String(day).padStart(2, '0')}`;
      if (!activeDays.includes(date.getUTCDay())) continue;
      if (closedDates.has(dateText)) closedWorkingDays++;
      else effectiveDays++;
    }
    const effectiveWeeks = Math.round((effectiveDays / Math.max(1, activeDays.length)) * 10) / 10;
    const targets = new Map(targetResult.rows.map(row => [Number(row.guru_id), row]));
    const weeklyLoad = new Map();
    const subjects = new Map();
    for (const slot of matrix.rows || []) {
      const teacherId = Number(slot.guru_id) || 0;
      if (!teacherId) continue;
      weeklyLoad.set(teacherId, (weeklyLoad.get(teacherId) || 0) + 1);
      const names = subjects.get(teacherId) || new Set();
      if (slot.mapel_nama) names.add(slot.mapel_nama);
      subjects.set(teacherId, names);
    }
    const rows = usersResult.rows.map(user => {
      const teacherId = Number(user.id);
      const target = targets.get(teacherId) || {};
      const jamMinggu = weeklyLoad.get(teacherId) || 0;
      const targetMinggu = Number(target.target_minggu) || 0;
      const targetBulan = Number(target.target_bulan) || 0;
      const selisih = targetMinggu > 0 ? jamMinggu - targetMinggu : 0;
      return {
        guru_id: teacherId, nama: user.nama, nip: user.nip || '', jabatan: user.jabatan || '',
        role_label: typeof dbm.roleLabelOf === 'function' ? dbm.roleLabelOf(user) : user.role || '',
        mapel: [...(subjects.get(teacherId) || [])],
        jam_minggu: jamMinggu,
        jam_bulan: Math.round(jamMinggu * effectiveWeeks * 10) / 10,
        target_minggu: targetMinggu, target_bulan: targetBulan, selisih,
        catatan: target.catatan || '',
        status: !targetMinggu ? 'belum' : selisih === 0 ? 'pas' : selisih < 0 ? 'kurang' : 'lebih',
        punya_target: targetMinggu > 0
      };
    }).sort((a, b) => (Number(b.punya_target) - Number(a.punya_target))
      || (b.jam_minggu - a.jam_minggu) || String(a.nama).localeCompare(String(b.nama)));
    const ringkas = {
      guru: rows.length,
      ada_target: rows.filter(row => row.punya_target).length,
      kurang: rows.filter(row => row.status === 'kurang').length,
      lebih: rows.filter(row => row.status === 'lebih').length,
      pas: rows.filter(row => row.status === 'pas').length,
      belum: rows.filter(row => row.status === 'belum').length,
      total_jam: [...weeklyLoad.values()].reduce((total, value) => total + value, 0),
      bulan: month, hari_efektif: effectiveDays, pekan_efektif: effectiveWeeks
    };
    const targetDefault = {
      aktif: String(settings.target_jam_aktif === undefined ? '1' : settings.target_jam_aktif) !== '0',
      minggu: Math.max(1, Math.min(80, Number(settings.target_jam_minggu) || 40))
    };
    const startMonth = String(year.selected.tanggal_mulai || '').slice(0, 7)
      || `${new Date().getFullYear()}-07`;
    const [startYear, startMonthNumber] = startMonth.split('-').map(Number);
    const bulanList = [];
    let listYear = startYear, listMonth = startMonthNumber;
    for (let index = 0; index < 12; index++) {
      bulanList.push(`${listYear}-${String(listMonth).padStart(2, '0')}`);
      if (++listMonth > 12) { listMonth = 1; listYear++; }
    }
    return {
      ta: Number(year.selected.id), rows,
      ringkas, bulan: month,
      efektif: { bulan: month, hari: effectiveDays, libur: closedWorkingDays, pekan: effectiveWeeks },
      target_default: targetDefault,
      guru: usersResult.rows.map(user => ({
        id: Number(user.id), nama: user.nama, nip: user.nip || '',
        username: user.username, role: user.role,
        roles: typeof dbm.userRoleList === 'function' ? dbm.userRoleList(user) : [],
        label: `${typeof dbm.roleLabelOf === 'function' ? dbm.roleLabelOf(user) : user.role || ''}`
          + (user.jabatan ? ` · ${user.jabatan}` : '')
      })),
      bulan_list: bulanList
    };
  }

  async function saveTeacherTargets(tenantId, user, source, ip = '') {
    const items = Array.isArray(source && source.items) ? source.items
      : source && source.guru_id ? [source] : [];
    if (!items.length) throw bad('Tidak ada data guru yang dikirim.');
    const normalized = [];
    for (const item of items) {
      const teacherId = int(item && item.guru_id);
      if (!teacherId) throw bad('Ada baris tanpa guru terpilih.');
      const weekly = item.target_minggu === undefined || item.target_minggu === ''
        ? 0 : Number(item.target_minggu);
      const monthly = item.target_bulan === undefined || item.target_bulan === ''
        ? 0 : Number(item.target_bulan);
      if (!Number.isFinite(weekly) || weekly < 0 || weekly > 80) {
        throw bad('Target jam per minggu harus antara 0 dan 80 jam.');
      }
      if (!Number.isFinite(monthly) || monthly < 0 || monthly > 400) {
        throw bad('Target jam per bulan harus antara 0 dan 400 jam.');
      }
      normalized.push({
        guru_id: teacherId, target_minggu: Math.round(weekly), target_bulan: Math.round(monthly),
        catatan: clean(item.catatan).slice(0, 240)
      });
    }
    const ids = [...new Set(normalized.map(item => item.guru_id))];
    const saved = await inTenant(tenantId, () => postgres.transaction(async () => {
      const teachers = await postgres.query(
        'SELECT id FROM users WHERE aktif=1 AND id=ANY($1::bigint[])',
        [ids]
      );
      const activeIds = new Set(teachers.rows.map(row => Number(row.id)));
      if (ids.some(id => !activeIds.has(id))) throw bad('Ada guru yang tidak ditemukan atau tidak aktif.');
      for (const item of normalized) {
        await postgres.query(
          `INSERT INTO guru_jam_target
             (guru_id,target_minggu,target_bulan,catatan,oleh,oleh_nama,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$7)
           ON CONFLICT(guru_id) DO UPDATE SET
             target_minggu=EXCLUDED.target_minggu,target_bulan=EXCLUDED.target_bulan,
             catatan=EXCLUDED.catatan,oleh=EXCLUDED.oleh,oleh_nama=EXCLUDED.oleh_nama,
             updated_at=EXCLUDED.updated_at`,
          [
            item.guru_id, item.target_minggu, item.target_bulan, item.catatan,
            user && user.id || null, user && user.nama || '', now()
          ]
        );
      }
      return normalized.length;
    }));
    await audit(tenantId, user, 'UBAH',
      `Pemetaan target jam mengajar guru: ${saved} baris diperbarui`, ip);
    return { ok: true, jumlah: saved };
  }

  return Object.freeze({
    saveSlot, moveSlot, duplicateSlot, deleteSlot, deleteSlots, saveRoom, deleteRoom, importPreview, importCommit,
    analyzeImport, publicSettings, savePublic, scheduleContext, teacherTargets, saveTeacherTargets
  });
}

module.exports = { createPostgresScheduleData };
