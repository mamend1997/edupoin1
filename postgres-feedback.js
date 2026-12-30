'use strict';

function createFeedbackService(postgres, now) {
  if (!postgres || typeof postgres.withSchema !== 'function') {
    throw new TypeError('Adapter PostgreSQL wajib disediakan.');
  }
  if (typeof now !== 'function') throw new TypeError('Provider waktu wajib disediakan.');

  async function stats(schema) {
    return postgres.withSchema(schema, async () => {
      const result = await postgres.query('SELECT status, COUNT(*)::integer AS count FROM feedback GROUP BY status');
      const output = { total: 0, baru: 0, dibaca: 0, diproses: 0, selesai: 0 };
      for (const row of result.rows) {
        output[row.status] = Number(row.count) || 0;
        output.total += Number(row.count) || 0;
      }
      return output;
    });
  }

  async function list({ schema, userId = 0, status = 'all', jenis = 'all', q = '', limit = 300 }) {
    return postgres.withSchema(schema, async () => {
      const where = ['TRUE'];
      const values = [];
      const add = value => { values.push(value); return `$${values.length}`; };
      if (userId) where.push(`user_id=${add(Number(userId))}`);
      if (status && status !== 'all') where.push(`status=${add(status)}`);
      if (jenis && jenis !== 'all') where.push(`jenis=${add(jenis)}`);
      if (q) {
        const search = add(`%${String(q).toLowerCase()}%`);
        where.push(`(LOWER(COALESCE(nama,'')) LIKE ${search} OR LOWER(COALESCE(judul,'')) LIKE ${search} OR LOWER(pesan) LIKE ${search})`);
      }
      const limitParam = add(Math.max(1, Math.min(1000, Number(limit) || 300)));
      const result = await postgres.query(`SELECT * FROM feedback WHERE ${where.join(' AND ')}
        ORDER BY CASE status WHEN 'baru' THEN 0 WHEN 'diproses' THEN 1 WHEN 'dibaca' THEN 2 ELSE 3 END,
          CASE prioritas WHEN 'tinggi' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
          id DESC LIMIT ${limitParam}`, values);
      return result.rows;
    });
  }

  async function add({ schema, user, data = {}, taId = null }) {
    const kinds = ['masukan', 'kendala', 'fitur', 'lainnya'];
    const type = kinds.includes(data.jenis) ? data.jenis : 'masukan';
    const message = String(data.pesan || '').trim();
    if (message.length < 5) throw new Error('Isi masukan/kendala wajib diisi (minimal 5 karakter).');
    const timestamp = now();
    return postgres.withSchema(schema, () => postgres.transaction(async () => {
      const result = await postgres.query(`INSERT INTO feedback(
        user_id,nama,role,jabatan,jenis,judul,pesan,status,prioritas,halaman,ta_id,created_at,updated_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,'baru',$8,$9,$10,$11,$12) RETURNING id`, [
        Number(user.id), user.nama, user.role, user.jabatan || '', type,
        String(data.judul || '').trim().slice(0, 120), message.slice(0, 4000),
        ['rendah', 'normal', 'tinggi'].includes(data.prioritas) ? data.prioritas : 'normal',
        String(data.halaman || '').slice(0, 60), taId || null, timestamp, timestamp
      ]);
      return Number(result.rows[0].id);
    }));
  }

  async function update({ schema, id, status, reply, user }) {
    return postgres.withSchema(schema, () => postgres.transaction(async () => {
      const current = await postgres.query('SELECT * FROM feedback WHERE id=$1 FOR UPDATE', [Number(id)]);
      const row = current.rows[0];
      if (!row) return false;
      const hasReply = reply !== undefined;
      const timestamp = now();
      await postgres.query(`UPDATE feedback SET status=$1,balasan=$2,balas_oleh=$3,balas_at=$4,updated_at=$5 WHERE id=$6`, [
        status,
        hasReply ? String(reply || '').slice(0, 2000) : row.balasan,
        hasReply ? user.nama : row.balas_oleh,
        hasReply ? timestamp : row.balas_at,
        timestamp, Number(id)
      ]);
      return true;
    }));
  }

  async function remove({ schema, ids }) {
    if (!Array.isArray(ids) || !ids.length) return 0;
    return postgres.withSchema(schema, () => postgres.transaction(async () => {
      const result = await postgres.query('DELETE FROM feedback WHERE id=ANY($1::bigint[])', [ids.map(Number)]);
      return Number(result.rowCount) || 0;
    }));
  }

  return Object.freeze({ stats, list, add, update, remove });
}

module.exports = { createFeedbackService };
