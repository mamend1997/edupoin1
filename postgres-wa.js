'use strict';

function createPostgresTenantWhatsApp(postgres, tenantData, dbm, options = {}) {
  if (!postgres || typeof postgres.withSchema !== 'function'
    || !tenantData || typeof tenantData.settings !== 'function'
    || typeof tenantData.saveSettingValues !== 'function') {
    throw new TypeError('Layanan WhatsApp PostgreSQL tenant belum lengkap.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const fetchImpl = options.fetch || globalThis.fetch;
  const normalizePhone = typeof options.normalizePhone === 'function'
    ? options.normalizePhone : value => clean(value).replace(/[^\d]/g, '');
  const plusMinutesStamp = typeof options.plusMinutesStamp === 'function'
    ? options.plusMinutesStamp : minutes => new Date(Date.now() + Number(minutes) * 60000).toISOString();
  const schemaOf = tenantId => postgres.schemaForTenantId(tenantId);
  const inTenant = (tenantId, fn) => postgres.withSchema(schemaOf(tenantId), fn);
  const isOn = value => ['1', 'true', 'on', 'ya', 'yes'].includes(String(value || '').toLowerCase());

  const alfaDefault = [
    'Assalamualaikum Bapak/Ibu wali dari {nama}.',
    '',
    'Kami informasikan bahwa {nama} (Kelas {kelas}) tercatat *{status}* pada mata pelajaran {mapel}',
    '({jam}) tanggal {tanggal} dan tidak mengikuti pembelajaran tanpa keterangan.',
    '',
    'Mohon perhatian Bapak/Ibu untuk pembinaan di rumah. Bila ada surat/keterangan, silakan sampaikan kepada wali kelas.',
    '',
    'Terima kasih.',
    '{sekolah}'
  ].join('\n');
  const izinDefault = [
    'Notifikasi Guru Tidak Hadir',
    '',
    'Guru : *{guru}*',
    'Status : *{status}*',
    'Tanggal : {tanggal}',
    'Jam pelajaran : {jam}',
    'Mapel/Kelas : {mapel} · {kelas}',
    'Alasan : {alasan}',
    '',
    'Silakan menunjuk guru pengganti pada menu *Guru Piket & Pengganti* agar kelas tetap terisi.',
    '{sekolah}'
  ].join('\n');
  const jadwalIngatDefault = [
    'Pengingat Jadwal Mengajar',
    '',
    'Bapak/Ibu *{guru}*, {menit} menit lagi jadwal mengajar dimulai:',
    '',
    'Mata pelajaran : {mapel}',
    'Kelas : {kelas}',
    'Ruang : {ruang}',
    'Jam : {jam} ({sesi})',
    '',
    'Mohon bersiap menuju kelas agar pembelajaran dimulai tepat waktu.',
    '{sekolah}'
  ].join('\n');
  const jadwalTelatDefault = [
    'Peringatan Kehadiran Mengajar',
    '',
    'Bapak/Ibu *{guru}*, jam pelajaran berikut sudah berjalan *{lewat} menit* tetapi belum ada check-in:',
    '',
    'Mata pelajaran : {mapel}',
    'Kelas : {kelas}',
    'Ruang : {ruang}',
    'Jam : {jam} ({sesi})',
    '',
    'Mohon segera lakukan *Check-in* pada menu Absensi Guru Mapel. Bila berhalangan, konfirmasi Sakit/Izin agar kelas dapat ditangani.',
    '{sekolah}'
  ].join('\n');
  const jadwalTelatAtasanDefault = [
    'Laporan Guru Belum Check-in',
    '',
    'Guru : *{guru}*',
    'Mapel : {mapel}',
    'Kelas : {kelas}',
    'Ruang : {ruang}',
    'Jam : {jam} ({sesi})',
    'Terlambat : *{lewat} menit* (belum check-in)',
    '',
    'Mohon pengawasan, atau pertimbangkan penunjukan guru pengganti pada menu *Guru Piket & Pengganti* agar kelas tetap terisi.',
    '{sekolah}'
  ].join('\n');

  function configOf(values) {
    const url = clean(values.wa_gateway_url);
    const configuredProvider = clean(values.wa_provider).toLowerCase();
    const provider = /fonnte\.(com|co\.id|id)/i.test(url) ? 'fonnte'
      : ['fonnte', 'generik'].includes(configuredProvider) ? configuredProvider : 'generik';
    return {
      aktif: String(values.wa_aktif || '0') === '1',
      url,
      token: clean(values.wa_gateway_token),
      payload: clean(values.wa_gateway_payload) || '{"target":"{phone}","message":"{message}"}',
      header: clean(values.wa_gateway_header) || 'Authorization',
      prefix: clean(values.wa_gateway_prefix),
      provider,
      cooldownJam: Math.max(0, Number(values.wa_cooldown_jam === undefined ? 24 : values.wa_cooldown_jam) || 0),
      template: clean(values.wa_template_massal) || clean(values.wa_template),
      alfaAktif: String(values.wa_alfa_aktif === undefined ? '1' : values.wa_alfa_aktif) === '1',
      alfaTemplate: clean(values.wa_template_alfa),
      izinAktif: String(values.wa_izin_aktif === undefined ? '1' : values.wa_izin_aktif) === '1',
      izinTemplate: clean(values.wa_template_izin)
    };
  }

  function scheduleConfig(values) {
    const enabled = key => values[key] === undefined || values[key] === null || clean(values[key]) === ''
      ? true : isOn(values[key]);
    const minutes = (key, fallback) => Math.max(1, Math.min(180, Number(values[key]) || fallback));
    return {
      ingatAktif: enabled('wa_jadwal_ingat_aktif'),
      ingatMenit: minutes('wa_jadwal_ingat_menit', 15),
      telatAktif: enabled('wa_jadwal_telat_aktif'),
      telatMenit: minutes('wa_jadwal_telat_menit', 15),
      telatAtasanAktif: enabled('wa_jadwal_telat_atasan_aktif'),
      piketWa: clean(values.piket_wa)
    };
  }

  function fill(template, variables) {
    return String(template || '').replace(/\{(\w+)\}/g, (match, key) =>
      variables[key] === undefined || variables[key] === null ? match : String(variables[key]));
  }

  function studentMessage(student, schoolName, userName, template) {
    const selectedTemplate = String(template || configOf({}).template || '');
    const messageTemplate = selectedTemplate || [
      '{nama} · Kelas {kelas}',
      'Pelanggaran: {pel} · Prestasi: {pres} · Poin bersih: {bersih}',
      'Status: {status} · Sanksi: {sanksi}',
      '{sekolah}'
    ].join('\n');
    return messageTemplate
      .replace(/\{nama\}/g, student.nama || '-')
      .replace(/\{kelas\}/g, student.kelas_nama || '-')
      .replace(/\{pel\}/g, String(student.pel ?? 0))
      .replace(/\{pres\}/g, String(student.pres ?? 0))
      .replace(/\{bersih\}/g, String(student.bersih ?? 0))
      .replace(/\{status\}/g, student.status && student.status.label || '-')
      .replace(/\{sanksi\}/g, student.sanksi && student.sanksi.label || '-')
      .replace(/\{sekolah\}/g, schoolName || '')
      .replace(/\{guru\}/g, clean(userName) || '-');
  }

  async function config(tenantId) {
    const values = await tenantData.settings(tenantId);
    return { values, gateway: configOf(values), schedule: scheduleConfig(values) };
  }

  async function settingsView(tenantId) {
    const { values, gateway, schedule } = await config(tenantId);
    const counts = await inTenant(tenantId, () => postgres.query(
      `SELECT
         COUNT(*) FILTER (WHERE jenis='alfa-siswa') AS alfa,
         COUNT(*) FILTER (WHERE jenis='izin-guru') AS izin,
         COUNT(*) FILTER (WHERE jenis='jadwal-ingat') AS jadwal_ingat,
         COUNT(*) FILTER (WHERE jenis IN ('jadwal-telat','jadwal-telat-atasan')) AS jadwal_telat
       FROM wa_log`
    ));
    return {
      ok: true,
      config: {
        aktif: gateway.aktif, url: gateway.url, token_set: Boolean(gateway.token),
        payload: gateway.payload, header: gateway.header, prefix: gateway.prefix,
        cooldown_jam: gateway.cooldownJam, template: gateway.template,
        kepsek_wa: clean(values.kepsek_wa), wakasek_kur_wa: clean(values.wakasek_kur_wa),
        absensi_wa_aktif: String(values.absensi_wa_aktif || '0') === '1' ? 1 : 0,
        absensi_wa_jam: clean(values.absensi_wa_jam) || '14:00',
        provider: gateway.provider, alfa_aktif: gateway.alfaAktif ? 1 : 0,
        izin_aktif: gateway.izinAktif ? 1 : 0,
        template_alfa: gateway.alfaTemplate, template_izin: gateway.izinTemplate,
        contoh_template_alfa: gateway.alfaTemplate || alfaDefault,
        contoh_template_izin: gateway.izinTemplate || izinDefault,
        alfa_terkirim: Number(counts.rows[0].alfa) || 0,
        izin_terkirim: Number(counts.rows[0].izin) || 0,
        jadwal_ingat_aktif: schedule.ingatAktif ? 1 : 0,
        jadwal_ingat_menit: schedule.ingatMenit,
        jadwal_telat_aktif: schedule.telatAktif ? 1 : 0,
        jadwal_telat_menit: schedule.telatMenit,
        jadwal_telat_atasan_aktif: schedule.telatAtasanAktif ? 1 : 0,
        piket_wa: schedule.piketWa,
        template_jadwal_ingat: clean(values.wa_template_jadwal_ingat),
        template_jadwal_telat: clean(values.wa_template_jadwal_telat),
        template_jadwal_telat_atasan: clean(values.wa_template_jadwal_telat_atasan),
        contoh_template_jadwal_ingat: clean(values.wa_template_jadwal_ingat) || jadwalIngatDefault,
        contoh_template_jadwal_telat: clean(values.wa_template_jadwal_telat) || jadwalTelatDefault,
        contoh_template_jadwal_telat_atasan: clean(values.wa_template_jadwal_telat_atasan) || jadwalTelatAtasanDefault,
        jadwal_ingat_terkirim: Number(counts.rows[0].jadwal_ingat) || 0,
        jadwal_telat_terkirim: Number(counts.rows[0].jadwal_telat) || 0
      },
      contoh_payload: '{"target":"{phone}","message":"{message}"}'
    };
  }

  async function saveSettings(tenantId, user, body = {}, ip = '') {
    const values = {};
    const has = key => body[key] !== undefined;
    const yes = key => isOn(body[key]) || body[key] === true;
    if (has('payload')) {
      const payload = clean(body.payload);
      if (payload) {
        try {
          JSON.parse(payload.replace(/\{phone\}/g, '0').replace(/\{message\}/g, 'x'));
        } catch (error) {
          throw new Error('Template body gateway harus berupa JSON valid (gunakan {phone} dan {message}).');
        }
      }
      values.wa_gateway_payload = payload || '{"target":"{phone}","message":"{message}"}';
    }
    if (has('cooldown_jam')) values.wa_cooldown_jam = String(Math.max(0, Math.min(720, Number(body.cooldown_jam) || 0)));
    if (has('aktif')) values.wa_aktif = yes('aktif') ? '1' : '0';
    if (has('url')) values.wa_gateway_url = clean(body.url);
    if (clean(body.token)) values.wa_gateway_token = clean(body.token);
    if (String(body.token_hapus || '') === '1') values.wa_gateway_token = '';
    if (has('header')) values.wa_gateway_header = clean(body.header) || 'Authorization';
    if (has('prefix')) values.wa_gateway_prefix = String(body.prefix || '');
    if (has('template')) values.wa_template_massal = String(body.template || '');
    if (clean(body.template_utama)) values.wa_template = String(body.template_utama);
    if (has('input_cooldown_jam')) {
      values.input_cooldown_jam = String(Math.max(0, Math.min(720, Number(body.input_cooldown_jam) || 0)));
    }
    if (has('absensi_wa_aktif')) values.absensi_wa_aktif = yes('absensi_wa_aktif') ? '1' : '0';
    if (has('absensi_wa_jam')) {
      const time = clean(body.absensi_wa_jam);
      if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        throw new Error('Jam kirim absensi tidak valid (HH:MM).');
      }
      if (time) values.absensi_wa_jam = time;
    }
    if (has('provider')) {
      const provider = clean(body.provider).toLowerCase();
      values.wa_provider = ['fonnte', 'generik'].includes(provider) ? provider : 'generik';
    }
    if (has('alfa_aktif')) values.wa_alfa_aktif = yes('alfa_aktif') ? '1' : '0';
    if (has('izin_aktif')) values.wa_izin_aktif = yes('izin_aktif') ? '1' : '0';
    if (has('template_alfa')) values.wa_template_alfa = String(body.template_alfa || '');
    if (has('template_izin')) values.wa_template_izin = String(body.template_izin || '');

    for (const [input, key] of [
      ['jadwal_ingat_aktif', 'wa_jadwal_ingat_aktif'],
      ['jadwal_telat_aktif', 'wa_jadwal_telat_aktif'],
      ['jadwal_telat_atasan_aktif', 'wa_jadwal_telat_atasan_aktif']
    ]) {
      if (has(input)) values[key] = yes(input) ? '1' : '0';
    }
    for (const [input, key, label] of [
      ['jadwal_ingat_menit', 'wa_jadwal_ingat_menit', 'waktu pengingat sebelum jam pelajaran'],
      ['jadwal_telat_menit', 'wa_jadwal_telat_menit', 'batas keterlambatan check-in']
    ]) {
      if (!has(input)) continue;
      const minutes = Number(body[input]);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 180) {
        throw new Error(`Menit ${label} harus antara 1 dan 180.`);
      }
      values[key] = String(Math.round(minutes));
    }
    for (const [input, key] of [
      ['template_jadwal_ingat', 'wa_template_jadwal_ingat'],
      ['template_jadwal_telat', 'wa_template_jadwal_telat'],
      ['template_jadwal_telat_atasan', 'wa_template_jadwal_telat_atasan']
    ]) {
      if (has(input)) values[key] = String(body[input] || '').slice(0, 3000);
    }
    for (const [key, label] of [
      ['kepsek_wa', 'Kepala Sekolah'], ['wakasek_kur_wa', 'Wakasek Kurikulum'], ['piket_wa', 'Guru Piket']
    ]) {
      if (!has(key)) continue;
      const raw = clean(body[key]);
      const phone = raw ? normalizePhone(raw) : '';
      if (raw && !phone) throw new Error(`Nomor WhatsApp ${label} tidak valid.`);
      values[key] = phone;
    }
    if (Object.keys(values).length) {
      await tenantData.saveSettingValues(
        tenantId, user, values, ip, 'UBAH PENGATURAN WHATSAPP'
      );
    }
    return { ok: true, pesan: 'Pengaturan disimpan.' };
  }

  async function send(phone, message, overrides = {}, tenantId) {
    const saved = tenantId ? (await config(tenantId)).gateway : {};
    const gateway = { ...saved, ...(overrides || {}) };
    if (/fonnte\.(com|co\.id|id)/i.test(String(gateway.url || ''))) gateway.provider = 'fonnte';
    if (!gateway.aktif || !gateway.url) return { status: 'manual', error: '' };
    const target = clean(phone).replace(/[^\d]/g, '');
    if (!target) return { status: 'gagal', error: 'Nomor tujuan kosong.' };
    const headers = {};
    let body;
    if (gateway.provider === 'fonnte') {
      const token = clean(gateway.token).replace(/^Bearer\s+/i, '');
      if (!token) return { status: 'gagal', error: 'Token Fonnte belum diisi.' };
      headers.Authorization = token;
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams({ target, message: String(message || '') }).toString();
    } else {
      if (gateway.token && gateway.header) {
        headers[gateway.header] = `${gateway.prefix || ''}${gateway.token}`;
      }
      headers['Content-Type'] = 'application/json';
      const raw = String(gateway.payload || '{"target":"{phone}","message":"{message}"}')
        .replace(/\{phone\}/g, target)
        .replace(/\{message\}/g, String(message || '').replace(/\n/g, '\\n'));
      let payload;
      try { payload = JSON.parse(raw); } catch (error) { payload = { target, message: String(message || '') }; }
      body = JSON.stringify(payload);
    }
    if (typeof fetchImpl !== 'function') return { status: 'gagal', error: 'Fetch gateway tidak tersedia.' };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetchImpl(gateway.url, {
        method: 'POST', headers, body, signal: controller.signal
      });
      const text = await response.text();
      if (!response.ok) return { status: 'gagal', error: `HTTP ${response.status} ${text.slice(0, 160)}` };
      if (gateway.provider === 'fonnte') {
        try {
          const parsed = JSON.parse(text);
          if (parsed && parsed.status === false) {
            return { status: 'gagal', error: String(parsed.reason || text).slice(0, 200) };
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      return { status: 'terkirim', error: '', response: text.slice(0, 300) };
    } catch (error) {
      return { status: 'gagal', error: error.message || 'Pengiriman WhatsApp gagal.' };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function lastMap(tenantId) {
    const result = await inTenant(tenantId, () => postgres.query(
      `SELECT siswa_id,MAX(created_at) AS terakhir FROM wa_log
       WHERE siswa_id IS NOT NULL GROUP BY siswa_id`
    ));
    return new Map(result.rows.map(row => [Number(row.siswa_id), clean(row.terakhir)]));
  }

  function lockOf(studentId, map, cooldownHours) {
    const hours = Number(cooldownHours);
    if (!hours) return null;
    const last = map.get(Number(studentId));
    if (!last) return null;
    const timestamp = new Date(String(last).replace(' ', 'T')).getTime();
    if (!Number.isFinite(timestamp)) return null;
    const remaining = timestamp + hours * 3600000 - Date.now();
    if (remaining <= 0) return null;
    return {
      terakhir: last,
      sampai: plusMinutesStamp(Math.ceil(remaining / 60000)),
      sisa_jam: Math.max(1, Math.ceil(remaining / 3600000))
    };
  }

  async function addLog(tenantId, row = {}) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `INSERT INTO wa_log(
          siswa_id,nama,phone,jenis,pesan,oleh,oleh_nama,created_at,status,sumber,ta_id,error,ref,modul
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [
          Number(row.siswaId) || null, clean(row.nama), clean(row.phone), clean(row.jenis),
          String(row.pesan || ''), Number(row.oleh) || null, clean(row.olehNama),
          row.createdAt || now(), clean(row.status) || 'terkirim', clean(row.sumber) || 'gateway',
          Number(row.taId) || null, clean(row.error), clean(row.ref) || null, clean(row.modul) || null
        ]
      );
      return Number(result.rows[0].id);
    });
  }

  async function logs(tenantId, limit = 100) {
    const bounded = Math.max(1, Math.min(500, Number(limit) || 100));
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT l.*,s.kelas_id,k.nama AS kelas_nama
         FROM wa_log l LEFT JOIN siswa s ON s.id=l.siswa_id
         LEFT JOIN kelas k ON k.id=s.kelas_id
         ORDER BY l.id DESC LIMIT $1`,
        [bounded]
      );
      return result.rows;
    });
  }

  return Object.freeze({
    config, settingsView, saveSettings, send, lastMap, lockOf, addLog, logs,
    studentMessage, fill, defaults: {
      alfa: alfaDefault, izin: izinDefault,
      jadwalIngat: jadwalIngatDefault,
      jadwalTelat: jadwalTelatDefault,
      jadwalTelatAtasan: jadwalTelatAtasanDefault
    }
  });
}

module.exports = { createPostgresTenantWhatsApp };
