import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPostgresScheduleData } = require('../postgres-schedule-data.js');

function harness(existingSlots = [], scheduledRows = [], sourceSlot = null, sessions, targetRows = []) {
  const calls = [];
  let insertedId = 700;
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
      if (sql.includes('FROM kelas WHERE id=ANY')) {
        return { rows: values[0].map(id => ({ id, nama: `Kelas ${id}`, tahun_ajaran_id: 12 })) };
      }
      if (sql.includes('FROM mapel m LEFT JOIN jadwal_ruang')) {
        return { rows: [{
          id: 20, nama: 'Matematika', kode: 'MTK', aktif: 1, max_jam_hari: 2,
          ruang_id: null, ruang_nama: null, ruang_aktif: null
        }] };
      }
      if (sql.includes('FROM guru_mapel gm JOIN users')) return { rows: [] };
      if (sql.includes('FROM users WHERE id=$1 AND aktif=1')) {
        return { rows: [{ id: Number(values[0]), nama: 'Guru PG' }] };
      }
      if (sql.includes('FROM jadwal j LEFT JOIN mapel')) return { rows: existingSlots };
      if (sql.includes('FROM jadwal WHERE id=$1 FOR SHARE')) {
        return { rows: sourceSlot && Number(sourceSlot.id) === Number(values[0]) ? [sourceSlot] : [] };
      }
      if (sql.includes('FROM jadwal WHERE ta_id=$1 ORDER BY id')) return { rows: scheduledRows };
      if (sql.includes('FROM jadwal WHERE ta_id=$1 AND id=ANY')) {
        return { rows: scheduledRows.filter(row => values[1].includes(Number(row.id))) };
      }
      if (sql.includes('FROM absensi_sesi WHERE jadwal_id=ANY')) return { rows: [{ id: 501 }] };
      if (sql.includes('FROM guru_jam_target')) return { rows: targetRows };
      if (sql.includes('FROM users WHERE aktif=1 AND id=ANY')) {
        return { rows: values[0].map(id => ({ id: Number(id) })) };
      }
      if (sql.includes('FROM users') && sql.includes('WHERE aktif=1 ORDER BY nama')) {
        return { rows: [
          { id: 31, nama: 'Guru A', nip: 'NIP-A', username: 'guru-a', jabatan: 'Guru', role: 'guru' },
          { id: 32, nama: 'Guru B', nip: '', username: 'guru-b', jabatan: '', role: 'guru' }
        ] };
      }
      if (sql.includes('FROM kalender_akademik')) return { rows: [{ tanggal: '2027-01-11' }] };
      if (sql.includes('FROM jadwal_ruang WHERE id=$1 FOR UPDATE')) {
        return { rows: [{ id: Number(values[0]), nama: 'Lab PG', aktif: 1 }] };
      }
      if (sql.includes('INSERT INTO jadwal_ruang')) return { rows: [{ id: 880 }] };
      if (sql.includes('SELECT') && sql.includes(' AS beban')) {
        return { rows: [{ beban: 0, mapel: 0, slot: 0 }] };
      }
      if (sql.startsWith('SELECT nama FROM kelas')) {
        return { rows: [{ nama: 'Kelas 8' }] };
      }
      if (sql.includes('INSERT INTO jadwal(')) return { rows: [{ id: ++insertedId }] };
      return { rows: [] };
    }
  };
  const tenantData = {
    async resolveYear() { return { selected: { id: 12, tanggal_mulai: '2026-07-01' } }; },
    async scheduleSettings() {
      return { config: {
        hari: [1], sesi: sessions || [{ idx: 1, no: 1, label: 'Jam ke-1', mulai: '07:00', selesai: '07:45' }],
        sesiHari: {}, maxMapelJam: 2, maxGuruJam: 8
      } };
    },
    async scheduleMatrix() {
      return {
        ta: 12,
        rows: [
          { guru_id: 31, mapel_nama: 'Matematika' },
          { guru_id: 31, mapel_nama: 'Matematika' }
        ]
      };
    },
    async settings() { return { target_jam_aktif: '1', target_jam_minggu: '40' }; }
  };
  const audits = [];
  const dbm = {
    HARI_LABEL: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'],
    jamMenit(value) {
      const match = /^(\d{2}):(\d{2})$/.exec(value);
      return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    },
    roleLabelOf: user => user.role,
    userRoleList: user => [user.role]
  };
  const service = createPostgresScheduleData(postgres, {
    async recordTenantAudit(...args) { audits.push(args); }
  }, dbm, tenantData, { now: () => '2027-01-01T10:00:00.000Z' });
  return { service, calls, audits };
}

test('invalid timetable sessions fail before any PostgreSQL mutation', async () => {
  const { service, calls, audits } = harness();
  await assert.rejects(
    service.saveSlot(44, { id: 7 }, {
      ta: 12, hari: 1, sesi: 2, mapel_id: 20, guru_id: 30, kelas_ids: [8]
    }),
    error => error.statusCode === 400 && /sesi jam pelajaran/.test(error.message)
  );
  assert.equal(calls.some(call => call[0] === 'query'), false);
  assert.deepEqual(audits, []);
});

test('hard class collisions return 409 and do not write a slot', async () => {
  const { service, calls, audits } = harness([{
    id: 99, hari: 1, sesi: 1, mapel_id: 21, guru_id: 31, kelas_ids: '[8]', ruang: ''
  }]);
  await assert.rejects(
    service.saveSlot(44, { id: 7 }, {
      ta: 12, hari: 1, sesi: 1, mapel_id: 20, guru_id: 30, kelas_ids: [8]
    }),
    error => error.statusCode === 409 && /Kelas/.test(error.message)
  );
  assert.equal(calls.some(call => call[1] && call[1].includes('INSERT INTO jadwal(')), false);
  assert.deepEqual(audits, []);
});

test('valid slot writes and audit both run inside the tenant schema', async () => {
  const { service, calls, audits } = harness();
  const result = await service.saveSlot(44, { id: 7, nama: 'Admin' }, {
    ta: 12, hari: 1, sesi: 1, mapel_id: 20, guru_id: 30, kelas_ids: [8], catatan: 'Jurnal'
  }, '127.0.0.1');
  assert.equal(result.ok, true);
  assert.equal(result.id, 701);
  assert.deepEqual(calls[0], ['schema', 'tenant_44']);
  assert.ok(calls.some(call => call[1] && call[1].includes('INSERT INTO jadwal(')));
  assert.equal(audits.length, 1);
  assert.equal(audits[0][0], 44);
  assert.equal(audits[0][2], 'TAMBAH');
});

test('duplicate slot selects the requested session and preserves tenant schedule fields', async () => {
  const source = {
    id: 91, ta_id: 12, hari: 1, sesi: 1, mapel_id: 20, guru_id: 30,
    kelas_ids: '[8]', ruang: 'Lab A', merged: 0, catatan: 'Bahan'
  };
  const { service, calls, audits } = harness([], [], source, [
    { idx: 1, label: 'Jam ke-1', mulai: '07:00', selesai: '07:45' },
    { idx: 2, label: 'Jam ke-2', mulai: '07:50', selesai: '08:35' }
  ]);
  const result = await service.duplicateSlot(44, { id: 7, nama: 'Admin' }, {
    id: 91, hari: 1, sesi: 2
  }, '127.0.0.1');
  assert.equal(result.ok, true);
  assert.equal(result.hari, 1);
  assert.equal(result.sesi, 2);
  assert.match(result.pesan, /MTK.*Senin sesi 2/);
  const insert = calls.find(call => call[1] && call[1].includes('INSERT INTO jadwal('));
  assert.ok(insert);
  assert.equal(insert[2][0], 12);
  assert.equal(insert[2][1], 1);
  assert.equal(insert[2][2], 2);
  assert.equal(insert[2][6], 'Lab A');
  assert.equal(insert[2][8], 'Bahan');
  assert.equal(audits.length, 1);
  assert.equal(audits[0][2], 'TAMBAH');
});

test('duplicate slot rejects hard schedule collisions without writing', async () => {
  const source = {
    id: 91, ta_id: 12, hari: 1, sesi: 1, mapel_id: 20, guru_id: 30,
    kelas_ids: '[8]', ruang: '', merged: 0, catatan: ''
  };
  const { service, calls, audits } = harness([{
    id: 92, hari: 1, sesi: 2, mapel_id: 21, guru_id: 31, kelas_ids: '[8]', ruang: ''
  }], [], source, [
    { idx: 1, label: 'Jam ke-1', mulai: '07:00', selesai: '07:45' },
    { idx: 2, label: 'Jam ke-2', mulai: '07:50', selesai: '08:35' }
  ]);
  await assert.rejects(
    service.duplicateSlot(44, { id: 7 }, { id: 91, hari: 1, sesi: 2 }),
    error => error.statusCode === 409 && /Kelas/.test(error.message)
  );
  assert.equal(calls.some(call => call[1] && call[1].includes('INSERT INTO jadwal(')), false);
  assert.deepEqual(audits, []);
});

test('reset deletes the selected tenant year slot and attendance descendants transactionally', async () => {
  const { service, calls, audits } = harness([], [{ id: 91, mapel_id: 20, hari: 1, sesi: 1 }]);
  const result = await service.deleteSlots(44, { id: 7 }, 12, [], '127.0.0.1', true);
  assert.equal(result.jumlah, 1);
  assert.ok(calls.some(call => call[1] && call[1].includes('DELETE FROM absensi_siswa')));
  assert.ok(calls.some(call => call[1] && call[1].includes('DELETE FROM jadwal WHERE id=ANY')));
  assert.equal(audits[0][2], 'HAPUS');
});

test('room create validates and persists through the PostgreSQL adapter', async () => {
  const { service, calls, audits } = harness();
  const result = await service.saveRoom(44, { id: 7 }, {
    nama: 'Lab PG', jenis: 'lab', kapasitas: 24, aktif: 1
  });
  assert.deepEqual(result, { ok: true, id: 880 });
  assert.ok(calls.some(call => call[1] && call[1].includes('INSERT INTO jadwal_ruang')));
  assert.equal(audits[0][2], 'TAMBAH');
});

test('teacher targets use PostgreSQL schedule, target, and effective calendar data', async () => {
  const { service } = harness([], [], null, undefined, [{
    guru_id: 31, target_minggu: 3, target_bulan: 12, catatan: 'Target'
  }]);
  const result = await service.teacherTargets(44, 12, '2027-01');
  assert.equal(result.ta, 12);
  assert.equal(result.ringkas.hari_efektif, 3);
  assert.equal(result.ringkas.pekan_efektif, 3);
  assert.equal(result.efektif.libur, 1);
  assert.equal(result.ringkas.total_jam, 2);
  assert.deepEqual(result.rows[0].mapel, ['Matematika']);
  assert.equal(result.rows[0].jam_bulan, 6);
  assert.equal(result.rows[0].status, 'kurang');
  assert.equal(result.guru[0].username, 'guru-a');
  assert.deepEqual(result.guru[0].roles, ['guru']);
  assert.equal(result.guru[0].label, 'guru · Guru');
  assert.deepEqual(result.bulan_list.slice(0, 2), ['2026-07', '2026-08']);
});

test('teacher target saves validate all rows before a transactional PostgreSQL upsert', async () => {
  const { service, calls, audits } = harness();
  await assert.rejects(
    service.saveTeacherTargets(44, { id: 7, nama: 'Admin' }, {
      items: [{ guru_id: 31, target_minggu: 81 }]
    }),
    error => error.statusCode === 400 && /0 dan 80/.test(error.message)
  );
  assert.equal(calls.some(call => call[1] && call[1].includes('INSERT INTO guru_jam_target')), false);

  const result = await service.saveTeacherTargets(44, { id: 7, nama: 'Admin' }, {
    items: [{ guru_id: 31, target_minggu: 22, target_bulan: 90, catatan: '  target  ' }]
  }, '127.0.0.1');
  assert.deepEqual(result, { ok: true, jumlah: 1 });
  assert.ok(calls.some(call => call[0] === 'transaction'));
  const upsert = calls.find(call => call[1] && call[1].includes('INSERT INTO guru_jam_target'));
  assert.ok(upsert);
  assert.deepEqual(upsert[2].slice(0, 6), [31, 22, 90, 'target', 7, 'Admin']);
  assert.equal(audits.length, 1);
  assert.equal(audits[0][2], 'UBAH');
});
