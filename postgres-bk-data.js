'use strict';

function createPostgresBkData(postgres, identity, dbm, options = {}) {
  if (!postgres || typeof postgres.withSchema !== 'function' || typeof postgres.query !== 'function') {
    throw new TypeError('PostgreSQL BK membutuhkan adaptor database.');
  }
  if (!identity || typeof identity.recordTenantAudit !== 'function') {
    throw new TypeError('PostgreSQL BK membutuhkan pencatat audit tenant.');
  }

  const clean = value => String(value === undefined || value === null ? '' : value).trim();
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const today = typeof options.today === 'function' ? options.today : () => String(now()).slice(0, 10);
  const schemaOf = tenantId => postgres.schemaForTenantId(tenantId);
  const inTenant = (tenantId, fn) => postgres.withSchema(schemaOf(tenantId), fn);
  const idsOf = value => [...new Set([].concat(value || []).map(Number).filter(id =>
    Number.isSafeInteger(id) && id > 0))];
  const round1 = value => Math.round((Number(value) || 0) * 10) / 10;
  const categoriesFor = kode => dbm.ASESMEN_KATEGORI && dbm.ASESMEN_KATEGORI[kode] || [];
  const career = {
    R: 'Teknik mesin/otomotif, kelistrikan, konstruksi, pertanian, logistik, pekerjaan lapangan',
    I: 'Penelitian, laboratorium, analis data, kedokteran, teknologi informasi, statistika',
    A: 'Desain grafis, seni & musik, perfilman, arsitektur, penulisan kreatif, periklanan kreatif',
    S: 'Pendidikan, bimbingan konseling, keperawatan, pekerjaan sosial, pelayanan publik',
    E: 'Kewirausahaan, manajemen, pemasaran, hukum, hubungan masyarakat, penjualan',
    C: 'Akuntansi, administrasi, perpajakan, kesekretariatan, audit, keuangan'
  };
  const styleAdvice = {
    visual: 'Gunakan infografis, peta konsep, video, dan catatan berwarna. Guru menyediakan diagram/rangkuman visual.',
    auditorial: 'Gunakan diskusi, rekaman audio, presentasi lisan, dan pengulangan verbal saat menjelaskan.',
    kinestetik: 'Gunakan praktik langsung, simulasi, proyek, dan aktivitas bergerak agar materi lebih melekat.'
  };
  const difficultyAdvice = {
    internal: 'Rekomendasi: Konseling Individual — penguatan kebiasaan belajar, konsentrasi, manajemen waktu, dan motivasi.',
    eksternal: 'Rekomendasi: Konsultasi/Kolaborasi dengan orang tua & wali kelas, konferensi kasus, atau alih tangan kasus (referral) bila hambatan lingkungan/fasilitas berlanjut.',
    campuran: 'Rekomendasi: Konseling Kelompok + Konferensi Kasus bersama guru mapel dan orang tua untuk menangani faktor internal dan eksternal sekaligus.'
  };
  const jsonList = value => {
    if (Array.isArray(value)) return value;
    try { const parsed = JSON.parse(String(value || '[]')); return Array.isArray(parsed) ? parsed : []; }
    catch (_error) { return []; }
  };
  const audit = (tenantId, user, action, detail, ip = '') =>
    identity.recordTenantAudit(tenantId, user, action, 'bimbingan_konseling', detail, ip);

  async function settings(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT key,value FROM settings');
      return Object.fromEntries(result.rows.map(row => [row.key, row.value]));
    });
  }

  async function activeYear(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        'SELECT * FROM tahun_ajaran WHERE aktif=1 ORDER BY id DESC LIMIT 1'
      );
      return result.rows[0] || null;
    });
  }

  /* Kanal aduan */
  async function ensureAduanToken(tenantId, user) {
    const crypto = require('crypto');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query(
        'SELECT aduan_token,aduan_token_at FROM users WHERE id=$1', [Number(user.id)]
      );
      if (found.rows[0] && clean(found.rows[0].aduan_token)) {
        return { token: found.rows[0].aduan_token, created_at: found.rows[0].aduan_token_at || '' };
      }
      const settingsRow = await postgres.query(
        "SELECT tenant_kode FROM settings ORDER BY CASE WHEN COALESCE(tenant_kode,'')='' THEN 1 ELSE 0 END,key LIMIT 1"
      );
      const code = clean(settingsRow.rows[0] && settingsRow.rows[0].tenant_kode)
        || clean(options.tenantKode && options.tenantKode(tenantId));
      if (!code) throw new Error('Kode sekolah untuk token aduan tidak tersedia.');
      const token = `${code}.aduan.${crypto.randomBytes(10).toString('hex')}`;
      await postgres.query(
        'UPDATE users SET aduan_token=$1,aduan_token_at=$2 WHERE id=$3',
        [token, now(), Number(user.id)]
      );
      return { token, created_at: now() };
    }));
  }

  async function aduanList(tenantId, user, filters = {}) {
    return inTenant(tenantId, async () => {
      const values = [Number(user.id)];
      const where = ['guru_id=$1'];
      if (clean(filters.status) && ['baru', 'diproses', 'selesai'].includes(clean(filters.status))) {
        values.push(clean(filters.status)); where.push(`status=$${values.length}`);
      }

      if (clean(filters.q)) {
        values.push(`%${clean(filters.q).toLowerCase()}%`);
        where.push(`(lower(COALESCE(nama_siswa,'')) LIKE $${values.length}
          OR lower(COALESCE(kelas_nama,'')) LIKE $${values.length}
          OR lower(COALESCE(kronologi,'')) LIKE $${values.length})`);
      }
      const result = await postgres.query(
        `SELECT * FROM aduan WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 400`, values
      );
      const counts = await postgres.query(
        'SELECT status,COUNT(*) c FROM aduan WHERE guru_id=$1 GROUP BY status',
        [Number(user.id)]
      );
      const profile = await postgres.query(
        'SELECT nama,jabatan,aduan_keswa,aduan_ppa FROM users WHERE id=$1',
        [Number(user.id)]
      );
      const ringkas = { semua: 0, baru: 0, diproses: 0, selesai: 0 };
      for (const row of counts.rows) {
        ringkas[row.status] = Number(row.c);
        ringkas.semua += Number(row.c);
      }
      return { rows: result.rows, counts: ringkas,
        layanan: {
          keswa: clean(profile.rows[0] && profile.rows[0].aduan_keswa),
          ppa: clean(profile.rows[0] && profile.rows[0].aduan_ppa)
        } };
    });
  }

  async function aduanRowsForOwner(tenantId, user, filters = {}, id = 0) {
    return inTenant(tenantId, async () => {
      const values = [Number(user.id)];
      const where = ['guru_id=$1'];
      const status = clean(filters.status);
      if (['baru', 'diproses', 'selesai'].includes(status)) {
        values.push(status);
        where.push(`status=$${values.length}`);
      }
      const from = clean(filters.from);
      const to = clean(filters.to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
        values.push(`${from} 00:00:00`);
        where.push(`created_at>=$${values.length}`);
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        values.push(`${to} 23:59:59`);
        where.push(`created_at<=$${values.length}`);
      }
      const query = clean(filters.q).toLowerCase();
      if (query) {
        values.push(`%${query}%`);
        where.push(`(lower(COALESCE(nama_siswa,'')) LIKE $${values.length}
          OR lower(COALESCE(kelas_nama,'')) LIKE $${values.length}
          OR lower(COALESCE(kronologi,'')) LIKE $${values.length})`);
      }
      if (Number(id) > 0) {
        values.push(Number(id));
        where.push(`id=$${values.length}`);
      }
      const result = await postgres.query(
        `SELECT * FROM aduan WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC,id DESC LIMIT 500`, values
      );
      return result.rows;
    });
  }

  async function aduanStatus(tenantId, user, data, ip = '') {
    const id = Number(data.id);
    if (!id) throw Object.assign(new Error('Aduan tidak dipilih.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query(
        'SELECT * FROM aduan WHERE id=$1 AND guru_id=$2', [id, Number(user.id)]
      );
      if (!found.rows[0]) throw Object.assign(new Error('Aduan tidak ditemukan atau bukan milik kanal Anda.'), { statusCode: 404 });
      const allowed = ['baru', 'diproses', 'selesai'];
      const status = allowed.includes(clean(data.status)) ? clean(data.status) : found.rows[0].status;
      const tanggapan = data.tanggapan === undefined
        ? clean(found.rows[0].tanggapan) : clean(data.tanggapan).slice(0, 2000);
      await postgres.query(
        `UPDATE aduan SET status=$1,tanggapan=$2,tanggapan_oleh=$3,tanggapan_at=$4,updated_at=$5 WHERE id=$6`,
        [status, tanggapan, clean(user.nama), now(), now(), id]
      );
      await audit(tenantId, user, 'UBAH', `Aduan #${id} → ${status}`, ip);
      return { ok: true, pesan: 'Status aduan diperbarui.' };
    }));
  }

  async function aduanDelete(tenantId, user, source, ip = '') {
    const ids = idsOf(source);
    if (!ids.length) throw Object.assign(new Error('Pilih minimal satu aduan yang akan dihapus.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const placeholders = ids.map((_id, i) => `$${i + 2}`).join(',');
      const result = await postgres.query(
        `SELECT * FROM aduan WHERE guru_id=$1 AND id IN (${placeholders})`,
        [Number(user.id), ...ids]
      );
      if (!result.rows.length) throw Object.assign(new Error('Aduan tidak ditemukan atau bukan milik kanal Anda.'), { statusCode: 404 });
      await postgres.query(
        `DELETE FROM aduan WHERE guru_id=$1 AND id IN (${placeholders})`,
        [Number(user.id), ...ids]
      );
      await audit(tenantId, user, 'HAPUS',
        `Hapus ${result.rows.length} aduan: ${result.rows.map(row => `#${row.id} ${row.nama_siswa || ''}`).join(', ')}`, ip);
      return { ok: true, jumlah: result.rows.length };
    }));
  }

  async function aduanPublicResolve(tenantId, token) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        'SELECT * FROM users WHERE aduan_token=$1 AND aktif=1 LIMIT 1', [clean(token)]
      );
      return result.rows[0] || null;
    });
  }

  async function publicStudentSearch(tenantId, query, limit = 12) {
    const q = clean(query);
    if (q.length < 3) return [];
    return inTenant(tenantId, async () => {
      const like = `%${q.toLowerCase()}%`;
      const result = await postgres.query(
        `SELECT s.id,s.nama,s.kelas_id,k.nama AS kelas_nama
         FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
         WHERE COALESCE(s.status,'aktif')='aktif'
           AND (lower(s.nama) LIKE $1 OR s.nisn LIKE $1 OR COALESCE(s.nis,'') LIKE $1)
         ORDER BY s.nama LIMIT $2`,
        [like, Math.max(1, Math.min(30, Number(limit) || 12))]
      );
      return result.rows;
    });
  }

  async function publicClasses(tenantId) {
    return inTenant(tenantId, async () => {
      const year = await activeYear(tenantId);
      if (year) {
        const result = await postgres.query(
          'SELECT id,nama FROM kelas WHERE tahun_ajaran_id=$1 ORDER BY urut,nama',
          [Number(year.id)]
        );
        if (result.rows.length) return result.rows;
      }
      const result = await postgres.query('SELECT id,nama FROM kelas ORDER BY urut,nama');
      return result.rows;
    });
  }

  async function verifyStudentIdentity(tenantId, body) {
    const studentId = Number(body && body.siswa_id);
    const dob = clean(body && body.tanggal_lahir);
    if (!dob) throw Object.assign(new Error('Tanggal lahir wajib diisi dengan benar.'), { statusCode: 400 });
    if (!studentId) {
      const nisn = clean(body.nisn);
      const nis = clean(body.nis);
      const name = clean(body.nama);
      const classId = Number(body.kelas_id);
      if (nisn || nis) {
        const found = await inTenant(tenantId, () => postgres.query(
          `SELECT s.*,k.nama AS kelas_nama FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
           WHERE ${nisn ? 's.nisn=$1' : 's.nis=$1'} LIMIT 1`,
          [nisn || nis]
        ));
        const row = found.rows[0];
        if (!row || (name && row.nama !== name)) {
          throw Object.assign(new Error('Identitas siswa tidak sesuai.'), { statusCode: 403 });
        }
        return verifyDob(row, dob);
      }
      if (!name || !classId) throw Object.assign(new Error('Pilih siswa dan isi tanggal lahir.'), { statusCode: 400 });
      const found = await inTenant(tenantId, () => postgres.query(
        `SELECT s.*,k.nama AS kelas_nama FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
         WHERE lower(trim(s.nama))=lower(trim($1)) AND s.kelas_id=$2 LIMIT 1`,
        [name, classId]
      ));
      if (!found.rows[0]) throw Object.assign(new Error('Data siswa tidak ditemukan pada kelas tersebut.'), { statusCode: 404 });
      return verifyDob(found.rows[0], dob);
    }
    const found = await inTenant(tenantId, () => postgres.query(
      `SELECT s.*,k.nama AS kelas_nama FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id WHERE s.id=$1 LIMIT 1`,
      [studentId]
    ));
    if (!found.rows[0]) throw Object.assign(new Error('Data siswa tidak ditemukan. Pilih nama dari daftar.'), { statusCode: 404 });
    return verifyDob(found.rows[0], dob);
  }

  function verifyDob(student, dob) {
    if (!clean(student.tanggal_lahir)) {
      throw Object.assign(new Error('Tanggal lahir siswa belum tersedia.'), { statusCode: 400 });
    }
    if (clean(student.tanggal_lahir).slice(0, 10) !== clean(dob).slice(0, 10)) {
      throw Object.assign(new Error('Tanggal lahir tidak cocok dengan data siswa.'), { statusCode: 403 });
    }
    return student;
  }

  async function aduanSubmit(tenantId, token, body) {
    const guru = await aduanPublicResolve(tenantId, token);
    if (!guru) throw Object.assign(new Error('Tautan aduan tidak ditemukan atau sudah tidak berlaku.'), { statusCode: 404 });
    const student = await verifyStudentIdentity(tenantId, body);
    const kronologi = clean(body.kronologi);
    if (kronologi.length < 20) throw Object.assign(new Error('Ceritakan kejadian secara jelas (minimal 20 karakter).'), { statusCode: 400 });
    const allowedKinds = Array.isArray(dbm.ADUAN_JENIS) ? dbm.ADUAN_JENIS : [];
    const kind = allowedKinds.includes(clean(body.jenis)) ? clean(body.jenis) : 'Lainnya';
    const ta = await activeYear(tenantId);
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const result = await postgres.query(
        `INSERT INTO aduan(guru_id,token,siswa_id,nama_siswa,kelas_id,kelas_nama,tanggal_lahir,
          jenis,lokasi,kronologi,pelaku,kontak,status,ta_id,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'baru',$13,$14,$15) RETURNING *`,
        [Number(guru.id), clean(token), Number(student.id), clean(student.nama),
          Number(student.kelas_id) || null, clean(student.kelas_nama), clean(body.tanggal_lahir),
          kind, clean(body.lokasi).slice(0, 160), kronologi,
          clean(body.pelaku).slice(0, 160), clean(body.kontak).slice(0, 60),
          ta ? Number(ta.id) : null, now(), now()]
      );
      await audit(tenantId, null, 'TAMBAH', 'Aduan publik baru masuk melalui Kanal Aduan');
      return { ok: true, row: result.rows[0], pesan: 'Aduan berhasil dikirim.' };
    }));
  }

  /* Layanan BK */
  async function bkJenisList(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT * FROM bk_jenis ORDER BY urut,id');
      return result.rows;
    });
  }

  async function saveBkJenis(tenantId, user, data, ip = '') {
    const nama = clean(data.nama);
    if (nama.length < 3) throw Object.assign(new Error('Nama jenis layanan minimal 3 karakter.'), { statusCode: 400 });
    const kategori = ['dasar', 'individual', 'responsif'].includes(clean(data.kategori)) ? clean(data.kategori) : 'responsif';
    const sasaran = ['kelas', 'siswa', 'keduanya'].includes(clean(data.sasaran)) ? clean(data.sasaran) : 'siswa';
    const aktif = data.aktif === 0 || data.aktif === '0' ? 0 : 1;
    return inTenant(tenantId, () => postgres.transaction(async () => {
      let row;
      if (Number(data.id)) {
        const result = await postgres.query(
          'UPDATE bk_jenis SET nama=$1,kategori=$2,sasaran=$3,aktif=$4 WHERE id=$5 RETURNING *',
          [nama, kategori, sasaran, aktif, Number(data.id)]
        );
        row = result.rows[0];
      } else {
        const max = await postgres.query('SELECT COALESCE(MAX(urut),0) AS urut FROM bk_jenis');
        const result = await postgres.query(
          'INSERT INTO bk_jenis(nama,kategori,sasaran,aktif,urut,created_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
          [nama, kategori, sasaran, aktif, Number(max.rows[0].urut) + 1, now()]
        );
        row = result.rows[0];
      }
      await audit(tenantId, user, Number(data.id) ? 'UBAH' : 'TAMBAH', `Jenis layanan BK ${nama}`, ip);
      return { ok: true, row, pesan: 'Jenis layanan tersimpan.' };
    }));
  }

  async function deleteBkJenis(tenantId, user, id, ip = '') {
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const row = await postgres.query('SELECT * FROM bk_jenis WHERE id=$1', [Number(id)]);
      if (!row.rows[0]) throw Object.assign(new Error('Jenis layanan tidak ditemukan.'), { statusCode: 404 });
      const dipakai = await postgres.query('SELECT COUNT(*) c FROM bk_layanan WHERE jenis_id=$1', [Number(id)]);
      if (Number(dipakai.rows[0].c)) {
        throw Object.assign(new Error(`Jenis layanan "${row.rows[0].nama}" sudah dipakai. Nonaktifkan saja.`), { statusCode: 400 });
      }
      await postgres.query('DELETE FROM bk_jenis WHERE id=$1', [Number(id)]);
      await audit(tenantId, user, 'HAPUS', `Hapus jenis layanan BK ${row.rows[0].nama}`, ip);
      return { ok: true };
    }));
  }

  async function bkLayananList(tenantId, filters = {}) {
    return inTenant(tenantId, async () => {
      const values = [];
      const where = [];
      if (['dasar', 'individual', 'responsif'].includes(clean(filters.kategori))) {
        values.push(clean(filters.kategori));
        where.push(`kategori=$${values.length}`);
      }
      if (clean(filters.q)) {
        values.push(`%${clean(filters.q).toLowerCase()}%`);
        where.push(`(lower(COALESCE(topik,'')) LIKE $${values.length} OR lower(COALESCE(jenis_nama,'')) LIKE $${values.length})`);
      }
      const from = clean(filters.dari || filters.from);
      const to = clean(filters.sampai || filters.to);
      if (from) { values.push(from); where.push(`tanggal>=$${values.length}`); }
      if (to) { values.push(to); where.push(`tanggal<=$${values.length}`); }
      const result = await postgres.query(
        `SELECT * FROM bk_layanan ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY tanggal DESC,id DESC LIMIT 500`, values
      );
      const countsResult = await postgres.query(
        'SELECT kategori,COUNT(*) AS c FROM bk_layanan GROUP BY kategori'
      );
      const counts = { semua: 0, dasar: 0, individual: 0, responsif: 0 };
      for (const row of countsResult.rows) {
        const count = Number(row.c) || 0;
        if (counts[row.kategori] !== undefined) counts[row.kategori] = count;
        counts.semua += count;
      }
      const categoryLabels = Object.fromEntries((dbm.BK_KATEGORI || []).map(item => [item.key, item.label]));
      for (const row of result.rows) {
        row.kelas_ids = jsonList(row.kelas_ids);
        row.siswa_ids = jsonList(row.siswa_ids);
        const classes = row.kelas_ids.length
          ? await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY nama', [row.kelas_ids])
          : { rows: [] };
        const students = row.siswa_ids.length
          ? await postgres.query('SELECT id,nama,kelas_id FROM siswa WHERE id=ANY($1::bigint[]) ORDER BY nama', [row.siswa_ids])
          : { rows: [] };
        row.kelas_nama = classes.rows.map(item => item.nama).join(', ');
        row.siswa_detail = students.rows;
        row.kategori_label = categoryLabels[row.kategori] || row.kategori || '';
      }
      return { rows: result.rows, counts };
    });
  }

  async function bkLayananDetail(tenantId, id) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT * FROM bk_layanan WHERE id=$1', [Number(id)]);
      const row = result.rows[0];
      if (!row) return null;
      row.kelas_ids = jsonList(row.kelas_ids);
      row.siswa_ids = jsonList(row.siswa_ids);
      const classes = row.kelas_ids.length
        ? await postgres.query('SELECT id,nama FROM kelas WHERE id=ANY($1::bigint[]) ORDER BY nama', [row.kelas_ids])
        : { rows: [] };
      const students = row.siswa_ids.length
        ? await postgres.query('SELECT id,nama,kelas_id FROM siswa WHERE id=ANY($1::bigint[]) ORDER BY nama', [row.siswa_ids])
        : { rows: [] };
      row.kelas_nama = classes.rows.map(item => item.nama).join(', ');
      row.siswa_detail = students.rows;
      row.kategori_label = (dbm.BK_KATEGORI || []).find(item => item.key === row.kategori)?.label || row.kategori || '';
      return row;
    });
  }

  async function saveBkLayanan(tenantId, user, data, ip = '') {
    const jenisId = Number(data.jenis_id);
    if (!jenisId) throw Object.assign(new Error('Jenis layanan BK wajib dipilih.'), { statusCode: 400 });
    const kelasIds = idsOf(data.kelas_ids);
    const siswaIds = idsOf(data.siswa_ids);
    const topik = clean(data.topik);
    if (topik.length < 3) throw Object.assign(new Error('Topik/tema bimbingan wajib diisi minimal 3 karakter.'), { statusCode: 400 });
    if (!kelasIds.length && !siswaIds.length) throw Object.assign(new Error('Pilih minimal satu kelas atau satu siswa.'), { statusCode: 400 });
    let foto = clean(data.foto_url);
    if (data.hapus_foto === 1 || data.hapus_foto === '1') foto = '';
    const encodedPhoto = clean(data.foto);
    if (encodedPhoto.length > 120) {
      if (typeof options.uploadBuffer !== 'function') {
        throw Object.assign(new Error('Penyimpanan foto layanan BK belum tersedia pada jalur PostgreSQL.'), { statusCode: 503 });
      }
      const buffer = Buffer.from(encodedPhoto.replace(/^data:[^,]*,/, ''), 'base64');
      if (buffer.length) {
        const uploaded = await options.uploadBuffer({
          buf: buffer, filename: clean(data.foto_nama || 'bukti-layanan-bk.webp'),
          mime: 'image/webp', jenis: 'bukti', refTabel: 'bk_layanan',
          refId: Number(data.id) || 0, user, tenantId
        });
        if (!uploaded || !uploaded.ok) {
          throw Object.assign(new Error(uploaded && uploaded.error || 'Gagal mengunggah foto bukti.'), { statusCode: 400 });
        }
        foto = uploaded.url;
      }
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const jenis = await postgres.query('SELECT * FROM bk_jenis WHERE id=$1', [jenisId]);
      if (!jenis.rows[0]) throw Object.assign(new Error('Jenis layanan BK tidak ditemukan.'), { statusCode: 404 });
      const ta = await activeYear(tenantId);
      const values = [
        jenisId, jenis.rows[0].nama, jenis.rows[0].kategori,
        /^\d{4}-\d{2}-\d{2}$/.test(clean(data.tanggal)) ? clean(data.tanggal) : today(),
        clean(data.jam), JSON.stringify(kelasIds), JSON.stringify(siswaIds),
        topik.slice(0, 200), clean(data.tujuan).slice(0, 1000), clean(data.uraian).slice(0, 4000),
        clean(data.hasil).slice(0, 3000), clean(data.tindak_lanjut).slice(0, 1000),
        clean(data.tempat).slice(0, 120), foto,
        ta ? Number(ta.id) : null, now()
      ];
      let row;
      if (Number(data.id)) {
        const result = await postgres.query(
          `UPDATE bk_layanan SET jenis_id=$1,jenis_nama=$2,kategori=$3,tanggal=$4,jam=$5,
           kelas_ids=$6,siswa_ids=$7,topik=$8,tujuan=$9,uraian=$10,hasil=$11,tindak_lanjut=$12,
           tempat=$13,foto_url=$14,ta_id=$15,updated_at=$16 WHERE id=$17 RETURNING *`,
          [...values.slice(0, 14), values[14], values[15], Number(data.id)]
        );
        row = result.rows[0];
      } else {
        const result = await postgres.query(
          `INSERT INTO bk_layanan(jenis_id,jenis_nama,kategori,tanggal,jam,kelas_ids,siswa_ids,
           topik,tujuan,uraian,hasil,tindak_lanjut,tempat,foto_url,oleh,oleh_nama,oleh_role,ta_id,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
          [...values.slice(0, 14), Number(user.id), clean(user.nama), clean(user.role),
            values[14], values[15], values[15]]
        );
        row = result.rows[0];
      }
      await audit(tenantId, user, Number(data.id) ? 'UBAH' : 'TAMBAH',
        `${jenis.rows[0].nama}: ${topik}`, ip);
      return { ok: true, row, pesan: 'Layanan BK tersimpan.' };
    }));
  }

  async function deleteBkLayanan(tenantId, user, ids, ip = '') {
    const list = idsOf(ids);
    if (!list.length) throw Object.assign(new Error('Pilih minimal satu catatan layanan.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const placeholders = list.map((_id, i) => `$${i + 1}`).join(',');
      const found = await postgres.query(
        `SELECT * FROM bk_layanan WHERE id IN (${placeholders})`, list
      );
      if (!found.rows.length) throw Object.assign(new Error('Catatan layanan tidak ditemukan.'), { statusCode: 404 });
      for (const row of found.rows) {
        await postgres.query(
          `INSERT INTO trash(tabel,ref_id,label,data,extra,oleh,oleh_nama,deleted_at,expired_at)
           VALUES('bk_layanan',$1,$2,$3,'',$4,$5,$6,$7)`,
          [row.id, `Layanan BK — ${row.topik || row.jenis_nama || ''}`, JSON.stringify(row),
            Number(user.id), clean(user.nama), now(),
            new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)]
        );
      }
      await postgres.query(`DELETE FROM bk_layanan WHERE id IN (${placeholders})`, list);
      await audit(tenantId, user, 'HAPUS',
        `Hapus ${found.rows.length} riwayat layanan BK`, ip);
      return { ok: true, jumlah: found.rows.length,
        pesan: `${found.rows.length} riwayat layanan dipindahkan ke Kotak Sampah.` };
    }));
  }

  async function deleteBkLayananSingle(tenantId, user, id, ip = '') {
    return deleteBkLayanan(tenantId, user, [id], ip);
  }

  /* Instrumen & bank soal asesmen */
  async function asesmenList(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        `SELECT i.*,
          (SELECT COUNT(*) FROM asesmen_soal s WHERE s.kode=i.kode) AS jumlah_soal,
          (SELECT COUNT(*) FROM asesmen_hasil h WHERE h.kode=i.kode) AS jumlah_hasil
         FROM asesmen_instrumen i ORDER BY i.kode`
      );
      return result.rows;
    });
  }

  async function bkMaster(tenantId) {
    return inTenant(tenantId, async () => {
      const [classes, students] = await Promise.all([
        postgres.query('SELECT id,nama,tingkat,tahun_ajaran_id AS ta_id FROM kelas ORDER BY urut,nama'),
        postgres.query(`SELECT s.id,s.nama,s.nisn,s.kelas_id,k.nama AS kelas_nama
          FROM siswa s LEFT JOIN kelas k ON k.id=s.kelas_id
          WHERE COALESCE(s.status,'aktif')='aktif' ORDER BY s.nama`)
      ]);
      return { kelas: classes.rows, siswa: students.rows };
    });
  }

  async function asesmenClasses(tenantId) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query('SELECT id,nama FROM kelas ORDER BY urut,nama');
      return result.rows;
    });
  }

  async function ensureAsesmenToken(tenantId, kode, rotate = false) {
    const crypto = require('crypto');
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query(
        'SELECT * FROM asesmen_instrumen WHERE kode=$1', [clean(kode)]
      );
      if (!found.rows[0]) throw Object.assign(new Error('Instrumen asesmen tidak ditemukan.'), { statusCode: 404 });
      let row = found.rows[0];
      if (!clean(row.token) || rotate) {
        const codeResult = await postgres.query(
          "SELECT tenant_kode FROM settings ORDER BY CASE WHEN COALESCE(tenant_kode,'')='' THEN 1 ELSE 0 END,key LIMIT 1"
        );
        const code = clean(codeResult.rows[0] && codeResult.rows[0].tenant_kode)
          || clean(options.tenantKode && options.tenantKode(tenantId));
        if (!code) throw new Error('Kode sekolah untuk token asesmen tidak tersedia.');
        const token = `${code}.as.${crypto.randomBytes(9).toString('hex')}`;
        const result = await postgres.query(
          'UPDATE asesmen_instrumen SET token=$1,token_aktif=1,updated_at=$2 WHERE kode=$3 RETURNING *',
          [token, now(), row.kode]
        );
        row = result.rows[0];
      }
      return row;
    }));
  }

  async function setAsesmenLink(tenantId, user, data, ip = '') {
    const kode = clean(data.kode);
    const row = await ensureAsesmenToken(tenantId, kode, data.rotate === 1 || data.rotate === '1');
    if (data.aktif !== undefined) {
      const aktif = data.aktif === 1 || data.aktif === '1' || data.aktif === true ? 1 : 0;
      await inTenant(tenantId, () => postgres.query(
        'UPDATE asesmen_instrumen SET token_aktif=$1,updated_at=$2 WHERE kode=$3',
        [aktif, now(), kode]
      ));
      row.token_aktif = aktif;
      await audit(tenantId, user, 'UBAH',
        `${aktif ? 'Mengaktifkan' : 'Menonaktifkan'} tautan publik asesmen ${row.nama}`, ip);
    } else if (data.rotate === 1 || data.rotate === '1') {
      await audit(tenantId, user, 'UBAH', `Mereset tautan publik asesmen ${row.nama}`, ip);
    }
    return { ok: true, row };
  }

  async function asesmenSoal(tenantId, kode) {
    return inTenant(tenantId, async () => {
      const instrument = await postgres.query(
        'SELECT * FROM asesmen_instrumen WHERE kode=$1', [clean(kode)]
      );
      if (!instrument.rows[0]) throw Object.assign(new Error('Instrumen asesmen tidak ditemukan.'), { statusCode: 404 });
      const result = await postgres.query(
        'SELECT * FROM asesmen_soal WHERE kode=$1 ORDER BY nomor,id', [clean(kode)]
      );
      return { instrumen: instrument.rows[0], rows: result.rows };
    });
  }

  async function saveAsesmenSoal(tenantId, user, data, ip = '') {
    const kode = clean(data.kode);
    const teks = clean(data.teks);
    if (teks.length < 5) throw Object.assign(new Error('Butir pernyataan minimal 5 karakter.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const instrument = await postgres.query(
        'SELECT * FROM asesmen_instrumen WHERE kode=$1', [kode]
      );
      if (!instrument.rows[0]) throw Object.assign(new Error('Instrumen asesmen tidak ditemukan.'), { statusCode: 404 });
      const categories = categoriesFor(kode).map(item => clean(item.key));
      if (categories.length && !categories.includes(clean(data.kategori))) {
        throw Object.assign(new Error(`Kategori "${clean(data.kategori) || '-'}" tidak dikenal untuk instrumen ini.`), { statusCode: 400 });
      }
      let row;
      if (Number(data.id)) {
        const result = await postgres.query(
          `UPDATE asesmen_soal SET teks=$1,kategori=$2,indikator=$3,aktif=$4 WHERE id=$5 AND kode=$6 RETURNING *`,
          [teks, clean(data.kategori), clean(data.indikator).slice(0, 120),
            data.aktif === 0 || data.aktif === '0' ? 0 : 1, Number(data.id), kode]
        );
        row = result.rows[0];
      } else {
        const max = await postgres.query(
          'SELECT COALESCE(MAX(nomor),0) AS nomor FROM asesmen_soal WHERE kode=$1', [kode]
        );
        const result = await postgres.query(
          `INSERT INTO asesmen_soal(kode,nomor,teks,kategori,indikator,aktif,versi,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [kode, Number(max.rows[0].nomor) + 1, teks, clean(data.kategori),
            clean(data.indikator).slice(0, 120), data.aktif === 0 || data.aktif === '0' ? 0 : 1,
            Number(instrument.rows[0].versi) || 1, now()]
        );
        row = result.rows[0];
      }
      await audit(tenantId, user, Number(data.id) ? 'UBAH' : 'TAMBAH',
        `Butir asesmen ${kode}: ${teks.slice(0, 60)}`, ip);
      return { ok: true, row, pesan: 'Butir pernyataan tersimpan.' };
    }));
  }

  async function replaceAsesmenQuestionBank(tenantId, user, data, ip = '') {
    const kode = clean(data.kode);
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const cleanRows = [];
    const cats = categoriesFor(kode).map(item => clean(item.key));
    for (const row of rows) {
      const teks = clean(row.teks);
      if (!teks) continue;
      if (teks.length < 5) throw Object.assign(new Error(`Butir "${teks.slice(0, 40)}" terlalu pendek (minimal 5 karakter).`), { statusCode: 400 });
      const kategori = clean(row.kategori);
      if (cats.length && !cats.includes(kategori)) {
        throw Object.assign(new Error(`Kategori "${kategori || '-'}" tidak dikenal untuk instrumen ini.`), { statusCode: 400 });
      }
      cleanRows.push({
        id: Number(row.id) || 0, teks, kategori,
        indikator: clean(row.indikator).slice(0, 120),
        aktif: row.aktif === 0 || row.aktif === '0' ? 0 : 1
      });
    }
    if (!cleanRows.length) throw Object.assign(new Error('Tidak ada butir pernyataan yang tersimpan.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query('SELECT * FROM asesmen_instrumen WHERE kode=$1 FOR UPDATE', [kode]);
      const instrument = found.rows[0];
      if (!instrument) throw Object.assign(new Error('Instrumen asesmen tidak ditemukan.'), { statusCode: 404 });
      const version = (Number(instrument.versi) || 1) + 1;
      await postgres.query(
        `UPDATE asesmen_instrumen SET versi=$1,nama=$2,deskripsi=$3,petunjuk=$4,tipe=$5,aktif=$6,updated_at=$7 WHERE kode=$8`,
        [version, clean(data.nama) || instrument.nama, clean(data.deskripsi) || instrument.deskripsi || '',
          clean(data.petunjuk) || instrument.petunjuk || '',
          ['likert4', 'centang'].includes(clean(data.tipe)) ? clean(data.tipe) : instrument.tipe,
          data.aktif === 0 || data.aktif === '0' ? 0 : 1, now(), kode]
      );
      let number = 0;
      for (const row of cleanRows) {
        number++;
        if (row.id) {
          await postgres.query(
            `UPDATE asesmen_soal SET nomor=$1,teks=$2,kategori=$3,indikator=$4,aktif=$5,versi=$6 WHERE id=$7 AND kode=$8`,
            [number, row.teks, row.kategori, row.indikator, row.aktif, version, row.id, kode]
          );
        } else {
          await postgres.query(
            `INSERT INTO asesmen_soal(kode,nomor,teks,kategori,indikator,aktif,versi,created_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [kode, number, row.teks, row.kategori, row.indikator, row.aktif, version, now()]
          );
        }
      }
      await audit(tenantId, user, 'UBAH',
        `Bank soal ${kode} diperbarui (versi ${version}, ${cleanRows.length} butir)`, ip);
      return {
        ok: true, versi: version, jumlah: cleanRows.length,
        pesan: `Bank soal diperbarui (versi ${version}). Hasil asesmen yang sudah masuk tetap tersimpan dengan versi lamanya.`
      };
    }));
  }

  async function importAsesmenQuestions(tenantId, user, kode, rows, mode, ip = '') {
    const cleanRows = (Array.isArray(rows) ? rows : []).filter(row => !row.error)
      .map(row => ({ teks: clean(row.teks), kategori: clean(row.kategori),
        indikator: clean(row.indikator).slice(0, 120) }));
    if (!cleanRows.length) throw Object.assign(new Error('Tidak ada butir valid untuk diimpor.'), { statusCode: 400 });
    const categories = categoriesFor(kode).map(item => clean(item.key));
    for (const row of cleanRows) {
      if (row.teks.length < 5) throw Object.assign(new Error('Pernyataan terlalu pendek (minimal 5 karakter).'), { statusCode: 400 });
      if (categories.length && !categories.includes(row.kategori)) {
        throw Object.assign(new Error(`Kategori "${row.kategori || '-'}" tidak dikenal untuk instrumen ini.`), { statusCode: 400 });
      }
    }
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const found = await postgres.query('SELECT * FROM asesmen_instrumen WHERE kode=$1 FOR UPDATE', [clean(kode)]);
      if (!found.rows[0]) throw Object.assign(new Error('Instrumen asesmen tidak ditemukan.'), { statusCode: 404 });
      const version = (Number(found.rows[0].versi) || 1) + 1;
      if (mode === 'ganti') {
        await postgres.query('DELETE FROM asesmen_soal WHERE kode=$1', [clean(kode)]);
      }
      const max = mode === 'ganti' ? 0 : Number((await postgres.query(
        'SELECT COALESCE(MAX(nomor),0) AS nomor FROM asesmen_soal WHERE kode=$1', [clean(kode)]
      )).rows[0].nomor) || 0;
      for (let i = 0; i < cleanRows.length; i++) {
        const row = cleanRows[i];
        await postgres.query(
          `INSERT INTO asesmen_soal(kode,nomor,teks,kategori,indikator,aktif,versi,created_at)
           VALUES($1,$2,$3,$4,$5,1,$6,$7)`,
          [clean(kode), max + i + 1, row.teks, row.kategori, row.indikator, version, now()]
        );
      }
      await postgres.query(
        'UPDATE asesmen_instrumen SET versi=$1,updated_at=$2 WHERE kode=$3',
        [version, now(), clean(kode)]
      );
      await audit(tenantId, user, 'IMPORT',
        `Import bank soal ${clean(kode)}: ${cleanRows.length} butir${mode === 'ganti' ? ' (mengganti)' : ''}`, ip);
      return {
        ok: true, masuk: cleanRows.length, versi: version,
        pesan: `${cleanRows.length} butir pernyataan diimpor. Versi bank soal diperbarui.`
      };
    }));
  }

  async function deleteAsesmenSoal(tenantId, user, ids, ip = '') {
    const list = idsOf(ids);
    if (!list.length) throw Object.assign(new Error('Pilih minimal satu butir pernyataan.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const placeholders = list.map((_id, i) => `$${i + 1}`).join(',');
      const found = await postgres.query(
        `SELECT * FROM asesmen_soal WHERE id IN (${placeholders})`, list
      );
      if (!found.rows.length) throw Object.assign(new Error('Butir pernyataan tidak ditemukan.'), { statusCode: 404 });
      await postgres.query(`DELETE FROM asesmen_soal WHERE id IN (${placeholders})`, list);
      const codes = [...new Set(found.rows.map(row => row.kode))];
      for (const kode of codes) {
        const remaining = await postgres.query(
          'SELECT id FROM asesmen_soal WHERE kode=$1 ORDER BY nomor,id', [kode]
        );
        for (let i = 0; i < remaining.rows.length; i++) {
          await postgres.query('UPDATE asesmen_soal SET nomor=$1 WHERE id=$2',
            [i + 1, Number(remaining.rows[i].id)]);
        }
      }
      await audit(tenantId, user, 'HAPUS',
        `Hapus ${found.rows.length} butir soal ${codes.join(', ')}`, ip);
      return { ok: true, jumlah: found.rows.length,
        pesan: `${found.rows.length} butir pernyataan dihapus. Hasil asesmen tetap tersimpan.` };
    }));
  }

  async function publicAsesmenResolve(tenantId, token) {
    return inTenant(tenantId, async () => {
      const result = await postgres.query(
        'SELECT * FROM asesmen_instrumen WHERE token=$1 AND token_aktif=1 AND aktif=1 LIMIT 1',
        [clean(token)]
      );
      return result.rows[0] || null;
    });
  }

  function answerValue(type, value) {
    if (type === 'likert4') {
      const number = Math.round(Number(value));
      return number >= 1 && number <= 4 ? number : 0;
    }
    return value === 1 || value === '1' || value === true || value === 'on' ? 1 : 0;
  }

  function scoreAsesmen(instrument, soal, jawaban) {
    const dim = {};
    const items = [];
    let total = 0;
    for (const item of soal) {
      const value = answerValue(instrument.tipe, jawaban[item.id]);
      const category = clean(item.kategori) || 'umum';
      const dimension = dim[category] || (dim[category] = { sum: 0, count: 0 });
      dimension.sum += value;
      dimension.count++;
      total += value;
      items.push({
        id: Number(item.id), nomor: Number(item.nomor), teks: item.teks,
        kategori: item.kategori, indikator: item.indikator || '', v: value
      });
    }
    return {
      skor: { dim, total, tipe: instrument.tipe, versi: Number(instrument.versi) || 1 },
      items, total
    };
  }

  function summaryResult(kode, score) {
    const dim = score && score.dim || {};
    const categories = categoriesFor(kode);
    if (kode === 'akpd') {
      const rows = categories.map(category => {
        const value = dim[category.key] || { sum: 0, count: 0 };
        return { key: category.key, label: category.label,
          ir: value.count ? round1(value.sum / (value.count * 4) * 100) : 0 };
      }).sort((a, b) => b.ir - a.ir);
      return { utama: rows[0] ? rows[0].label : '-', nilai: rows[0] ? rows[0].ir : 0, rincian: rows };
    }
    if (kode === 'riasec' || kode === 'gaya') {
      const rows = categories.map(category => {
        const value = dim[category.key] || { sum: 0, count: 0 };
        return { key: category.key, label: category.label,
          pct: value.count ? round1(value.sum / value.count * 100) : 0 };
      }).sort((a, b) => b.pct - a.pct);
      if (kode === 'riasec') {
        return {
          utama: rows.slice(0, 3).map(row => row.key).join(''),
          label: rows.slice(0, 3).map(row => row.label).join(' · '),
          nilai: rows[0] ? rows[0].pct : 0,
          rekomendasi: rows.slice(0, 2).map(row => career[row.key] || '').filter(Boolean).join(' '),
          rincian: rows
        };
      }
      return {
        utama: rows[0] ? rows[0].label : '-', nilai: rows[0] ? rows[0].pct : 0,
        rekomendasi: rows[0] ? styleAdvice[rows[0].key] || '' : '', rincian: rows
      };
    }
    const internal = dim.internal || { sum: 0, count: 0 };
    const external = dim.eksternal || { sum: 0, count: 0 };
    const ip = internal.count ? round1(internal.sum / internal.count * 100) : 0;
    const ep = external.count ? round1(external.sum / external.count * 100) : 0;
    const type = ip > ep ? 'internal' : ep > ip ? 'eksternal' : 'campuran';
    return {
      utama: type === 'internal' ? 'Faktor Internal' : type === 'eksternal' ? 'Faktor Eksternal' : 'Internal & Eksternal',
      nilai: Math.max(ip, ep), internal: ip, eksternal: ep, rekomendasi: difficultyAdvice[type],
      rincian: [{ key: 'internal', label: 'Internal', pct: ip }, { key: 'eksternal', label: 'Eksternal', pct: ep }]
    };
  }

  async function publicAsesmenCek(tenantId, token, body) {
    const instrument = await publicAsesmenResolve(tenantId, token);
    if (!instrument) throw Object.assign(new Error('Tautan asesmen tidak ditemukan atau sudah tidak berlaku.'), { statusCode: 404 });
    const student = await verifyStudentIdentity(tenantId, body);
    return inTenant(tenantId, async () => {
      const found = await postgres.query(
        'SELECT * FROM asesmen_hasil WHERE kode=$1 AND siswa_id=$2 LIMIT 1',
        [instrument.kode, Number(student.id)]
      );
      if (found.rows[0]) {
        let skor = {};
        try { skor = JSON.parse(found.rows[0].skor || '{}'); } catch (_error) { skor = {}; }
        const result = found.rows[0];
        return {
          ok: true, sudah: true,
          siswa: { nama: student.nama, kelas: student.kelas_nama || '', nisn: student.nisn || '' },
          hasil: { tanggal: result.tanggal, ringkas: summaryResult(instrument.kode, skor) },
          pesan: `Anda sudah mengisi ${instrument.nama} pada ${clean(result.tanggal)}. Setiap siswa hanya dapat mengisi satu kali.`
        };
      }
      return {
        ok: true, sudah: false,
        siswa: { id: student.id, nama: student.nama, kelas: student.kelas_nama || '',
          nisn: student.nisn || '', nis: student.nis || '' }
      };
    });
  }

  async function publicAsesmenSubmit(tenantId, token, body) {
    const instrument = await publicAsesmenResolve(tenantId, token);
    if (!instrument) throw Object.assign(new Error('Tautan asesmen tidak ditemukan atau sudah tidak berlaku.'), { statusCode: 404 });
    const student = await verifyStudentIdentity(tenantId, body);
    const jawaban = body.jawaban && typeof body.jawaban === 'object' ? body.jawaban : {};
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const existing = await postgres.query(
        'SELECT id FROM asesmen_hasil WHERE kode=$1 AND siswa_id=$2 LIMIT 1',
        [instrument.kode, Number(student.id)]
      );
      if (existing.rows[0]) {
        throw Object.assign(new Error('Anda sudah pernah mengisi asesmen ini. Setiap siswa hanya dapat mengisi satu kali.'), { statusCode: 409 });
      }
      const soal = await postgres.query(
        'SELECT * FROM asesmen_soal WHERE kode=$1 AND aktif=1 ORDER BY nomor,id',
        [instrument.kode]
      );
      if (!soal.rows.length) throw Object.assign(new Error('Bank soal asesmen ini belum tersedia.'), { statusCode: 400 });
      if (instrument.tipe === 'likert4') {
        const kurang = soal.rows.filter(row => !(Number(jawaban[row.id]) >= 1 && Number(jawaban[row.id]) <= 4));
        if (kurang.length) throw Object.assign(new Error(`Masih ada ${kurang.length} pernyataan yang belum dinilai.`), { statusCode: 400 });
      }
      const calculated = scoreAsesmen(instrument, soal.rows, jawaban);
      const skor = calculated.skor;
      const ta = await activeYear(tenantId);
      try {
        const result = await postgres.query(
          `INSERT INTO asesmen_hasil(kode,siswa_id,nisn,nama,kelas_id,kelas_nama,jawaban,skor,total,versi,tanggal,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
          [instrument.kode, Number(student.id), clean(student.nisn || student.nis), clean(student.nama),
            Number(student.kelas_id) || null, clean(student.kelas_nama),
            JSON.stringify(calculated.items), JSON.stringify(skor), Number(calculated.total) || 0,
            Number(instrument.versi) || 1, today(), now()]
        );
        await audit(tenantId, null, 'ASESMEN', `${instrument.nama} diisi oleh ${student.nama}`);
        return { ok: true, id: Number(result.rows[0].id), row: result.rows[0],
          ringkas: summaryResult(instrument.kode, skor),
          pesan: 'Jawaban Anda tersimpan. Terima kasih — hasil akan dibaca oleh Guru BK.' };
      } catch (error) {
        if (error && error.code === '23505') {
          throw Object.assign(new Error('Anda sudah pernah mengisi asesmen ini. Setiap siswa hanya dapat mengisi satu kali.'), { statusCode: 409 });
        }
        throw error;
      }
    }));
  }

  async function asesmenHasil(tenantId, kode, kelasId = 0) {
    return inTenant(tenantId, async () => {
      const instrument = await postgres.query(
        'SELECT * FROM asesmen_instrumen WHERE kode=$1', [clean(kode)]
      );
      if (!instrument.rows[0]) throw Object.assign(new Error('Instrumen asesmen tidak ditemukan.'), { statusCode: 404 });
      const values = [clean(kode)];
      let filter = '';
      if (Number(kelasId)) { values.push(Number(kelasId)); filter = ' AND kelas_id=$2'; }
      const result = await postgres.query(
        `SELECT * FROM asesmen_hasil WHERE kode=$1${filter} ORDER BY id DESC`, values
      );
      for (const row of result.rows) {
        try { row.jawaban = JSON.parse(row.jawaban || '[]'); } catch (_error) { row.jawaban = []; }
        try { row.skor = JSON.parse(row.skor || '{}'); } catch (_error) { row.skor = {}; }
        row.ringkas = summaryResult(row.kode, row.skor);
      }
      return { instrument: instrument.rows[0], rows: result.rows };
    });
  }

  async function deleteAsesmenHasil(tenantId, user, ids, ip = '') {
    const list = idsOf(ids);
    if (!list.length) throw Object.assign(new Error('Pilih minimal satu riwayat asesmen.'), { statusCode: 400 });
    return inTenant(tenantId, () => postgres.transaction(async () => {
      const placeholders = list.map((_id, i) => `$${i + 1}`).join(',');
      const found = await postgres.query(
        `SELECT * FROM asesmen_hasil WHERE id IN (${placeholders})`, list
      );
      if (!found.rows.length) throw Object.assign(new Error('Riwayat asesmen tidak ditemukan.'), { statusCode: 404 });
      await postgres.query(`DELETE FROM asesmen_hasil WHERE id IN (${placeholders})`, list);
      await audit(tenantId, user, 'HAPUS',
        `Hapus ${found.rows.length} riwayat asesmen: ${found.rows.map(row => `${row.kode}/${row.nama}`).join(', ')}`, ip);
      return { ok: true, jumlah: found.rows.length,
        pesan: `${found.rows.length} riwayat asesmen dihapus. Siswa dapat mengisi ulang.` };
    }));
  }

  async function asesmenAnalisis(tenantId, kode, kelasId = 0) {
    const data = await asesmenHasil(tenantId, kode, kelasId);
    const categories = categoriesFor(kode);
    if (kode === 'akpd') {
      const agg = Object.fromEntries(categories.map(item => [item.key, { sum: 0, count: 0 }]));
      const itemMap = new Map();
      const siswa = data.rows.map(row => {
        const per = categories.map(category => {
          const value = row.skor.dim && row.skor.dim[category.key] || { sum: 0, count: 0 };
          if (agg[category.key]) {
            agg[category.key].sum += Number(value.sum) || 0;
            agg[category.key].count += Number(value.count) || 0;
          }
          return { key: category.key, label: category.label,
            ir: value.count ? round1(value.sum / (value.count * 4) * 100) : 0 };
        });
        const sorted = [...per].sort((a, b) => b.ir - a.ir);
        for (const item of row.jawaban || []) {
          if (!item || !item.kategori || !clean(item.teks)) continue;
          const key = clean(item.teks);
          const prior = itemMap.get(key) || {
            teks: key, kategori: item.kategori, indikator: item.indikator || '',
            jumlah: 0, sum: 0, kuat: 0
          };
          prior.jumlah++;
          prior.sum += Number(item.v) || 0;
          if (Number(item.v) >= 3) prior.kuat++;
          itemMap.set(key, prior);
        }
        return {
          id: row.id, nama: row.nama, kelas: row.kelas_nama, nisn: row.nisn, tanggal: row.tanggal,
          bidang: per, utama: sorted[0] ? sorted[0].label : '-', ir: sorted[0] ? sorted[0].ir : 0,
          rata_ir: per.length ? round1(per.reduce((sum, item) => sum + item.ir, 0) / per.length) : 0
        };
      });
      const bidang = categories.map(category => {
        const value = agg[category.key] || { sum: 0, count: 0 };
        const ir = value.count ? round1(value.sum / (value.count * 4) * 100) : 0;
        return { key: category.key, label: category.label, sum: value.sum, count: value.count, ir };
      });
      const sumIr = bidang.reduce((sum, item) => sum + item.ir, 0) || 1;
      bidang.forEach(item => { item.proporsi = round1(item.ir / sumIr * 100); });
      bidang.sort((a, b) => b.ir - a.ir).forEach((item, index) => { item.peringkat = index + 1; });
      const kebutuhan = [...itemMap.values()].map(item => ({
        ...item, rata: item.jumlah ? round1(item.sum / item.jumlah) : 0
      })).filter(item => item.kuat > 0)
        .sort((a, b) => b.kuat - a.kuat || b.rata - a.rata).slice(0, 20);
      const programs = {
        pribadi: ['Bimbingan klasikal pengembangan konsep diri & kepercayaan diri', 'Konseling individual pengendalian emosi dan stres', 'Kolaborasi dengan orang tua untuk pembiasaan disiplin'],
        sosial: ['Bimbingan kelompok keterampilan sosial & komunikasi', 'Mediasi konflik antar teman', 'Kampanye anti-perundungan dan toleransi'],
        belajar: ['Bimbingan klasikal strategi belajar & manajemen waktu', 'Konseling individual peningkatan motivasi belajar', 'Konsultasi guru mapel untuk pembelajaran berdiferensiasi'],
        karir: ['Bimbingan klasikal informasi karier & pendidikan lanjut', 'Asesmen minat bakat (RIASEC) lanjutan', 'Konsultasi karier individual']
      };
      const program = bidang.map(item => ({
        bidang: item.label, ir: item.ir, alokasi: item.proporsi,
        kebutuhan: kebutuhan.filter(row => row.kategori === item.key).slice(0, 3).map(row => row.teks),
        program: programs[item.key] || []
      }));
      const kelasMap = new Map();
      for (const row of data.rows) {
        const name = row.kelas_nama || '(tanpa kelas)';
        if (!kelasMap.has(name)) kelasMap.set(name, []);
        kelasMap.get(name).push(row);
      }
      const kelasAnalisis = [...kelasMap].map(([kelas, list]) => {
        const per = categories.map(category => {
          let sum = 0; let count = 0;
          for (const row of list) {
            const value = row.skor.dim && row.skor.dim[category.key] || {};
            sum += Number(value.sum) || 0; count += Number(value.count) || 0;
          }
          return { key: category.key, label: category.label, ir: count ? round1(sum / (count * 4) * 100) : 0 };
        });
        const classItems = new Map();
        for (const row of list) {
          for (const answer of row.jawaban || []) {
            if (!answer || !answer.kategori || !clean(answer.teks)) continue;
            const key = clean(answer.teks);
            const item = classItems.get(key) || {
              teks: key, kategori: answer.kategori, jumlah: 0, sum: 0, kuat: 0
            };
            item.jumlah++;
            item.sum += Number(answer.v) || 0;
            if (Number(answer.v) >= 3) item.kuat++;
            classItems.set(key, item);
          }
        }
        const classNeeds = [...classItems.values()].map(item => ({
          ...item, rata: item.jumlah ? round1(item.sum / item.jumlah) : 0
        })).filter(item => item.kuat > 0)
          .sort((a, b) => b.kuat - a.kuat || b.rata - a.rata).slice(0, 5);
        return { kelas, jumlah: list.length, bidang: per,
          kebutuhan: classNeeds };
      }).sort((a, b) => a.kelas.localeCompare(b.kelas));
      const analisis = {
        total: data.rows.length, bidang, kebutuhan, program, siswa,
        kelompok_bermasalah: siswa.filter(row => row.rata_ir >= 70)
          .sort((a, b) => b.rata_ir - a.rata_ir).slice(0, 15),
        rumusan: kebutuhan.slice(0, 6).map(item => ({
          kebutuhan: item.teks,
          bidang: (categories.find(category => category.key === item.kategori) || {}).label || item.kategori,
          jumlah_siswa: item.kuat, rata: item.rata
        }))
      };
      return { ok: true, kode, instrumen: data.instrument, jumlah: data.rows.length,
        analisis, kelas_analisis: kelasAnalisis, rows: data.rows };
    }

    const agg = Object.fromEntries(categories.map(item => [item.key, { sum: 0, count: 0, siswa: 0 }]));
    const indicators = new Map();
    const siswa = data.rows.map(row => {
      const per = categories.map(category => {
        const value = row.skor.dim && row.skor.dim[category.key] || { sum: 0, count: 0 };
        if (agg[category.key]) {
          agg[category.key].sum += Number(value.sum) || 0;
          agg[category.key].count += Number(value.count) || 0;
        }
        return { key: category.key, label: category.label,
          pct: value.count ? round1(value.sum / value.count * 100) : 0 };
      }).sort((a, b) => b.pct - a.pct);
      if (per[0] && agg[per[0].key]) agg[per[0].key].siswa++;
      for (const item of row.jawaban || []) {
        if (!item || !(Number(item.v) > 0)) continue;
        const key = `${item.kategori}|${item.indikator || item.teks}`;
        const found = indicators.get(key) || {
          kategori: item.kategori, indikator: item.indikator || item.teks, jumlah: 0
        };
        found.jumlah++;
        indicators.set(key, found);
      }
      return {
        id: row.id, nama: row.nama, kelas: row.kelas_nama, nisn: row.nisn,
        tanggal: row.tanggal, rincian: per,
        utama: per[0] ? per[0].label : '-', nilai: per[0] ? per[0].pct : 0,
        ringkas: row.ringkas
      };
    });
    const distribusi = categories.map(category => {
      const value = agg[category.key] || { sum: 0, count: 0, siswa: 0 };
      return { key: category.key, label: category.label, sum: value.sum, count: value.count,
        pct: value.count ? round1(value.sum / value.count * 100) : 0, siswa: value.siswa };
    }).sort((a, b) => b.pct - a.pct);
    let rekomendasi = [];
    if (kode === 'riasec') {
      rekomendasi = distribusi.slice(0, 3).map(item => ({ tipe: item.label, saran: career[item.key] || '' }));
    } else if (kode === 'gaya') {
      rekomendasi = distribusi.slice(0, 3).map(item => ({ tipe: item.label, saran: styleAdvice[item.key] || '' }));
    } else {
      const internal = distribusi.find(item => item.key === 'internal') || { pct: 0 };
      const external = distribusi.find(item => item.key === 'eksternal') || { pct: 0 };
      const type = internal.pct > external.pct ? 'internal' : external.pct > internal.pct ? 'eksternal' : 'campuran';
      rekomendasi = [{
        tipe: type === 'internal' ? 'Faktor Internal' : type === 'eksternal' ? 'Faktor Eksternal' : 'Internal & Eksternal',
        saran: difficultyAdvice[type]
      }];
    }
    const kelasMap = new Map();
    for (const row of data.rows) {
      const name = row.kelas_nama || '(tanpa kelas)';
      if (!kelasMap.has(name)) kelasMap.set(name, []);
      kelasMap.get(name).push(row);
    }
    const kelasAnalisis = [...kelasMap].map(([kelas, list]) => {
      const byCategory = {};
      const classIndicators = new Map();
      for (const row of list) {
        for (const [key, value] of Object.entries(row.skor.dim || {})) {
          const item = byCategory[key] || (byCategory[key] = { sum: 0, count: 0, siswa: 0 });
          item.sum += Number(value.sum) || 0; item.count += Number(value.count) || 0;
        }
        const key = categories.map(category => {
          const value = row.skor.dim && row.skor.dim[category.key] || { sum: 0, count: 0 };
          return {
            key: category.key,
            pct: value.count ? Number(value.sum) / Number(value.count) * 100 : 0
          };
        }).sort((a, b) => b.pct - a.pct)[0]?.key;
        if (key && byCategory[key]) byCategory[key].siswa++;
        for (const answer of row.jawaban || []) {
          if (!answer || !(Number(answer.v) > 0)) continue;
          const label = answer.indikator || answer.teks;
          const indicatorKey = `${answer.kategori}|${label}`;
          const indicator = classIndicators.get(indicatorKey) || {
            kategori: answer.kategori, indikator: label, jumlah: 0
          };
          indicator.jumlah++;
          classIndicators.set(indicatorKey, indicator);
        }
      }
      const classDistribution = categories.map(category => {
        const value = byCategory[category.key] || { sum: 0, count: 0, siswa: 0 };
        return { key: category.key, label: category.label, sum: value.sum, count: value.count,
          pct: value.count ? round1(value.sum / value.count * 100) : 0, siswa: value.siswa };
      }).sort((a, b) => b.pct - a.pct);
      return { kelas, jumlah: list.length, distribusi: classDistribution,
        indikator: [...classIndicators.values()].sort((a, b) => b.jumlah - a.jumlah).slice(0, 5) };
    }).sort((a, b) => a.kelas.localeCompare(b.kelas));
    const analisis = {
      total: data.rows.length, distribusi, siswa,
      indikator: [...indicators.values()].sort((a, b) => b.jumlah - a.jumlah).slice(0, 20),
      rekomendasi
    };
    return { ok: true, kode, instrumen: data.instrument, jumlah: data.rows.length,
      analisis, kelas_analisis: kelasAnalisis, rows: data.rows };
  }

  return Object.freeze({
    ensureAduanToken, aduanList, aduanRowsForOwner, aduanStatus, aduanDelete, aduanPublicResolve,
    publicStudentSearch, publicClasses, verifyStudentIdentity, aduanSubmit,
    bkJenisList, saveBkJenis, deleteBkJenis, bkLayananList, saveBkLayanan,
    deleteBkLayanan, deleteBkLayananSingle,
    bkMaster, asesmenClasses, asesmenList, ensureAsesmenToken, setAsesmenLink, asesmenSoal, saveAsesmenSoal,
    bkLayananDetail,
    replaceAsesmenQuestionBank, importAsesmenQuestions,
    deleteAsesmenSoal, publicAsesmenResolve, publicAsesmenCek, publicAsesmenSubmit,
    asesmenHasil, deleteAsesmenHasil, asesmenAnalisis,
    settings, activeYear
  });
}

module.exports = { createPostgresBkData };
