'use strict';

function createPostgresCalendarData(postgres, identity, tenantData, dbm, options = {}) {
  if (!postgres || typeof postgres.withSchema !== 'function'
    || !identity || typeof identity.recordTenantAudit !== 'function'
    || !tenantData || typeof tenantData.resolveYear !== 'function'
    || typeof tenantData.scheduleSettings !== 'function'
    || typeof tenantData.settings !== 'function') {
    throw new TypeError('Service kalender akademik PostgreSQL tidak lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const schemaFor = tenantId => postgres.schemaForTenantId(tenantId);
  const inTenant = (tenantId, fn) => postgres.withSchema(schemaFor(tenantId), fn);
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const defaultColors = dbm.KALENDER_WARNA_DEFAULT || {};
  const categories = dbm.KALENDER_KATEGORI || [];
  const categoryLabels = dbm.KALENDER_KATEGORI_LABEL || {};
  const bad = message => Object.assign(new Error(message), { statusCode: 400 });

  function semesterFor(year, settings) {
    const start = clean(year && year.tanggal_mulai).slice(0, 10);
    const end = clean(year && year.tanggal_selesai).slice(0, 10);
    const autoStart1 = datePattern.test(start) ? start : `${new Date().getFullYear()}-07-01`;
    const autoEnd1 = `${autoStart1.slice(0, 4)}-12-31`;
    const autoStart2 = `${Number(autoStart1.slice(0, 4)) + 1}-01-01`;
    const autoEnd2 = datePattern.test(end) ? end : `${Number(autoStart1.slice(0, 4)) + 1}-06-30`;
    const pick = (key, fallback) => datePattern.test(clean(settings[key]).slice(0, 10))
      ? clean(settings[key]).slice(0, 10) : fallback;
    return {
      ganjil: { mulai: pick('kal_s1_mulai', autoStart1), selesai: pick('kal_s1_selesai', autoEnd1) },
      genap: { mulai: pick('kal_s2_mulai', autoStart2), selesai: pick('kal_s2_selesai', autoEnd2) }
    };
  }

  function colorsFor(settings) {
    let raw = {};
    try {
      const parsed = JSON.parse(settings.kal_warna || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    } catch (_error) { raw = {}; }
    const oldDefault = ['#FEE2E2', '#991B1B', '#FCA5A5'];
    const oldLibur = raw.libur || {};
    const legacyLiburDefault = ['bg', 'text', 'border']
      .every((key, index) => clean(oldLibur[key]).toUpperCase() === oldDefault[index]);
    const result = {};
    for (const category of categories) {
      const fallback = defaultColors[category.key] || {};
      const source = category.key === 'libur' && legacyLiburDefault ? {} : (raw[category.key] || {});
      result[category.key] = {};
      for (const key of ['bg', 'text', 'border']) {
        const value = clean(source[key]);
        result[category.key][key] = /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback[key];
      }
    }
    return result;
  }

  function isoDay(date) {
    return date.toISOString().slice(0, 10);
  }

  async function selectedYear(tenantId, requested) {
    const result = await tenantData.resolveYear(tenantId, requested);
    if (!result || !result.selected) throw bad('Tahun pelajaran belum tersedia.');
    return result.selected;
  }

  async function list(tenantId, requestedYear, query = {}) {
    const [year, schedule, settings] = await Promise.all([
      selectedYear(tenantId, requestedYear),
      tenantData.scheduleSettings(tenantId),
      tenantData.settings(tenantId)
    ]);
    const dari = datePattern.test(clean(query.dari))
      ? clean(query.dari) : clean(year.tanggal_mulai).slice(0, 10);
    const sampai = datePattern.test(clean(query.sampai))
      ? clean(query.sampai) : clean(year.tanggal_selesai).slice(0, 10);
    const rowsResult = await inTenant(tenantId, () => postgres.query(
      `SELECT * FROM kalender_akademik WHERE ta_id=$1 AND tanggal >= $2 AND tanggal <= $3
       ORDER BY tanggal,id`,
      [Number(year.id), dari, sampai]
    ));
    const rows = rowsResult.rows;
    const activeDays = [...new Set((schedule.config && schedule.config.hari || []).map(Number)
      .filter(day => Number.isInteger(day) && day >= 0 && day <= 6))];
    const closed = new Set(rows.filter(row => Number(row.nonaktif) === 1).map(row => clean(row.tanggal)));
    const months = [];
    if (datePattern.test(dari) && datePattern.test(sampai) && sampai >= dari) {
      let [yearNumber, monthNumber] = dari.slice(0, 7).split('-').map(Number);
      const [endYear, endMonth] = sampai.slice(0, 7).split('-').map(Number);
      while (yearNumber < endYear || (yearNumber === endYear && monthNumber <= endMonth)) {
        const month = `${yearNumber}-${String(monthNumber).padStart(2, '0')}`;
        const daysInMonth = new Date(Date.UTC(yearNumber, monthNumber, 0)).getUTCDate();
        let effective = 0, holidays = 0;
        for (let day = 1; day <= daysInMonth; day++) {
          const date = `${month}-${String(day).padStart(2, '0')}`;
          const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
          if (!activeDays.includes(weekday)) continue;
          if (closed.has(date)) holidays++;
          else effective++;
        }
        months.push({
          bulan: month, hari: effective, libur: holidays,
          pekan: Math.round((effective / Math.max(1, activeDays.length)) * 10) / 10
        });
        monthNumber++;
        if (monthNumber > 12) { monthNumber = 1; yearNumber++; }
      }
    }
    const semester = semesterFor(year, settings);
    return {
      ta: Number(year.id), ta_nama: year.nama || '', dari, sampai,
      kategori: categories, hari_label: dbm.HARI_LABEL || [],
      hari_aktif: activeDays, bulan: months, rows, semester,
      warna: colorsFor(settings),
      pengaturan: {
        pengawas_nama: settings.kal_pengawas_nama || settings.jadwal_pengawas_nama || '',
        pengawas_nip: settings.kal_pengawas_nip || settings.jadwal_pengawas_nip || '',
        judul: settings.kal_judul || '',
        kepala_nama: settings.kepala_nama || '',
        wakasek_nama: settings.wakasek_nama || '',
        tempat: settings.print_tempat || ''
      },
      ringkas: {
        total: rows.length,
        libur: rows.filter(row => row.kategori === 'libur').length,
        ujian: rows.filter(row => row.kategori === 'ujian').length,
        kegiatan: rows.filter(row => row.kategori === 'kegiatan').length,
        nonaktif: rows.filter(row => Number(row.nonaktif) === 1).length,
        hari_efektif: months.reduce((total, month) => total + month.hari, 0)
      }
    };
  }

  async function save(tenantId, user, body = {}, ip = '') {
    const year = await selectedYear(tenantId, body.ta);
    const category = categories.some(row => row.key === body.kategori) ? String(body.kategori) : 'libur';
    const nonactive = body.nonaktif === undefined ? 1
      : (body.nonaktif === true || Number(body.nonaktif) === 1 ? 1 : 0);
    const title = clean(body.judul).slice(0, 120) || categoryLabels[category] || category;
    const description = clean(body.keterangan).slice(0, 400);
    const color = /^#[0-9a-fA-F]{6}$/.test(clean(body.warna)) ? clean(body.warna) : '';
    const from = clean(body.dari || body.tanggal).slice(0, 10);
    const to = clean(body.sampai || body.dari || body.tanggal).slice(0, 10);
    if (!datePattern.test(from) || !datePattern.test(to)) {
      throw bad('Tanggal tidak valid (format YYYY-MM-DD).');
    }
    if (to < from) throw bad('Tanggal akhir tidak boleh lebih awal dari tanggal mulai.');
    const rawDays = Array.isArray(body.hari) ? body.hari
      : body.hari === undefined || body.hari === null || body.hari === '' ? []
        : String(body.hari).split(',');
    const days = rawDays.map(value => clean(value)).filter(Boolean).map(Number);
    if (days.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
      throw bad('Pilihan hari tidak valid.');
    }
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
    if (!Number.isInteger(span) || span < 1 || span > 400) {
      throw bad('Rentang tanggal terlalu panjang (maksimal 400 hari).');
    }
    const dates = [];
    for (let offset = 0; offset < span; offset++) {
      const date = new Date(Date.parse(`${from}T00:00:00Z`) + offset * 86400000);
      if (days.length && !days.includes(date.getUTCDay())) continue;
      dates.push(isoDay(date));
    }
    if (!dates.length) throw bad('Tidak ada tanggal yang cocok dengan pilihan hari.');
    const now = typeof options.now === 'function' ? options.now() : new Date().toISOString();
    await inTenant(tenantId, () => postgres.transaction(async () => {
      for (const date of dates) {
        await postgres.query(
          `INSERT INTO kalender_akademik
             (ta_id,tanggal,kategori,judul,keterangan,nonaktif,warna,oleh,oleh_nama,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
           ON CONFLICT(ta_id,tanggal) DO UPDATE SET
             kategori=EXCLUDED.kategori,judul=EXCLUDED.judul,keterangan=EXCLUDED.keterangan,
             nonaktif=EXCLUDED.nonaktif,warna=EXCLUDED.warna,oleh=EXCLUDED.oleh,
             oleh_nama=EXCLUDED.oleh_nama,updated_at=EXCLUDED.updated_at`,
          [Number(year.id), date, category, title, description, nonactive, color,
            user ? Number(user.id) : null, user ? clean(user.nama) : '', now]
        );
      }
      await identity.recordTenantAudit(tenantId, user, 'UBAH', 'jadwal',
        `Kalender akademik: ${categoryLabels[category] || category} — ${dates.length} tanggal (${dates[0]} s.d. ${dates[dates.length - 1]})`, ip);
    }));
    return {
      ok: true, jumlah: dates.length, tanggal: dates,
      pesan: `${dates.length} tanggal ditandai sebagai ${categoryLabels[category] || category}.`
    };
  }

  async function remove(tenantId, user, body = {}, ip = '') {
    const id = Number(body.id) || 0;
    if (id > 0) {
      const deleted = await inTenant(tenantId, () => postgres.transaction(async () => {
        const found = await postgres.query(
          'SELECT id,tanggal,kategori,judul FROM kalender_akademik WHERE id=$1 FOR UPDATE', [id]
        );
        if (!found.rows[0]) return null;
        await postgres.query('DELETE FROM kalender_akademik WHERE id=$1', [id]);
        return found.rows[0];
      }));
      if (!deleted) throw Object.assign(new Error('Tanggal kalender tidak ditemukan.'), { statusCode: 404 });
      await identity.recordTenantAudit(tenantId, user, 'HAPUS', 'jadwal',
        `Hapus kalender akademik ${deleted.tanggal} (${deleted.judul || deleted.kategori})`, ip);
      return { ok: true, jumlah: 1, pesan: 'Tanggal kalender dihapus.' };
    }
    const year = await selectedYear(tenantId, body.ta);
    let from = clean(body.dari || body.tanggal).slice(0, 10);
    let to = clean(body.sampai || body.dari || body.tanggal).slice(0, 10);
    if (!datePattern.test(from) || !datePattern.test(to)) throw bad('Tanggal tidak valid.');
    if (from > to) [from, to] = [to, from];
    const deletedCount = await inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query(
        `SELECT id FROM kalender_akademik WHERE ta_id=$1 AND tanggal >= $2 AND tanggal <= $3
         FOR UPDATE`, [Number(year.id), from, to]
      );
      if (!found.rows.length) return 0;
      await postgres.query('DELETE FROM kalender_akademik WHERE id=ANY($1::bigint[])',
        [found.rows.map(row => Number(row.id))]);
      return found.rows.length;
    }));
    if (!deletedCount) {
      throw Object.assign(new Error('Tidak ada tanggal kalender pada rentang tersebut.'), { statusCode: 404 });
    }
    await identity.recordTenantAudit(tenantId, user, 'HAPUS', 'jadwal',
      `Hapus ${deletedCount} tanggal kalender akademik (${from} s/d ${to})`, ip);
    return {
      ok: true, jumlah: deletedCount,
      pesan: `${deletedCount} tanggal kalender dihapus.`
    };
  }

  async function saveSettings(tenantId, user, body = {}, ip = '') {
    const values = {};
    const dateError = (side, semester) =>
      Object.assign(new Error(`Tanggal ${side} semester ${semester} tidak valid (format YYYY-MM-DD).`), { statusCode: 400 });
    if (body.semester && typeof body.semester === 'object') {
      for (const [kind, key] of [['ganjil', '1'], ['genap', '2']]) {
        const value = body.semester[kind] || {};
        for (const side of ['mulai', 'selesai']) {
          const date = clean(value[side]).slice(0, 10);
          if (date && !datePattern.test(date)) throw dateError(side, key);
          values[`kal_s${key}_${side}`] = date;
        }
        const start = values[`kal_s${key}_mulai`], end = values[`kal_s${key}_selesai`];
        if (start && end && end < start) {
          throw bad(`Semester ${key}: tanggal selesai tidak boleh lebih awal dari tanggal mulai.`);
        }
      }
      if (values.kal_s1_mulai && values.kal_s1_selesai
        && values.kal_s2_mulai && values.kal_s2_selesai
        && values.kal_s2_mulai <= values.kal_s1_selesai) {
        throw bad('Rentang semester 2 harus dimulai setelah semester 1 berakhir.');
      }
    }
    if (body.warna && typeof body.warna === 'object') {
      const colors = {};
      for (const category of categories) {
        const source = body.warna[category.key] || {};
        const fallback = defaultColors[category.key] || {};
        colors[category.key] = {};
        for (const side of ['bg', 'text', 'border']) {
          const raw = clean(source[side]);
          if (raw && !/^#[0-9a-fA-F]{6}$/.test(raw)) {
            throw bad(`Warna ${side} kategori "${category.label}" tidak valid (format #RRGGBB).`);
          }
          colors[category.key][side] = /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : fallback[side];
        }
      }
      const luminance = hex => {
        const value = parseInt(hex.slice(1), 16);
        return (0.299 * ((value >> 16) & 255) + 0.587 * ((value >> 8) & 255) + 0.114 * (value & 255)) / 255;
      };
      for (const category of Object.values(colors)) {
        if (Math.abs(luminance(category.bg) - luminance(category.text)) < 0.35) {
          category.text = luminance(category.bg) > 0.6 ? '#111827' : '#FFFFFF';
        }
      }
      values.kal_warna = JSON.stringify(colors);
    }
    const textFields = [
      ['pengawas_nama', 'kal_pengawas_nama', 120],
      ['pengawas_nip', 'kal_pengawas_nip', 40],
      ['judul', 'kal_judul', 120]
    ];
    for (const [source, target, max] of textFields) {
      if (body[source] !== undefined) {
        values[target] = clean(body[source]).replace(/\s+/g, ' ').slice(0, max);
      }
    }
    if (!Object.keys(values).length) throw bad('Tidak ada pengaturan kalender yang dikirim.');
    await tenantData.saveSettingValues(tenantId, user, values, ip, 'UBAH');
    const [year, settings] = await Promise.all([
      selectedYear(tenantId, body.ta),
      tenantData.settings(tenantId)
    ]);
    await identity.recordTenantAudit(tenantId, user, 'UBAH', 'jadwal',
      'Pengaturan kalender akademik (rentang semester / warna / pengawas) diperbarui', ip);
    return {
      ok: true, semester: semesterFor(year, settings), warna: colorsFor(settings),
      pesan: 'Pengaturan kalender akademik disimpan.'
    };
  }

  function monthKeys(range) {
    const start = clean(range && range.mulai).slice(0, 7);
    const end = clean(range && range.selesai).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(start) || !/^\d{4}-\d{2}$/.test(end) || start > end) return [];
    const out = [];
    let [year, month] = start.split('-').map(Number);
    const [lastYear, lastMonth] = end.split('-').map(Number);
    while (year < lastYear || (year === lastYear && month <= lastMonth)) {
      out.push(`${year}-${String(month).padStart(2, '0')}`);
      month++;
      if (month > 12) { month = 1; year++; }
    }
    return out;
  }

  async function document(tenantId, requestedYear) {
    const [calendar, yearResult, settings, schedule] = await Promise.all([
      list(tenantId, requestedYear),
      tenantData.resolveYear(tenantId, requestedYear),
      tenantData.settings(tenantId),
      tenantData.scheduleSettings(tenantId)
    ]);
    const year = yearResult && yearResult.selected;
    if (!year) throw bad('Tahun pelajaran belum tersedia.');
    const bagian = ['ganjil', 'genap'].map(jenis => {
      const rentang = calendar.semester[jenis];
      const bulan = monthKeys(rentang);
      return {
        jenis,
        label: jenis === 'ganjil' ? 'Semester 1 (Ganjil)' : 'Semester 2 (Genap)',
        rentang,
        bulan,
        rows: calendar.rows.filter(row => {
          const date = clean(row.tanggal).slice(0, 10);
          return date >= rentang.mulai && date <= rentang.selesai;
        })
      };
    });
    const currentDate = String(typeof options.today === 'function'
      ? options.today() : new Date().toISOString().slice(0, 10)).split('-');
    const monthNames = libMonthNames();
    const design = {
      pengawas_nama: clean(settings.jadwal_pengawas_nama) || clean(settings.kal_pengawas_nama),
      pengawas_nip: clean(settings.jadwal_pengawas_nip) || clean(settings.kal_pengawas_nip),
      tempat: clean(settings.jadwal_ttd_tempat) || clean(settings.print_tempat),
      tanggal: clean(settings.jadwal_ttd_tanggal)
        || `${monthNames[Math.max(0, Number(currentDate[1]) - 1)]} ${currentDate[0] || ''}`.trim(),
      kepala_nama: clean(settings.jadwal_kepala_nama) || clean(settings.kepala_nama),
      kepala_nip: clean(settings.jadwal_kepala_nip) || clean(settings.kepala_nip),
      wakasek_nama: clean(settings.jadwal_wakasek_nama) || clean(settings.wakasek_nama),
      wakasek_nip: clean(settings.jadwal_wakasek_nip) || clean(settings.wakasek_nip),
      wakasek_jabatan: clean(settings.jadwal_wakasek_jabatan) || 'Wakasek Kurikulum'
    };
    const yearRange = {
      mulai: clean(year.tanggal_mulai).slice(0, 10) || bagian[0].rentang.mulai,
      selesai: clean(year.tanggal_selesai).slice(0, 10) || bagian[1].rentang.selesai
    };
    return {
      taId: Number(year.id),
      ta: {
        id: Number(year.id), nama: clean(year.nama),
        tanggal_mulai: clean(year.tanggal_mulai).slice(0, 10),
        tanggal_selesai: clean(year.tanggal_selesai).slice(0, 10)
      },
      semester: calendar.semester,
      warna: calendar.warna,
      rows: calendar.rows,
      bagian,
      cfg: { hari: calendar.hari_aktif },
      settings,
      kategoriLabel: Object.fromEntries(categories.map(row => [row.key, row.label])),
      bulanTahun: monthKeys(yearRange),
      judul: clean(settings.kal_judul) || 'KALENDER AKADEMIK',
      tempat: design.tempat,
      tanggal: design.tanggal,
      pengawas: { nama: design.pengawas_nama, nip: design.pengawas_nip },
      kepala: { nama: design.kepala_nama, nip: design.kepala_nip },
      wakasek: {
        nama: design.wakasek_nama, nip: design.wakasek_nip,
        jabatan: design.wakasek_jabatan
      },
      hariEfektif: Object.fromEntries(calendar.bulan.map(row => [row.bulan, row])),
      hariLabel: dbm.HARI_LABEL || []
    };
  }

  function libMonthNames() {
    return ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
      'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  }

  return Object.freeze({ list, save, remove, saveSettings, document });
}

module.exports = { createPostgresCalendarData };
