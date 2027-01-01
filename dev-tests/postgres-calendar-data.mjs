import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPostgresCalendarData } = require('../postgres-calendar-data.js');

function setup(seed = []) {
  const calls = [];
  const audits = [];
  const records = new Map(seed.map(row => [Number(row.id), { ...row }]));
  let nextId = Math.max(0, ...records.keys()) + 1;
  const settings = {
    sekolah_nama: 'Sekolah PG',
    kal_warna: '',
    ta_aktif: '12',
    kepala_nama: 'Kepala Sekolah PG',
    jadwal_kepala_nama: 'Kepala Desain PG',
    jadwal_wakasek_nama: 'Wakasek PG',
    jadwal_pengawas_nama: 'Pengawas PG',
    jadwal_wakasek_jabatan: 'Wakasek Kurikulum'
  };
  const postgres = {
    schemaForTenantId: id => `tenant_${id}`,
    async withSchema(schema, callback) {
      calls.push(['schema', schema]);
      return callback();
    },
    async transaction(callback) {
      calls.push(['transaction']);
      return callback();
    },
    async query(sql, values = []) {
      calls.push(['query', sql, values]);
      if (sql.includes('SELECT * FROM kalender_akademik WHERE ta_id=$1')) {
        return {
          rows: [...records.values()]
            .filter(row => Number(row.ta_id) === Number(values[0])
              && String(row.tanggal) >= values[1] && String(row.tanggal) <= values[2])
            .sort((a, b) => String(a.tanggal).localeCompare(String(b.tanggal)))
        };
      }
      if (sql.includes('INSERT INTO kalender_akademik')) {
        const existing = [...records.values()].find(row =>
          Number(row.ta_id) === Number(values[0]) && row.tanggal === values[1]);
        const row = {
          id: existing ? existing.id : nextId++,
          ta_id: values[0], tanggal: values[1], kategori: values[2], judul: values[3],
          keterangan: values[4], nonaktif: values[5], warna: values[6],
          oleh: values[7], oleh_nama: values[8],
          created_at: existing ? existing.created_at : values[9], updated_at: values[9]
        };
        records.set(Number(row.id), row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT id,tanggal,kategori,judul FROM kalender_akademik WHERE id=$1')) {
        return { rows: records.has(Number(values[0])) ? [records.get(Number(values[0]))] : [] };
      }
      if (sql.includes('SELECT id FROM kalender_akademik WHERE ta_id=$1')) {
        return {
          rows: [...records.values()].filter(row => Number(row.ta_id) === Number(values[0])
            && String(row.tanggal) >= values[1] && String(row.tanggal) <= values[2])
            .map(row => ({ id: row.id }))
        };
      }
      if (sql.includes('DELETE FROM kalender_akademik WHERE id=ANY')) {
        for (const id of values[0]) records.delete(Number(id));
        return { rows: [] };
      }
      if (sql.includes('DELETE FROM kalender_akademik WHERE id=$1')) {
        records.delete(Number(values[0]));
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  const tenantData = {
    async resolveYear(tenantId, requested) {
      calls.push(['year', tenantId, requested]);
      return { selected: { id: 12, nama: '2026/2027', tanggal_mulai: '2026-07-01', tanggal_selesai: '2027-06-30' } };
    },
    async scheduleSettings() { return { config: { hari: [1, 2, 3, 4, 5] } }; },
    async settings() { return { ...settings }; },
    async saveSettingValues(tenantId, user, values, ip, action) {
      calls.push(['settings', tenantId, user.id, values, ip, action]);
      Object.assign(settings, values);
    }
  };
  const dbm = {
    HARI_LABEL: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'],
    KALENDER_KATEGORI: [
      { key: 'libur', label: 'Hari Libur Nasional' },
      { key: 'ujian', label: 'Jadwal Ujian' },
      { key: 'kegiatan', label: 'Kegiatan Sekolah Lainnya' }
    ],
    KALENDER_KATEGORI_LABEL: {
      libur: 'Hari Libur Nasional', ujian: 'Jadwal Ujian', kegiatan: 'Kegiatan Sekolah Lainnya'
    },
    KALENDER_WARNA_DEFAULT: {
      libur: { bg: '#EF4444', text: '#FFFFFF', border: '#DC2626' },
      ujian: { bg: '#EDE9FE', text: '#5B21B6', border: '#C4B5FD' },
      kegiatan: { bg: '#E0F2FE', text: '#075985', border: '#7DD3FC' }
    }
  };
  const identity = {
    async recordTenantAudit(...args) { audits.push(args); }
  };
  const service = createPostgresCalendarData(postgres, identity, tenantData, dbm, {
    now: () => '2027-01-01T00:00:00.000Z'
  });
  return { service, calls, audits, records, settings };
}

test('calendar list is tenant-scoped and counts only active school days', async () => {
  const { service, calls } = setup([{
    id: 1, ta_id: 12, tanggal: '2027-01-11', kategori: 'libur',
    judul: 'Libur', nonaktif: 1, warna: ''
  }]);
  const result = await service.list(44, 12, { dari: '2027-01-01', sampai: '2027-01-31' });
  assert.deepEqual(calls[0], ['year', 44, 12]);
  assert.ok(calls.some(call => call[0] === 'schema' && call[1] === 'tenant_44'));
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.bulan, [{ bulan: '2027-01', hari: 20, libur: 1, pekan: 4 }]);
  assert.equal(result.ringkas.hari_efektif, 20);
  assert.equal(result.semester.ganjil.mulai, '2026-07-01');
});

test('calendar bulk save filters weekdays, upserts dates, and records audit', async () => {
  const { service, records, audits, calls } = setup();
  const result = await service.save(44, { id: 7, nama: 'Admin' }, {
    ta: 12, dari: '2027-01-04', sampai: '2027-01-08', hari: [1, 3, 5],
    kategori: 'ujian', judul: 'PTS', nonaktif: 1
  }, '127.0.0.1');
  assert.deepEqual(result.tanggal, ['2027-01-04', '2027-01-06', '2027-01-08']);
  assert.equal(records.size, 3);
  assert.ok([...records.values()].every(row => row.kategori === 'ujian' && row.judul === 'PTS'));
  assert.equal(audits.length, 1);
  assert.equal(audits[0][0], 44);
  assert.equal(calls.filter(call => call[0] === 'transaction').length, 1);
  const updated = await service.save(44, { id: 7, nama: 'Admin' }, {
    ta: 12, tanggal: '2027-01-04', kategori: 'kegiatan', judul: 'Rapat'
  });
  assert.equal(updated.jumlah, 1);
  assert.equal(records.size, 3);
  assert.equal([...records.values()].find(row => row.tanggal === '2027-01-04').judul, 'Rapat');
});

test('calendar save rejects invalid ranges before writing', async () => {
  const { service, records, calls } = setup();
  await assert.rejects(
    service.save(44, { id: 7 }, { dari: '2027-01-02', sampai: '2028-03-01' }),
    error => error.statusCode === 400 && /maksimal 400/.test(error.message)
  );
  await assert.rejects(
    service.save(44, { id: 7 }, { tanggal: '2027-01-01', hari: [9] }),
    error => error.statusCode === 400 && /Pilihan hari tidak valid/.test(error.message)
  );
  assert.equal(records.size, 0);
  assert.equal(calls.some(call => call[0] === 'transaction'), false);
});

test('calendar delete supports a single row and a selected-year range', async () => {
  const { service, records, audits } = setup([
    { id: 1, ta_id: 12, tanggal: '2027-01-10', kategori: 'libur', judul: 'A' },
    { id: 2, ta_id: 12, tanggal: '2027-01-11', kategori: 'libur', judul: 'B' },
    { id: 3, ta_id: 13, tanggal: '2027-01-11', kategori: 'libur', judul: 'C' }
  ]);
  assert.equal((await service.remove(44, { id: 7 }, { id: 1 })).jumlah, 1);
  assert.equal((await service.remove(44, { id: 7 }, {
    ta: 12, dari: '2027-01-11', sampai: '2027-01-12'
  })).jumlah, 1);
  assert.equal(records.has(3), true);
  assert.equal(audits.length, 2);
  await assert.rejects(
    service.remove(44, { id: 7 }, { ta: 12, tanggal: '2027-01-12' }),
    error => error.statusCode === 404
  );
});

test('calendar settings validate semester ranges and save colors and names in tenant settings', async () => {
  const { service, settings, calls, audits } = setup();
  await assert.rejects(
    service.saveSettings(44, { id: 7 }, {
      semester: {
        ganjil: { mulai: '2026-07-01', selesai: '2027-01-01' },
        genap: { mulai: '2027-01-01', selesai: '2027-06-30' }
      }
    }),
    error => error.statusCode === 400 && /semester 2/.test(error.message)
  );
  assert.equal(calls.some(call => call[0] === 'settings'), false);
  const result = await service.saveSettings(44, { id: 7, nama: 'Admin' }, {
    ta: 12,
    semester: {
      ganjil: { mulai: '2026-07-01', selesai: '2026-12-31' },
      genap: { mulai: '2027-01-01', selesai: '2027-06-30' }
    },
    warna: { libur: { bg: '#000000', text: '#000001', border: '#333333' } },
    pengawas_nama: '  Pengawas   Sekolah ', pengawas_nip: '123'
  }, '127.0.0.1');
  assert.equal(settings.kal_pengawas_nama, 'Pengawas Sekolah');
  assert.equal(JSON.parse(settings.kal_warna).libur.text, '#FFFFFF');
  assert.equal(result.semester.genap.mulai, '2027-01-01');
  assert.equal(audits.length, 1);
});

test('calendar document data is assembled from the selected PostgreSQL tenant and semester settings', async () => {
  const { service, calls } = setup([
    { id: 1, ta_id: 12, tanggal: '2026-08-17', kategori: 'libur', judul: 'Hari Kemerdekaan', nonaktif: 1 },
    { id: 2, ta_id: 12, tanggal: '2027-02-01', kategori: 'ujian', judul: 'Ujian', nonaktif: 1 }
  ]);
  const data = await service.document(44, '12');
  assert.equal(data.ta.nama, '2026/2027');
  assert.equal(data.taId, 12);
  assert.equal(data.bagian[0].label, 'Semester 1 (Ganjil)');
  assert.ok(data.bagian[0].rows.some(row => row.judul === 'Hari Kemerdekaan'));
  assert.ok(data.bagian[1].rows.some(row => row.judul === 'Ujian'));
  assert.deepEqual(data.cfg.hari, [1, 2, 3, 4, 5]);
  assert.deepEqual(data.kepala, { nama: 'Kepala Desain PG', nip: '' });
  assert.equal(data.wakasek.jabatan, 'Wakasek Kurikulum');
  assert.equal(data.pengawas.nama, 'Pengawas PG');
  assert.ok(calls.some(call => call[0] === 'schema' && call[1] === 'tenant_44'));
});
