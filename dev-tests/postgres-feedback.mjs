import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import feedbackModule from '../postgres-feedback.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = await fs.readFile(path.join(root, 'migrations', 'postgres', '000-schema.sql'), 'utf8');

function createPool(engine) {
  const client = {
    query: (text, values) => engine.query(text, values),
    release() {}
  };
  return {
    query: (text, values) => engine.query(text, values),
    async connect() { return client; },
    async end() { await engine.close(); }
  };
}

test('feedback service supports PostgreSQL CRUD, filtering, stats, and tenant isolation', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const feedback = feedbackModule.createFeedbackService(postgres, () => '2025-01-02T03:04:05.000Z');

  try {
    const schema = 'tenant_template';
    const firstId = await feedback.add({
      schema,
      user: { id: 7, nama: 'Guru A', role: 'guru', jabatan: 'Wali Kelas' },
      data: { jenis: 'kendala', judul: '  Error jadwal  ', pesan: 'Jadwal belum tampil', halaman: '/jadwal' },
      taId: 12
    });
    const secondId = await feedback.add({
      schema,
      user: { id: 8, nama: 'Guru B', role: 'guru' },
      data: { jenis: 'masukan', judul: 'Usulan', pesan: 'Tambahkan pencarian' }
    });
    assert.ok(firstId > 0);
    assert.ok(secondId > firstId);
    await assert.rejects(feedback.add({
      schema, user: { id: 7, nama: 'Guru A', role: 'guru' }, data: { pesan: 'no' }
    }), /minimal 5 karakter/);

    const filtered = await feedback.list({ schema, userId: 7, status: 'baru', jenis: 'kendala', q: 'JADWAL' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].judul, 'Error jadwal');
    assert.equal(filtered[0].ta_id, 12);
    assert.equal((await feedback.stats(schema)).total, 2);

    assert.equal(await feedback.update({ schema, id: firstId, status: 'diproses', user: { nama: 'Admin' } }), true);
    const updated = (await feedback.list({ schema, userId: 7 }))[0];
    assert.equal(updated.status, 'diproses');
    assert.equal(updated.balasan, null);
    await feedback.update({
      schema, id: firstId, status: 'selesai', reply: 'Sudah diperbaiki', user: { nama: 'Admin' }
    });
    const answered = (await feedback.list({ schema, userId: 7 }))[0];
    assert.equal(answered.balasan, 'Sudah diperbaiki');
    assert.equal(answered.balas_oleh, 'Admin');
    assert.equal(answered.balas_at, '2025-01-02T03:04:05.000Z');
    assert.equal(await feedback.update({ schema, id: 99999, status: 'dibaca', user: { nama: 'Admin' } }), false);

    assert.equal(await feedback.remove({ schema, ids: [firstId, secondId] }), 2);
    assert.equal((await feedback.stats(schema)).total, 0);

    const tenantSchema = await postgres.createTenantSchema(512);
    assert.equal((await feedback.stats(tenantSchema)).total, 0);
  } finally {
    await postgres.close();
  }
});
