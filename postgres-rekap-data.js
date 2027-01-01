'use strict';

function createPostgresRekapData(postgres, options = {}) {
  if (!postgres || typeof postgres.query !== 'function' || typeof postgres.withSchema !== 'function') {
    throw new TypeError('Rekap PostgreSQL membutuhkan adaptor database.');
  }
  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const num = value => Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(clean(value));
  const today = typeof options.today === 'function' ? options.today : () => new Date().toISOString().slice(0, 10);
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const timeZone = options.timeZone || 'Asia/Jakarta';
  const fetchRequest = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch;
  const schemaFor = tenantId => {
    const id = num(tenantId);
    if (!id || typeof postgres.schemaForTenantId !== 'function') throw new Error('Tenant PostgreSQL tidak valid.');
    return postgres.schemaForTenantId(id);
  };
  const inTenant = (tenantId, fn) => postgres.withSchema(schemaFor(tenantId), fn);
  const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
  const addDays = (date, offset) => {
    const value = new Date(`${date}T12:00:00Z`);
    value.setUTCDate(value.getUTCDate() + Number(offset || 0));
    return value.toISOString().slice(0, 10);
  };
  const dateLabel = value => validDate(value)
    ? new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
      .format(new Date(`${value}T00:00:00.000Z`))
    : clean(value);
  const GURU_STATUS_LABEL = { hadir: 'Hadir', izin: 'Izin', sakit: 'Sakit', alpha: 'Alpha', belum: 'Belum Dicatat' };
  const SISWA_LABEL = { H: 'Hadir', S: 'Sakit', I: 'Izin', A: 'Alpha', B: 'Bolos' };
  function localMinuteNow() {
    const value = now();
    const text = value instanceof Date ? value.toISOString() : clean(value);
    if (value instanceof Date || /(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) {
      const date = value instanceof Date ? value : new Date(text);
      if (Number.isNaN(date.getTime())) return null;
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).formatToParts(date);
      const get = type => Number((parts.find(part => part.type === type) || {}).value);
      return get('hour') * 60 + get('minute');
    }
    const match = /(?:T|\s)(\d{2}):(\d{2})/.exec(text);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  }
  function safeGatewayUrl(value) {
    try {
      const target = new URL(clean(value));
      const host = target.hostname.toLowerCase();
      if (target.protocol !== 'https:' || target.username || target.password
        || target.port && target.port !== '443'
        || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
        || host.endsWith('.internal') || host === 'metadata.google.internal') return false;
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
        const [a,b] = host.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127 || a === 169 && b === 254
          || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168
          || a === 100 && b >= 64 && b <= 127 || a >= 224) return false;
      }
      if (host.includes(':')) return false;
      return true;
    } catch (_) { return false; }
  }

  async function settings() {
    const result = await postgres.query('SELECT key,value FROM settings');
    return Object.fromEntries(result.rows.map(row => [row.key, row.value]));
  }
  async function resolveTa(requested) {
    if (num(requested)) {
      const selected = await postgres.query('SELECT id FROM tahun_ajaran WHERE id=$1', [num(requested)]);
      if (selected.rowCount) return num(selected.rows[0].id);
    }
    const cfg = await settings();
    if (num(cfg.ta_aktif)) {
      const selected = await postgres.query('SELECT id FROM tahun_ajaran WHERE id=$1', [num(cfg.ta_aktif)]);
      if (selected.rowCount) return num(selected.rows[0].id);
    }
    const active = await postgres.query(
      'SELECT id FROM tahun_ajaran ORDER BY CASE WHEN aktif=1 THEN 0 ELSE 1 END,id DESC LIMIT 1'
    );
    return active.rowCount ? num(active.rows[0].id) : 0;
  }
  async function rangeOf(query = {}) {
    const taId = await resolveTa(query.ta);
    const taResult = taId ? await postgres.query('SELECT * FROM tahun_ajaran WHERE id=$1', [taId]) : { rows: [] };
    const ta = taResult.rows[0] || {};
    const tgl = validDate(query.tanggal) ? clean(query.tanggal) : today();
    const periode = ['harian', 'mingguan', 'bulanan', 'tahun', 'custom'].includes(clean(query.periode))
      ? clean(query.periode) : 'bulanan';
    let dari = tgl, sampai = tgl, label = '';
    if (periode === 'harian') label = dateLabel(tgl);
    else if (periode === 'mingguan') {
      const dow = new Date(`${tgl}T12:00:00Z`).getUTCDay();
      dari = addDays(tgl, -((dow + 6) % 7));
      sampai = addDays(dari, 6);
      label = `${dateLabel(dari)} – ${dateLabel(sampai)}`;
    } else if (periode === 'bulanan') {
      dari = `${tgl.slice(0, 7)}-01`;
      const [year, month] = tgl.split('-').map(Number);
      sampai = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      label = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', month: 'long', year: 'numeric' })
        .format(new Date(`${dari}T00:00:00.000Z`));
    } else if (periode === 'tahun') {
      dari = validDate(ta.tanggal_mulai) ? ta.tanggal_mulai : `${tgl.slice(0, 4)}-07-01`;
      sampai = validDate(ta.tanggal_selesai) ? ta.tanggal_selesai : `${Number(tgl.slice(0, 4)) + 1}-06-30`;
      label = `Tahun Pelajaran ${ta.nama || '-'}`;
    } else {
      const a = validDate(query.dari) ? clean(query.dari) : tgl;
      const b = validDate(query.sampai) ? clean(query.sampai) : tgl;
      dari = a <= b ? a : b;
      sampai = a <= b ? b : a;
      label = `${dateLabel(dari)} – ${dateLabel(sampai)}`;
    }
    if ((Date.parse(`${sampai}T00:00:00Z`) - Date.parse(`${dari}T00:00:00Z`)) > 400 * 86400000) {
      sampai = addDays(dari, 400);
    }
    return { taId, ta, periode, dari, sampai, tgl, label };
  }
  async function classes() {
    const result = await postgres.query(
      `SELECT k.id,k.nama,k.tingkat,k.tahun_ajaran_id AS ta_id,k.wali_id,
        COALESCE(u.nama,'') AS wali_nama,COALESCE(u.phone,'') AS wali_phone
       FROM kelas k LEFT JOIN users u ON u.id=k.wali_id ORDER BY k.tahun_ajaran_id,k.urut,k.nama`
    );
    return result.rows;
  }
  async function roster(kelasId, activeOnly = true) {
    const status = activeOnly ? " AND s.status='aktif'" : '';
    const result = await postgres.query(
      `SELECT DISTINCT ON (s.id) s.id,s.nama,COALESCE(s.nisn,'') AS nisn,COALESCE(s.nis,'') AS nis,
        COALESCE(sk.kelas_id,s.kelas_id) AS kelas_id,k.nama AS kelas_nama
       FROM siswa s LEFT JOIN siswa_kelas sk ON sk.siswa_id=s.id
       LEFT JOIN kelas k ON k.id=COALESCE(sk.kelas_id,s.kelas_id)
       WHERE COALESCE(sk.kelas_id,s.kelas_id)=$1${status}
       ORDER BY s.id,COALESCE(sk.kelas_id,s.kelas_id)`,
      [num(kelasId)]
    );
    return result.rows;
  }
  async function mapelList() {
    const result = await postgres.query('SELECT id,kode,nama,aktif FROM mapel ORDER BY nama');
    return result.rows;
  }
  async function attendancePointConfig() {
    const cfg = await settings();
    const result = await postgres.query(
      "SELECT auto_key,id,nama,poin,aktif FROM kategori WHERE auto_key IN ('absensi_alfa','absensi_bolos')"
    );
    const byKey = new Map(result.rows.map(row => [row.auto_key, row]));
    const asEntry = (key, fallback, label) => {
      const row = byKey.get(key);
      return row ? { id: num(row.id), nama: row.nama, poin: num(row.poin), aktif: !!num(row.aktif) }
        : { id: null, nama: label, poin: num(cfg[fallback]) || (key === 'absensi_alfa' ? 5 : 10), aktif: false };
    };
    return { aktif: clean(cfg.absensi_auto_poin) !== '0',
      alfa: asEntry('absensi_alfa', 'absensi_poin_alfa', 'Alpha'),
      bolos: asEntry('absensi_bolos', 'absensi_poin_bolos', 'Bolos') };
  }
  function parseIds(value) {
    if (Array.isArray(value)) return value.map(num).filter(id => id > 0);
    try {
      const parsed = JSON.parse(clean(value) || '[]');
      if (Array.isArray(parsed)) return parsed.map(num).filter(id => id > 0);
    } catch (_) {}
    return clean(value).split(',').map(num).filter(id => id > 0);
  }
  async function teacherRecap(tenantId, query = {}) {
    return inTenant(tenantId, async () => {
      const range = await rangeOf(query);
      const guruId = num(query.guru), mapelId = num(query.mapel);
      const classesById = new Map((await classes()).map(row => [num(row.id), row.nama]));
      const schedules = range.taId ? (await postgres.query(
        `SELECT j.*,m.nama AS mapel_nama,m.kode AS mapel_kode,u.nama AS guru_nama
         FROM jadwal j LEFT JOIN mapel m ON m.id=j.mapel_id LEFT JOIN users u ON u.id=j.guru_id
         WHERE j.ta_id=$1 ORDER BY j.hari,j.sesi,j.id`, [range.taId]
      )).rows : [];
      const attendances = (await postgres.query(
        `SELECT * FROM absensi_guru WHERE ta_id=$1 AND tanggal BETWEEN $2 AND $3`,
        [range.taId, range.dari, range.sampai]
      )).rows;
      const excused = (await postgres.query(
        `SELECT * FROM absensi_guru_izin WHERE tanggal BETWEEN $1 AND $2`, [range.dari, range.sampai]
      )).rows;
      const ignored = new Set((await postgres.query(
        'SELECT jadwal_id,tanggal FROM absensi_guru_abaikan WHERE tanggal BETWEEN $1 AND $2', [range.dari, range.sampai]
      )).rows.map(row => `${num(row.jadwal_id)}|${row.tanggal}`));
      const cfg = await settings();
      let sessions = [];
      try { sessions = JSON.parse(cfg.jadwal_sesi || '[]'); } catch (_) {}
      const absMap = new Map(attendances.map(row => [`${num(row.jadwal_id)}|${row.tanggal}`, row]));
      const izinMap = new Map(excused.map(row => [`${num(row.jadwal_id)}|${row.tanggal}`, row]));
      const start = range.dari, end = range.sampai < today() ? range.sampai : today();
      const rows = [];
      for (let date = start; date <= end; date = addDays(date, 1)) {
        const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
        for (const slot of schedules.filter(item => num(item.hari) === weekday)) {
          const attendance = absMap.get(`${num(slot.id)}|${date}`) || null;
          const izin = izinMap.get(`${num(slot.id)}|${date}`) || null;
          if (!attendance && !izin && ignored.has(`${num(slot.id)}|${date}`)) continue;
          let session;
          try { session = sessions.find(item => num(item.idx) === num(slot.sesi)); } catch (_) {}
          let status = attendance ? clean(attendance.status) : (izin ? clean(izin.status) : (date < today() ? 'alpha' : 'belum'));
          if (guruId && num((attendance || izin || {}).guru_id || slot.guru_id) !== guruId) continue;
          if (mapelId && num(slot.mapel_id) !== mapelId) continue;
          rows.push({
            tanggal: date, hari_label: ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'][weekday],
            guru_id: num((attendance || izin || {}).guru_id || slot.guru_id), guru_nama: slot.guru_nama || '',
            guru_asli: slot.guru_nama || '', jadwal_id: num(slot.id), jadwal_ids: [num(slot.id)],
            absensi_id: attendance ? num(attendance.id) : (izin ? num(izin.id) : null),
            absensi_ids: attendance ? [num(attendance.id)] : (izin ? [num(izin.id)] : []),
            mapel_id: num(slot.mapel_id), mapel_nama: slot.mapel_nama || '', penugasan_pengganti: false,
            sesi: num(slot.sesi), label_sesi: clean(session && session.label) || `Jam ke-${num(slot.sesi)}`,
            jam: session ? `${clean(session.mulai)}–${clean(session.selesai)}` : '',
            kelas_nama: parseIds(slot.kelas_ids).map(id => classesById.get(id)).filter(Boolean).join(', '),
            status, status_label: GURU_STATUS_LABEL[status] || status,
            materi: clean((attendance || izin || {}).materi), catatan: clean((attendance || izin || {}).catatan),
            waktu_submit: clean((attendance || izin || {}).waktu_submit), foto_url: clean((attendance || izin || {}).foto_url),
            alpha: status === 'alpha' ? 1 : 0, ada_izin: !!izin, ...(izin ? { dari_izin: true, catatan_pengganti: 'digantikan guru lain' } : {})
          });
        }
      }
      rows.sort((a, b) => b.tanggal.localeCompare(a.tanggal) || a.guru_nama.localeCompare(b.guru_nama) || a.sesi - b.sesi);
      const perGuru = new Map();
      for (const row of rows) {
        const item = perGuru.get(row.guru_id) || { guru_id: row.guru_id, guru_nama: row.guru_nama, mapel_kosong: false,
          H: 0, I: 0, S: 0, A: 0, belum: 0, total: 0, mapel: new Set(), materi: 0 };
        if (row.status === 'hadir') item.H++;
        else if (row.status === 'izin') item.I++;
        else if (row.status === 'sakit') item.S++;
        else if (row.status === 'alpha') item.A++;
        else item.belum++;
        if (row.status === 'hadir' && row.materi.trim().length >= 4) item.materi++;
        if (row.mapel_nama) item.mapel.add(row.mapel_nama);
        item.total++;
        perGuru.set(row.guru_id, item);
      }
      const guru = [...perGuru.values()].map(item => ({ ...item, mapel: [...item.mapel],
        persen: item.total > item.belum ? Math.round(item.H / (item.total - item.belum) * 1000) / 10 : 0
      })).sort((a, b) => a.guru_nama.localeCompare(b.guru_nama));
      const hitung = rows.reduce((total, row) => {
        const key = row.status === 'hadir' ? 'H' : row.status === 'izin' ? 'I' : row.status === 'sakit' ? 'S'
          : row.status === 'alpha' ? 'A' : 'belum';
        total[key]++; total.total++; return total;
      }, { H: 0, I: 0, S: 0, A: 0, belum: 0, total: 0 });
      const guruList = (await postgres.query(
        'SELECT id,nama,nip,jabatan FROM users WHERE aktif=1 ORDER BY nama'
      )).rows;
      return { ...range, rows: rows.slice(0, 4000), jumlah_baris: rows.length, truncated: rows.length > 4000,
        guru, hitung, guru_list: guruList, mapel_list: await mapelList(),
        filter: { guru: guruId, mapel: mapelId }, satuan: 'mapel-per-hari' };
    });
  }
  async function studentRecap(tenantId, query = {}) {
    return inTenant(tenantId, async () => {
      const range = await rangeOf(query);
      const kelasId = num(query.kelas), siswaId = num(query.siswa), mapelId = num(query.mapel);
      const values = [range.dari, range.sampai, range.taId];
      let where = ['a.tanggal BETWEEN $1 AND $2', 'COALESCE(se.ta_id,j.ta_id)=$3'];
      const add = (clause, value) => { values.push(value); where.push(clause.replace('?', `$${values.length}`)); };
      if (kelasId) add('a.kelas_id=?', kelasId);
      if (siswaId) add('a.siswa_id=?', siswaId);
      if (mapelId) add('COALESCE(se.mapel_id,j.mapel_id)=?', mapelId);
      if (clean(query.q)) {
        values.push(`%${clean(query.q).toLowerCase()}%`);
        where.push(`(lower(sd.nama) LIKE $${values.length} OR lower(COALESCE(sd.nisn,'')) LIKE $${values.length} OR lower(COALESCE(sd.nis,'')) LIKE $${values.length})`);
      }
      const result = await postgres.query(
        `SELECT a.id,a.tanggal,a.siswa_id,a.status,a.keterangan,a.oleh_nama,a.kelas_id,
          sd.nama AS siswa_nama,COALESCE(sd.nisn,'') AS nisn,COALESCE(sd.nis,'') AS nis,
          k.nama AS kelas_nama,m.nama AS mapel_nama,COALESCE(se.mapel_id,j.mapel_id) AS mapel_id,
          j.sesi,se.pencatat,se.pencatat_role
         FROM absensi_siswa a LEFT JOIN absensi_sesi se ON se.id=a.sesi_id
         LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
         LEFT JOIN mapel m ON m.id=COALESCE(se.mapel_id,j.mapel_id)
         LEFT JOIN siswa sd ON sd.id=a.siswa_id LEFT JOIN kelas k ON k.id=a.kelas_id
         WHERE ${where.join(' AND ')} ORDER BY a.tanggal,j.sesi,sd.nama LIMIT 8001`, values
      );
      const sourceRows = result.rows.slice(0, 8000);
      const deduped = new Map();
      const priority = { H: 0, S: 1, I: 1, A: 2, B: 3 };
      for (const row of sourceRows) {
        const key = `${row.tanggal}|${row.siswa_id}|${row.kelas_id || 0}|${row.mapel_id || 0}`;
        const current = deduped.get(key);
        if (!current) deduped.set(key, { ...row, ids: [num(row.id)] });
        else {
          current.ids.push(num(row.id));
          if ((priority[row.status] || 0) > (priority[current.status] || 0)) {
            current.status = row.status; current.keterangan = row.keterangan || current.keterangan;
            current.oleh_nama = row.oleh_nama || current.oleh_nama; current.pencatat = row.pencatat || current.pencatat;
            current.sesi = Math.min(num(current.sesi), num(row.sesi));
          } else if (!current.keterangan && row.keterangan) current.keterangan = row.keterangan;
        }
      }
      const rows = [...deduped.values()];
      const perSiswa = new Map(), perMapel = new Map();
      for (const row of rows) {
        const key = num(row.siswa_id);
        const item = perSiswa.get(key) || { siswa_id: key, nama: row.siswa_nama, nisn: row.nisn, nis: row.nis,
          kelas_id: row.kelas_id, kelas_nama: row.kelas_nama, H: 0, S: 0, I: 0, A: 0, B: 0, total: 0, mapel: {} };
        item[row.status] = (item[row.status] || 0) + 1; item.total++;
        if (row.mapel_nama) item.mapel[row.mapel_nama] = (item.mapel[row.mapel_nama] || 0) + 1;
        perSiswa.set(key, item);
        if (row.mapel_nama) {
          const summary = perMapel.get(row.mapel_nama) || { nama: row.mapel_nama, H: 0, S: 0, I: 0, A: 0, B: 0, total: 0 };
          summary[row.status]++; summary.total++; perMapel.set(row.mapel_nama, summary);
        }
      }
      if (kelasId && !siswaId) for (const student of await roster(kelasId)) {
        if (!perSiswa.has(num(student.id))) perSiswa.set(num(student.id), {
          siswa_id: num(student.id), nama: student.nama, nisn: student.nisn, nis: student.nis,
          kelas_id: student.kelas_id, kelas_nama: student.kelas_nama, H: 0, S: 0, I: 0, A: 0, B: 0, total: 0, mapel: {}
        });
      }
      const siswa = [...perSiswa.values()].map(row => ({ ...row, tidak_hadir: row.S + row.I + row.A + row.B,
        persen_hadir: row.total ? Math.round(row.H / row.total * 1000) / 10 : 0
      })).sort((a, b) => String(a.kelas_nama).localeCompare(String(b.kelas_nama)) || a.nama.localeCompare(b.nama));
      const total = siswa.reduce((out, row) => {
        for (const key of ['H','S','I','A','B','total']) out[key] += row[key] || 0;
        return out;
      }, { H: 0, S: 0, I: 0, A: 0, B: 0, total: 0 });
      const kelasRows = await classes();
      const studentsList = (await postgres.query(
        `SELECT DISTINCT ON (s.id) s.id,s.nama,COALESCE(s.nisn,'') AS nisn,
          COALESCE(sk.kelas_id,s.kelas_id) AS kelas_id,k.nama AS kelas_nama
         FROM siswa s LEFT JOIN siswa_kelas sk ON sk.siswa_id=s.id
         LEFT JOIN kelas k ON k.id=COALESCE(sk.kelas_id,s.kelas_id)
         WHERE s.status='aktif' ORDER BY s.id,COALESCE(sk.kelas_id,s.kelas_id)`
      )).rows;
      return { ...range, rows: rows.slice(0, 5000), jumlah_baris_asli: sourceRows.length, kelasId, siswaId, mapelId,
        siswa: siswaId ? (perSiswa.has(siswaId) ? siswa.filter(row => row.siswa_id === siswaId) : []) : siswa,
        mapel_ringkas: [...perMapel.values()].sort((a, b) => a.nama.localeCompare(b.nama)),
        total, kelas_list: kelasRows, siswa_list: studentsList, mapel_list: await mapelList(), label_status: SISWA_LABEL };
    });
  }
  async function ranking(tenantId, query = {}) {
    const data = await studentRecap(tenantId, query);
    const limit = Math.max(3, Math.min(50, num(query.limit) || 10));
    const sort = key => data.siswa.filter(row => row[key] > 0)
      .sort((a, b) => b[key] - a[key] || a.nama.localeCompare(b.nama))
      .slice(0, limit).map((row, index) => ({ ...row, peringkat: index + 1, nilai: row[key] }));
    return { dari: data.dari, sampai: data.sampai, label: data.label, periode: data.periode,
      ranking: { izin: sort('I'), sakit: sort('S'), alfa: sort('A'), bolos: sort('B') },
      total: data.total, jumlah_siswa: data.siswa.length, kelas_list: data.kelas_list, label_status: SISWA_LABEL };
  }
  const defaultAssessmentCategories = {
    akpd: [{ key: 'pribadi', label: 'Bidang Pribadi' }, { key: 'sosial', label: 'Bidang Sosial' },
      { key: 'belajar', label: 'Bidang Belajar' }, { key: 'karir', label: 'Bidang Karir' }],
    riasec: ['Realistic (R)', 'Investigative (I)', 'Artistic (A)', 'Social (S)', 'Enterprising (E)', 'Conventional (C)']
      .map((label, index) => ({ key: 'RIASEC'[index], label })),
    gaya: [{ key: 'visual', label: 'Visual' }, { key: 'auditorial', label: 'Auditorial' }, { key: 'kinestetik', label: 'Kinestetik' }],
    kesulitan: [{ key: 'internal', label: 'Faktor Internal' }, { key: 'eksternal', label: 'Faktor Eksternal' }]
  };
  function parseJson(value, fallback) {
    if (value && typeof value === 'object') return value;
    try { return value ? JSON.parse(String(value)) : fallback; } catch (_) { return fallback; }
  }
  function roleList(user) {
    const raw = parseJson(user && user.roles, []);
    return [...new Set([clean(user && user.role), ...(Array.isArray(raw) ? raw : [])].filter(Boolean))];
  }
  async function monthlyRecap(tenantId, user, query = {}, assessmentCategories = defaultAssessmentCategories) {
    return inTenant(tenantId, async () => {
      const month = /^\d{4}-\d{2}$/.test(clean(query.bulan)) ? clean(query.bulan) : today().slice(0, 7);
      const [year, monthNum] = month.split('-').map(Number);
      if (monthNum < 1 || monthNum > 12) throw fail(400, 'Bulan rekap tidak valid.');
      const from = `${month}-01`;
      const through = new Date(Date.UTC(year, monthNum, 0)).toISOString().slice(0, 10);
      const allClasses = await postgres.query(
        `SELECT k.id,k.nama,k.tingkat,k.wali_id,COALESCE(u.nama,'') AS wali_nama,
          COALESCE(u.nip,'') AS wali_nip,COALESCE(u.phone,'') AS wali_phone
         FROM kelas k LEFT JOIN users u ON u.id=k.wali_id ORDER BY k.tahun_ajaran_id,k.urut,k.nama`
      );
      const broadRoles = new Set(['admin','kepala_sekolah','wakasek_kurikulum','guru_bk','kesiswaan','tu']);
      const roles = roleList(user);
      const luas = roles.some(role => broadRoles.has(role));
      const allowedClasses = luas ? allClasses.rows
        : allClasses.rows.filter(row => num(row.wali_id) === num(user && user.id));
      const classId = num(query.kelas) || num((allowedClasses[0] || {}).id);
      const selectedClass = allowedClasses.find(row => num(row.id) === classId);
      if (!selectedClass) {
        return { error: allowedClasses.length ? 'Anda hanya dapat melihat kelas yang Anda ampu.' : 'Tidak ada kelas yang dapat diakses.',
          kelas_list: allowedClasses, bulan: month, label: `${month}` };
      }
      const students = await roster(classId);
      const studentIds = students.map(row => num(row.id));
      const attendanceRows = studentIds.length ? (await postgres.query(
        `SELECT a.siswa_id,a.status,a.tanggal FROM absensi_siswa a
         LEFT JOIN siswa sd ON sd.id=a.siswa_id
         WHERE a.tanggal BETWEEN $1 AND $2 AND COALESCE(a.kelas_id,sd.kelas_id)=$3
           AND a.siswa_id=ANY($4::bigint[])`,
        [from, through, classId, studentIds]
      )).rows : [];
      const attendance = new Map();
      for (const row of attendanceRows) {
        const id = num(row.siswa_id);
        const total = attendance.get(id) || { H: 0, S: 0, I: 0, A: 0, B: 0, total: 0 };
        if (Object.hasOwn(total, row.status)) total[row.status]++;
        total.total++;
        attendance.set(id, total);
      }
      const incidents = studentIds.length ? (await postgres.query(
        `SELECT e.siswa_id,e.tanggal,e.jenis,e.poin,e.keterangan,k.nama AS kategori,e.sumber,e.lokasi,e.jam
         FROM kejadian e LEFT JOIN kategori k ON k.id=e.kategori_id
         WHERE e.tanggal BETWEEN $1 AND $2 AND e.siswa_id=ANY($3::bigint[]) ORDER BY e.tanggal DESC,e.id DESC`,
        [from, through, studentIds]
      )).rows : [];
      const incidentMap = new Map();
      for (const row of incidents) {
        const id = num(row.siswa_id);
        const total = incidentMap.get(id) || { pel: 0, pres: 0, jumlah: 0 };
        if (row.jenis === 'prestasi') total.pres += num(row.poin); else total.pel += num(row.poin);
        total.jumlah++;
        incidentMap.set(id, total);
      }
      const instrumentRows = (await postgres.query(
        'SELECT kode,nama FROM asesmen_instrumen ORDER BY kode'
      )).rows;
      const assessments = [];
      for (const instrument of instrumentRows) {
        const results = await postgres.query(
          'SELECT skor FROM asesmen_hasil WHERE kode=$1 AND kelas_id=$2', [instrument.kode, classId]
        );
        const dimensions = assessmentCategories[instrument.kode] || [];
        const aggregate = new Map(dimensions.map(dimension => [dimension.key, { label: dimension.label, sum: 0, count: 0 }]));
        for (const result of results.rows) {
          const scores = parseJson(result.skor, {});
          const dimensionsOfResult = scores && scores.dim ? scores.dim : {};
          for (const dimension of dimensions) {
            const score = dimensionsOfResult[dimension.key];
            if (!score) continue;
            const current = aggregate.get(dimension.key);
            current.sum += Number(score.sum) || 0;
            current.count += Number(score.count) || 0;
          }
        }
        const distribution = dimensions.map(dimension => {
          const score = aggregate.get(dimension.key);
          return { key: dimension.key, label: dimension.label,
            pct: score.count ? Math.round(score.sum / score.count * 1000) / 10 : 0 };
        }).sort((a, b) => b.pct - a.pct);
        assessments.push({ kode: instrument.kode, nama: instrument.nama, jumlah_terisi: results.rowCount,
          total_siswa: students.length, distribusi: distribution, utama: distribution[0] || null });
      }
      const siswa = students.map(student => {
        const h = attendance.get(num(student.id)) || { H: 0, S: 0, I: 0, A: 0, B: 0, total: 0 };
        const incident = incidentMap.get(num(student.id)) || { pel: 0, pres: 0, jumlah: 0 };
        return { siswa_id: num(student.id), nama: student.nama, nisn: student.nisn || '', nis: student.nis || '',
          H: h.H, S: h.S, I: h.I, A: h.A, B: h.B, total: h.total,
          persen_hadir: h.total ? Math.round(h.H / h.total * 1000) / 10 : 0,
          pel: incident.pel, pres: incident.pres, poin_bersih: incident.pres - incident.pel,
          jumlah_kejadian: incident.jumlah };
      }).sort((a, b) => a.nama.localeCompare(b.nama));
      const total = siswa.reduce((sum, student) => ({
        H: sum.H + student.H, S: sum.S + student.S, I: sum.I + student.I,
        A: sum.A + student.A, B: sum.B + student.B, total: sum.total + student.total,
        pel: sum.pel + student.pel, pres: sum.pres + student.pres,
        kejadian: sum.kejadian + student.jumlah_kejadian
      }), { H: 0, S: 0, I: 0, A: 0, B: 0, total: 0, pel: 0, pres: 0, kejadian: 0 });
      const taRange = await rangeOf({ ta: query.ta });
      const sekolah = await settings();
      const categoryNames = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
      return {
        bulan: month, label: `${categoryNames[monthNum - 1]} ${year}`, dari: from, sampai: through,
        kelas: { id: num(selectedClass.id), nama: selectedClass.nama, tingkat: selectedClass.tingkat,
          wali_id: selectedClass.wali_id || null, wali_nama: selectedClass.wali_nama || '',
          wali_nip: selectedClass.wali_nip || '', wali_phone: selectedClass.wali_phone || '' },
        kelas_list: allowedClasses, luas, siswa, total,
        total_persen: total.total ? Math.round(total.H / total.total * 1000) / 10 : 0,
        asesmen: assessments, kejadian: incidents.slice(0, 300), jumlah_kejadian: incidents.length,
        ta: taRange.ta || {}, sekolah
      };
    });
  }
  async function waliWaConfig(tenantId) {
    return inTenant(tenantId, async () => {
      const cfg = await settings();
      const days = clean(cfg.absensi_wa_kelas_hari || '1,2,3,4,5').split(',')
        .map(Number).filter(value => value >= 0 && value <= 6);
      const gatewayUrl = clean(cfg.wa_gateway_url);
      const source = /fonnte\.(com|co\.id|id)/i.test(gatewayUrl) ? 'fonnte' : clean(cfg.wa_provider) || 'generik';
      return {
        aktif: clean(cfg.absensi_wa_kelas_aktif) === '1',
        jam: clean(cfg.absensi_wa_kelas_jam) || '15:00',
        hari: days.length ? days : [1,2,3,4,5],
        terakhir: clean(cfg.absensi_wa_kelas_terakhir),
        gateway: {
          aktif: clean(cfg.wa_aktif) === '1' && !!gatewayUrl,
          source,
          url: gatewayUrl, token: String(cfg.wa_gateway_token || ''),
          header: clean(cfg.wa_gateway_header) || 'Authorization',
          prefix: String(cfg.wa_gateway_prefix || ''),
          payload: clean(cfg.wa_gateway_payload) || '{"target":"{phone}","message":"{message}"}',
          supported: source === 'fonnte' ? !!gatewayUrl : safeGatewayUrl(gatewayUrl)
        }
      };
    });
  }
  async function waliWaSettings(tenantId) {
    return inTenant(tenantId, async () => {
      const config = await waliWaConfig(tenantId);
      const classRows = await classes();
      const decorated = [];
      for (const row of classRows) {
        const count = await postgres.query(
          `SELECT COUNT(DISTINCT s.id) AS count FROM siswa s LEFT JOIN siswa_kelas sk ON sk.siswa_id=s.id
           WHERE s.status='aktif' AND COALESCE(sk.kelas_id,s.kelas_id)=$1`, [num(row.id)]
        );
        decorated.push({ ...row, jumlah_siswa: Number(count.rows[0].count) });
      }
      return { config: { ...config, gateway: { aktif: config.gateway.aktif, source: config.gateway.source } },
        poin: await attendancePointConfig(), kelas: decorated,
        hari_label: ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'] };
    });
  }
  async function saveWaliWaSettings(tenantId, body) {
    return inTenant(tenantId, async () => {
      const jam = clean(body.jam) || '15:00';
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(jam)) throw fail(400, 'Jam pengiriman tidak valid (format HH:MM, mis. 15:00).');
      const days = [...new Set([].concat(body.hari || []).map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a,b) => a-b);
      if (!days.length) throw fail(400, 'Pilih minimal satu hari pengiriman.');
      const active = body.aktif === true || body.aktif === 1 || body.aktif === '1' ? '1' : '0';
      const autoPoints = body.auto_poin === true || body.auto_poin === 1 || body.auto_poin === '1' ? '1' : '0';
      for (const [key, value] of [
        ['absensi_wa_kelas_jam', jam], ['absensi_wa_kelas_hari', days.join(',')],
        ['absensi_wa_kelas_aktif', active], ['absensi_auto_poin', autoPoints]
      ]) await postgres.query(
        'INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', [key, value]
      );
      return { ok: true, pesan: 'Pengaturan rekap absensi tersimpan.' };
    });
  }
  async function ensureWaSchedulerTable() {
    await postgres.query(
      `CREATE TABLE IF NOT EXISTS rekap_wa_scheduler(
        tanggal TEXT PRIMARY KEY,created_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'sending')`
    );
  }
  async function claimWaDate(tenantId, date) {
    return inTenant(tenantId, () => postgres.transaction(async () => {
      await ensureWaSchedulerTable();
      const last = await postgres.query("SELECT value FROM settings WHERE key='absensi_wa_kelas_terakhir' LIMIT 1");
      if (clean(last.rows[0] && last.rows[0].value) === date) return false;
      const inserted = await postgres.query(
        `INSERT INTO rekap_wa_scheduler(tanggal,created_at,status) VALUES($1,$2,'sending')
         ON CONFLICT(tanggal) DO NOTHING RETURNING tanggal`, [date, now()]
      );
      if (!inserted.rowCount) return false;
      await postgres.query(
        `INSERT INTO settings(key,value) VALUES('absensi_wa_kelas_terakhir',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [date]
      );
      return true;
    }));
  }
  async function finishWaDate(tenantId, date, status) {
    return inTenant(tenantId, async () => {
      await ensureWaSchedulerTable();
      await postgres.query(
        `INSERT INTO rekap_wa_scheduler(tanggal,created_at,status) VALUES($1,$2,$3)
         ON CONFLICT(tanggal) DO UPDATE SET status=EXCLUDED.status`, [date, now(), status]
      );
      await postgres.query(
        `INSERT INTO settings(key,value) VALUES('absensi_wa_kelas_terakhir',$1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [date]
      );
    });
  }
  async function waliWaPreview(tenantId, date = today(), classId = 0) {
    return inTenant(tenantId, async () => {
      const target = validDate(date) ? clean(date) : today();
      const classRows = await classes();
      const selected = classId ? classRows.filter(row => num(row.id) === num(classId)) : classRows;
      if (classId && !selected.length) throw fail(404, 'Kelas tidak ditemukan.');
      const settingsValue = await settings();
      const dayNames = ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'];
      const dateText = dateLabel(target);
      const records = [];
      for (const klass of selected) {
        const detail = await postgres.query(
          `SELECT a.status,a.keterangan,sd.nama AS siswa_nama,COALESCE(m.nama,'(tanpa mapel)') AS mapel_nama,j.sesi
           FROM absensi_siswa a LEFT JOIN absensi_sesi se ON se.id=a.sesi_id
           LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
           LEFT JOIN mapel m ON m.id=COALESCE(se.mapel_id,j.mapel_id)
           LEFT JOIN siswa sd ON sd.id=a.siswa_id WHERE a.tanggal=$1 AND a.kelas_id=$2 ORDER BY j.sesi,sd.nama`,
          [target, num(klass.id)]
        );
        const count = { H: 0, S: 0, I: 0, A: 0, B: 0 };
        const mapel = new Map(), absentNames = { S: [], I: [], A: [], B: [] };
        for (const row of detail.rows) {
          if (Object.hasOwn(count, row.status)) count[row.status]++;
          const key = row.mapel_nama || '(tanpa mapel)';
          const item = mapel.get(key) || { mapel: key, H: 0, S: 0, I: 0, A: 0, B: 0, nama: { S: [], I: [], A: [], B: [] } };
          if (Object.hasOwn(item, row.status)) item[row.status]++;
          if (['S','I','A','B'].includes(row.status) && row.siswa_nama) {
            if (!item.nama[row.status].includes(row.siswa_nama)) item.nama[row.status].push(row.siswa_nama);
            if (!absentNames[row.status].includes(row.siswa_nama)) absentNames[row.status].push(row.siswa_nama);
          }
          mapel.set(key, item);
        }
        const lines = ['*REKAP ABSENSI HARIAN*', settingsValue.sekolah_nama || '', dateText, '',
          `Kelas: *${klass.nama}*`, klass.wali_nama ? `Wali Kelas: ${klass.wali_nama}` : '', ''].filter((line, index, list) => line || (index > 0 && list[index - 1]));
        const total = count.H + count.S + count.I + count.A + count.B;
        if (!total) lines.push('Belum ada presensi yang tercatat untuk kelas ini hari ini.');
        else {
          lines.push(`Hadir: ${count.H} · Sakit: ${count.S} · Izin: ${count.I} · Alpha: ${count.A} · Bolos: ${count.B}`);
          lines.push(`Total catatan presensi: ${total} (${mapel.size} mata pelajaran)`);
          const absent = Object.entries(absentNames).filter(([, names]) => names.length);
          if (absent.length) {
            lines.push('', '*Siswa tidak hadir:*');
            const labels = { S: 'Sakit', I: 'Izin', A: 'Alpha', B: 'Bolos' };
            absent.forEach(([key, names]) => lines.push(`• ${labels[key]} (${names.length}): ${names.join(', ')}`));
          }
          lines.push('', '*Rincian per mata pelajaran:*');
          for (const subject of [...mapel.values()].sort((a,b) => a.mapel.localeCompare(b.mapel))) {
            const detailNames = ['S','I','A','B'].filter(key => subject.nama[key].length)
              .map(key => `${({ S:'Sakit',I:'Izin',A:'Alpha',B:'Bolos' })[key]}: ${subject.nama[key].join(', ')}`).join('; ');
            lines.push(`• ${subject.mapel} — H:${subject.H} S:${subject.S} I:${subject.I} A:${subject.A} B:${subject.B}${detailNames ? ` (${detailNames})` : ''}`);
          }
        }
        lines.push('', `_Pesan otomatis ${settingsValue.app_nama || 'aplikasi sekolah'} — mohon abaikan bila sudah menerima laporan lengkap._`);
        records.push({ kelas_id: num(klass.id), kelas: klass.nama, wali_nama: klass.wali_nama || '',
          phone: klass.wali_phone || '', pesan: lines.join('\n'), jumlah: total, hitung: count });
      }
      const cfg = await waliWaConfig(tenantId);
      if (classId) {
        const item = records[0];
        return { tanggal: target, tanggal_label: dateText, satu: true,
          kelas: { id: item.kelas_id, nama: item.kelas, wali_nama: item.wali_nama, phone: item.phone },
          pesan: item.pesan, hitung: item.hitung, gateway_aktif: cfg.gateway.aktif };
      }
      return { tanggal: target, tanggal_label: dateText, satu: false, rows: records, jumlah_kelas: records.length,
        tanpa_nomor: records.filter(row => !row.phone).length, gateway_aktif: cfg.gateway.aktif };
    });
  }
  async function sendWaliWa(tenantId, user, date, classId, ip = '', fetchImpl = fetchRequest) {
    const targetDate = validDate(date) ? clean(date) : today();
    const preview = await waliWaPreview(tenantId, targetDate, classId);
    const rows = preview.satu ? [{ ...preview.kelas, kelas_id: preview.kelas.id, kelas: preview.kelas.nama,
      pesan: preview.pesan, jumlah: Object.values(preview.hitung).reduce((sum, value) => sum + value, 0) }]
      : preview.rows;
    const cfg = await inTenant(tenantId, () => waliWaConfig(tenantId));
    const fonnte = cfg.gateway.aktif && (cfg.gateway.source === 'fonnte' || /fonnte\.(com|co\.id|id)/i.test(cfg.gateway.url));
    const generic = cfg.gateway.aktif && !fonnte && cfg.gateway.supported;
    const results = [];
    for (const row of rows) {
      if (!row.phone) { results.push({ ...row, status: 'tanpa-nomor', error: 'Nomor WhatsApp Wali Kelas belum diisi.' }); continue; }
      if (!row.jumlah) { results.push({ ...row, status: 'tanpa-data', error: 'Belum ada presensi pada tanggal ini.' }); continue; }
      if ((!fonnte && !generic) || (fonnte && !cfg.gateway.token) || typeof fetchImpl !== 'function') {
        results.push({ ...row, status: 'manual', error: '' }); continue;
      }
      let status = 'gagal', errorText = '';
      try {
        const headers = {};
        let requestBody, targetUrl;
        const phone = String(row.phone).replace(/[^\d]/g, '');
        if (fonnte) {
          targetUrl = 'https://api.fonnte.com/send';
          headers.Authorization = cfg.gateway.token.trim().replace(/^Bearer\s+/i, '');
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          requestBody = new URLSearchParams({ target: phone, message: row.pesan }).toString();
        } else {
          targetUrl = cfg.gateway.url;
          if (cfg.gateway.token && cfg.gateway.header) {
            headers[cfg.gateway.header] = cfg.gateway.prefix + cfg.gateway.token;
          }
          headers['Content-Type'] = 'application/json';
          const raw = cfg.gateway.payload
            .replace(/\{phone\}/g, phone)
            .replace(/\{message\}/g, String(row.pesan || '').replace(/\n/g, '\\n'));
          try { requestBody = JSON.stringify(JSON.parse(raw)); }
          catch (_) { requestBody = JSON.stringify({ target: phone, message: row.pesan }); }
        }
        const response = await fetchImpl(targetUrl, {
          method: 'POST',
          headers, body: requestBody,
          signal: AbortSignal.timeout(15000)
        });
        const text = await response.text();
        if (!response.ok) errorText = `HTTP ${response.status} ${text.slice(0, 160)}`;
        else if (fonnte) {
          let result;
          try { result = JSON.parse(text); } catch (_) {}
          if (result && result.status === false) errorText = clean(result.reason || text).slice(0, 200);
          else status = 'terkirim';
        } else status = 'terkirim';
      } catch (error) { errorText = clean(error && error.message) || 'Pengiriman WhatsApp gagal.'; }
      results.push({ ...row, status, error: errorText });
    }
    return inTenant(tenantId, async () => {
      for (const row of results) {
        await postgres.query(
          `INSERT INTO wa_log(nama,phone,jenis,pesan,oleh,oleh_nama,created_at,status,sumber,error,ta_id,modul)
           VALUES($1,$2,'rekap-absensi-kelas',$3,$4,$5,$6,$7,$8,$9,NULL,'rekap_absensi_siswa')`,
          [`Rekap ${row.kelas}`, row.phone || '', row.pesan, num(user && user.id) || null,
            clean(user && user.nama) || 'Sistem', now(), row.status,
            row.status === 'terkirim' ? 'gateway' : 'manual', row.error || '']
        );
      }
      if ((fonnte && cfg.gateway.token || generic) && !classId && targetDate === today()) {
        await finishWaDate(tenantId, targetDate, 'terkirim');
      }
      return { rows: results, terkirim: results.filter(row => row.status === 'terkirim').length, total: results.length };
    });
  }
  async function checkWaClass(tenantId) {
    const config = await waliWaConfig(tenantId);
    if (!config.aktif) return { skip: 'nonaktif' };
    if (!config.gateway.aktif || !config.gateway.url || !config.gateway.supported) return { skip: 'gateway' };
    const date = today();
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (!config.hari.includes(weekday)) return { skip: 'bukan-hari-kerja' };
    const target = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(config.jam);
    const targetMinute = target ? Number(target[1]) * 60 + Number(target[2]) : null;
    const currentMinute = localMinuteNow();
    if (targetMinute === null || currentMinute === null || currentMinute < targetMinute) {
      return { skip: 'belum-waktunya' };
    }
    if (config.terakhir === date) return { skip: 'sudah' };
    const claimed = await claimWaDate(tenantId, date);
    if (!claimed) return { skip: 'sudah' };
    try {
      const result = await sendWaliWa(tenantId, null, date, 0, '', fetchRequest);
      await finishWaDate(tenantId, date, 'selesai');
      return { sent: true, tanggal: date, terkirim: result.terkirim, total: result.total };
    } catch (error) {
      await finishWaDate(tenantId, date, 'gagal');
      throw error;
    }
  }

  async function snapshotDelete(tenantId, user, kind, payload, deleteSql, deleteArgs) {
    return inTenant(tenantId, () => postgres.transaction(async () => {
      await postgres.query(
        `CREATE TABLE IF NOT EXISTS rekap_hapus_snapshot(
          id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,kind TEXT NOT NULL,
          user_id BIGINT,created_at TEXT NOT NULL,payload JSONB NOT NULL)`
      );
      const snapshot = await postgres.query(
        'INSERT INTO rekap_hapus_snapshot(kind,user_id,created_at,payload) VALUES($1,$2,$3,$4::jsonb) RETURNING id',
        [kind, num(user && user.id) || null, now(), JSON.stringify({ dibuat: now(), oleh: clean(user && user.nama), ...payload })]
      );
      const deleted = await postgres.query(deleteSql, deleteArgs);
      await postgres.query(
        `DELETE FROM rekap_hapus_snapshot WHERE id IN
         (SELECT id FROM rekap_hapus_snapshot WHERE kind=$1 ORDER BY id DESC OFFSET 3)`, [kind]
      );
      return { deleted: deleted.rowCount, snapshot: num(snapshot.rows[0].id) };
    }));
  }
  async function deleteStudentAttendance(tenantId, user, { ids = [], siswaIds = [], filters = {} } = {}) {
    return inTenant(tenantId, async () => {
      const normalized = [...new Set(ids.map(num).filter(id => id > 0))];
      const selectedStudents = [...new Set(siswaIds.map(num).filter(id => id > 0))];
      let rows;
      if (normalized.length || selectedStudents.length) {
        const range = selectedStudents.length ? await rangeOf(filters) : null;
        rows = (await postgres.query('SELECT * FROM absensi_siswa WHERE id=ANY($1::bigint[])', [normalized])).rows;
        if (selectedStudents.length) {
          const values = [selectedStudents, range.dari, range.sampai, range.taId];
          const where = ['a.siswa_id=ANY($1::bigint[])', 'a.tanggal BETWEEN $2 AND $3',
            'COALESCE(se.ta_id,j.ta_id)=$4'];
          if (num(filters.kelas)) { values.push(num(filters.kelas)); where.push(`a.kelas_id=$${values.length}`); }
          if (num(filters.mapel)) {
            values.push(num(filters.mapel));
            where.push(`COALESCE(se.mapel_id,j.mapel_id)=$${values.length}`);
          }
          rows.push(...(await postgres.query(
            `SELECT a.* FROM absensi_siswa a LEFT JOIN absensi_sesi se ON se.id=a.sesi_id
             LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id)
             WHERE ${where.join(' AND ')} LIMIT 20001`, values
          )).rows);
        }
      } else {
        const from = clean(filters.dari), to = clean(filters.sampai || filters.dari);
        if (!validDate(from) || !validDate(to)) throw fail(400, 'Tanggal "Dari" wajib diisi.');
        const start = from <= to ? from : to, end = from <= to ? to : from;
        if (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) > 400 * 86400000) {
          throw fail(400, 'Rentang tanggal maksimal 400 hari.');
        }
        const values = [start, end], where = ['a.tanggal BETWEEN $1 AND $2'];
        if (num(filters.kelas)) { values.push(num(filters.kelas)); where.push(`COALESCE(a.kelas_id,sd.kelas_id)=$${values.length}`); }
        if (num(filters.mapel)) { values.push(num(filters.mapel)); where.push(`COALESCE(se.mapel_id,j.mapel_id)=$${values.length}`); }
        rows = (await postgres.query(
          `SELECT a.* FROM absensi_siswa a LEFT JOIN absensi_sesi se ON se.id=a.sesi_id
           LEFT JOIN jadwal j ON j.id=COALESCE(se.jadwal_id,a.jadwal_id) LEFT JOIN siswa sd ON sd.id=a.siswa_id
           WHERE ${where.join(' AND ')} ORDER BY a.id LIMIT 20001`, values
        )).rows;
      }
      if (!rows.length) throw fail(normalized.length ? 404 : 404,
        normalized.length ? 'Baris yang dipilih sudah tidak ada.' : 'Tidak ada riwayat absensi yang cocok dengan filter tersebut.');
      if (rows.length > 20000) throw fail(400, 'Hasil melebihi 20.000 baris — persempit pilihan atau filter.');
      rows = [...new Map(rows.map(row => [num(row.id), row])).values()];
      const rowIds = rows.map(row => num(row.id));
      const pairs = rows.map(row => [num(row.sesi_id), num(row.siswa_id)]).filter(pair => pair[0] && pair[1]);
      return postgres.transaction(async () => {
        await postgres.query(
          `CREATE TABLE IF NOT EXISTS rekap_hapus_snapshot(
            id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,kind TEXT NOT NULL,
            user_id BIGINT,created_at TEXT NOT NULL,payload JSONB NOT NULL)`
        );
        const snapshot = await postgres.query(
          `INSERT INTO rekap_hapus_snapshot(kind,user_id,created_at,payload) VALUES('absensi-siswa',$1,$2,$3::jsonb) RETURNING id`,
          [num(user && user.id) || null, now(), JSON.stringify({ dibuat: now(), oleh: clean(user && user.nama), rows })]
        );
        const deleted = await postgres.query('DELETE FROM absensi_siswa WHERE id=ANY($1::bigint[])', [rowIds]);
        for (const [sessionId, studentId] of pairs) {
          await postgres.query('DELETE FROM absensi_pencatat WHERE sesi_id=$1 AND siswa_id=$2', [sessionId, studentId]);
        }
        await postgres.query(`DELETE FROM rekap_hapus_snapshot WHERE id IN
          (SELECT id FROM rekap_hapus_snapshot WHERE kind='absensi-siswa' ORDER BY id DESC OFFSET 3)`);
        return { deleted: deleted.rowCount, snapshot: num(snapshot.rows[0].id) };
      });
    });
  }
  async function deleteTeacherAttendance(tenantId, user, { ids = [], items = [], filters = null } = {}) {
    return inTenant(tenantId, async () => {
      const idList = [...new Set(ids.map(num).filter(id => id > 0))];
      const pairs = items.map(item => ({ jadwal_id: num(item.jadwal_id), tanggal: clean(item.tanggal),
        abaikan_rekap: item.abaikan_rekap === true || item.abaikan_rekap === 1 || item.abaikan_rekap === '1' }))
        .filter(item => item.jadwal_id && validDate(item.tanggal));
      let attendance = [], excused = [];
      let ignoredRows = [];
      if (idList.length) {
        attendance = (await postgres.query('SELECT * FROM absensi_guru WHERE id=ANY($1::bigint[])', [idList])).rows;
        excused = (await postgres.query('SELECT * FROM absensi_guru_izin WHERE id=ANY($1::bigint[])', [idList])).rows;
      }
      if (pairs.length) for (const item of pairs) {
        attendance.push(...(await postgres.query('SELECT * FROM absensi_guru WHERE jadwal_id=$1 AND tanggal=$2',
          [item.jadwal_id, item.tanggal])).rows);
        excused.push(...(await postgres.query('SELECT * FROM absensi_guru_izin WHERE jadwal_id=$1 AND tanggal=$2',
          [item.jadwal_id, item.tanggal])).rows);
        const ignored = await postgres.query('SELECT * FROM absensi_guru_abaikan WHERE jadwal_id=$1 AND tanggal=$2',
          [item.jadwal_id, item.tanggal]);
        if (ignored.rows[0]) ignoredRows.push(ignored.rows[0]);
      }
      if (filters) {
        const from = clean(filters.dari), to = clean(filters.sampai || filters.dari);
        if (!validDate(from)) throw fail(400, 'Tanggal wajib diisi.');
        const start = from <= to ? from : to, end = from <= to ? to : from;
        if (!validDate(end) || Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) > 400 * 86400000) {
          throw fail(400, 'Rentang tanggal maksimal 400 hari.');
        }
        const values = [start, end], clause = ['tanggal BETWEEN $1 AND $2'];
        if (num(filters.guru)) { values.push(num(filters.guru)); clause.push(`guru_id=$${values.length}`); }
        attendance = (await postgres.query(`SELECT * FROM absensi_guru WHERE ${clause.join(' AND ')} LIMIT 20001`, values)).rows;
        excused = (await postgres.query(`SELECT * FROM absensi_guru_izin WHERE ${clause.join(' AND ')} LIMIT 20001`, values)).rows;
      }
      const unique = rows => [...new Map(rows.map(row => [num(row.id), row])).values()];
      attendance = unique(attendance); excused = unique(excused);
      const suppressRows = pairs.filter(item => item.abaikan_rekap
        && !ignoredRows.some(row => num(row.jadwal_id) === item.jadwal_id && row.tanggal === item.tanggal));
      if (!attendance.length && !excused.length && !suppressRows.length) {
        throw fail(404, 'Baris absensi guru yang dipilih sudah tidak ada.');
      }
      if (attendance.length + excused.length > 20000) throw fail(400, 'Hasil melebihi 20.000 baris.');
      return postgres.transaction(async () => {
        await postgres.query(
          `CREATE TABLE IF NOT EXISTS rekap_hapus_snapshot(
            id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,kind TEXT NOT NULL,
            user_id BIGINT,created_at TEXT NOT NULL,payload JSONB NOT NULL)`
        );
        const snapshot = await postgres.query(
          `INSERT INTO rekap_hapus_snapshot(kind,user_id,created_at,payload)
           VALUES('absensi-guru',$1,$2,$3::jsonb) RETURNING id`,
          [num(user && user.id) || null, now(), JSON.stringify({ dibuat: now(), oleh: clean(user && user.nama),
            rows: attendance, izinRows: excused, riwayatDiabaikan: ignoredRows, rekapDikecualikan: suppressRows })]
        );
        const a = attendance.length ? await postgres.query('DELETE FROM absensi_guru WHERE id=ANY($1::bigint[])',
          [attendance.map(row => num(row.id))]) : { rowCount: 0 };
        const i = excused.length ? await postgres.query('DELETE FROM absensi_guru_izin WHERE id=ANY($1::bigint[])',
          [excused.map(row => num(row.id))]) : { rowCount: 0 };
        let suppressed = 0;
        for (const item of suppressRows) {
          const inserted = await postgres.query(
            `INSERT INTO absensi_guru_abaikan(jadwal_id,tanggal,dibuat_oleh,dibuat_nama,created_at)
             VALUES($1,$2,$3,$4,$5) ON CONFLICT(jadwal_id,tanggal) DO NOTHING`,
            [item.jadwal_id, item.tanggal, num(user && user.id) || null, clean(user && user.nama), now()]
          );
          suppressed += inserted.rowCount;
        }
        await postgres.query(`DELETE FROM rekap_hapus_snapshot WHERE id IN
          (SELECT id FROM rekap_hapus_snapshot WHERE kind='absensi-guru' ORDER BY id DESC OFFSET 3)`);
        return { deleted: a.rowCount + i.rowCount + suppressed, snapshot: num(snapshot.rows[0].id),
          attendanceDeleted: a.rowCount + i.rowCount, ignored: suppressed };
      });
    });
  }

  return Object.freeze({ rangeOf, classes, roster, teacherRecap, studentRecap, ranking, monthlyRecap,
    classList: tenantId => inTenant(tenantId, classes), deleteStudentAttendance, deleteTeacherAttendance,
    attendancePointConfig: tenantId => inTenant(tenantId, attendancePointConfig),
    waliWaConfig, waliWaSettings, saveWaliWaSettings, waliWaPreview, sendWaliWa, checkWaClass,
    settings, today, dateLabel, fail });
}

module.exports = { createPostgresRekapData };
