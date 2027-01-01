import assert from 'node:assert/strict';
import test from 'node:test';
import mountScheduleRoutes from '../postgres-schedule-routes.js';

function setup() {
  const routes = new Map();
  const calls = [];
  const add = method => (path, fn, options) => {
    routes.set(`${method} ${path}`, { fn, options });
  };
  const tenant = { id: 44, status: 'aktif', lifetime: 1 };
  const user = { id: 7, nama: 'Admin PG', role: 'admin' };
  const savedSettings = [];
  const tenantSettings = { sekolah_nama: 'Sekolah PG' };
  const audits = [];
  const documentCalls = [];
  let canAccess = true;
  const api = {
    get: add('GET'), post: add('POST'), del: add('DELETE'),
    json: (_res, status, body) => ({ status, body }),
    fail: (_res, status, message, extra) => ({ status, body: { ok: false, error: message, ...extra } }),
    readBody: async req => req.body || {},
    contextOf: req => Object.prototype.hasOwnProperty.call(req, 'context')
      ? req.context : { scope: 'tenant', tenant, user },
    controlPlane: {
      async settings() { return {}; },
      async tenantFeatureAllowed() { return true; },
      async tenantCan() { return canAccess; }
    },
    tenantData: {
      async resolveYear() { return { selected: { id: 12, nama: '2026/2027' } }; },
      async saveSettingValues(...args) {
        savedSettings.push(args);
        Object.assign(tenantSettings, args[2]);
      },
      async scheduleMatrix() {
        return {
          ta: 12, ta_nama: '2026/2027', config: { hari: [1], sesi: [] },
          hari_label: ['Minggu', 'Senin'], kelas: [], guru: [], rows: [], ruang: []
        };
      },
      async settings() { return { ...tenantSettings }; }
    },
    scheduleData: {
      async saveSlot(...args) { calls.push(['saveSlot', ...args]); return { ok: true, id: 91 }; },
      async moveSlot(...args) { calls.push(['moveSlot', ...args]); return { ok: true, id: 91 }; },
      async duplicateSlot(...args) { calls.push(['duplicateSlot', ...args]); return { ok: true, id: 92 }; },
      async deleteSlot(...args) { calls.push(['deleteSlot', ...args]); return { ok: true, jumlah: 1 }; },
      async deleteSlots(...args) { calls.push(['deleteSlots', ...args]); return { ok: true, jumlah: 1 }; },
      async saveRoom(...args) { calls.push(['saveRoom', ...args]); return { ok: true, id: 30 }; },
      async deleteRoom(...args) { calls.push(['deleteRoom', ...args]); return { ok: true }; },
      async importPreview(...args) { calls.push(['importPreview', ...args]); return { ok: true, rows: [] }; },
      async importCommit(...args) { calls.push(['importCommit', ...args]); return { ok: true, masuk: 1 }; },
      async teacherTargets(...args) {
        calls.push(['teacherTargets', ...args]);
        return { ta: 12, bulan: '2027-01', rows: [] };
      },
      async saveTeacherTargets(...args) {
        calls.push(['saveTeacherTargets', ...args]);
        return { ok: true, jumlah: 1 };
      },
      async publicSettings() { return { token: '0044.jp.aabb', aktif: true }; },
      async savePublic(...args) { calls.push(['savePublic', ...args]); return { ok: true, token: '0044.jp.aabb', aktif: true }; }
    },
    calendarData: {
      async list(...args) { calls.push(['calendarList', ...args]); return { ta: 12, rows: [] }; },
      async document(...args) { documentCalls.push(args); return { ta: { nama: '2026/2027' } }; },
      async save(...args) { calls.push(['calendarSave', ...args]); return { ok: true, jumlah: 1 }; },
      async remove(...args) { calls.push(['calendarRemove', ...args]); return { ok: true, jumlah: 1 }; },
      async saveSettings(...args) { calls.push(['calendarSettings', ...args]); return { ok: true }; }
    },
    calendarDocuments: {
      printHtml(_data, query) { return `print:${query.orient || 'portrait'}`; },
      excelBuffer() { return Buffer.from('PK\x03\x04calendar'); },
      wordHtml() { return '<html>word</html>'; }
    },
    identity: {
      async recordTenantAudit(...args) { audits.push(args); }
    },
    dbm: { userRoleList: () => ['admin'], HARI_LABEL: ['Minggu', 'Senin'] },
    lib: { xlsxBuffer: () => Buffer.from('xlsx'), esc: value => String(value) },
    ipOf: () => '127.0.0.1',
    today: () => '2027-01-03'
  };
  mountScheduleRoutes(api);
  return {
    routes, calls, api, tenant, user, savedSettings, audits, documentCalls,
    setCanAccess: value => { canAccess = value; }
  };
}

test('schedule routes are explicitly PostgreSQL tenant routes and dispatch writes through the PG service', async () => {
  const { routes, calls, api, tenant, user } = setup();
  for (const route of routes.values()) {
    assert.equal(route.options?.postgresTenant, true);
  }
  const response = await routes.get('POST /api/jadwal/slot').fn(
    { body: { ta: 12, hari: 1 } }, {}, {}, {}
  );
  assert.equal(response.status, 200);
  assert.equal(calls[0][0], 'saveSlot');
  assert.equal(calls[0][1], tenant.id);
  assert.equal(calls[0][2], user);
  assert.deepEqual(calls[0][3], { ta: 12, hari: 1 });
  assert.equal(calls[0][4], '127.0.0.1');

  const moved = await routes.get('POST /api/jadwal/move').fn(
    { body: { id: 91, hari: 1, sesi: 2 } }, {}, {}, {}
  );
  assert.equal(moved.status, 200);
  assert.equal(calls[1][0], 'moveSlot');

  const duplicated = await routes.get('POST /api/jadwal/duplikat').fn(
    { body: { id: 91, hari: 1, sesi: 3 } }, {}, {}, {}
  );
  assert.equal(duplicated.status, 200);
  assert.equal(calls[2][0], 'duplicateSlot');
  assert.deepEqual(calls[2][3], { id: 91, hari: 1, sesi: 3 });
});

test('calendar routes use PostgreSQL services and enforce feature permissions', async () => {
  const { routes, calls, setCanAccess } = setup();
  for (const path of [
    'GET /api/kalender-akademik',
    'POST /api/kalender-akademik/save',
    'POST /api/kalender-akademik/delete',
    'POST /api/kalender-akademik/pengaturan'
  ]) {
    assert.equal(routes.get(path).options?.postgresTenant, true);
  }
  const list = await routes.get('GET /api/kalender-akademik').fn(
    {}, {}, { ta: '12', dari: '2027-01-01' }, {}
  );
  assert.equal(list.status, 200);
  assert.equal(calls.find(call => call[0] === 'calendarList')[1], 44);

  const saved = await routes.get('POST /api/kalender-akademik/save').fn(
    { body: { ta: 12, tanggal: '2027-01-04' } }, {}, {}, {}
  );
  assert.equal(saved.status, 200);
  assert.equal(calls.find(call => call[0] === 'calendarSave')[1], 44);

  setCanAccess(false);
  const forbidden = await routes.get('POST /api/kalender-akademik/delete').fn(
    { context: { scope: 'tenant', tenant: { id: 44, status: 'aktif', lifetime: 1 }, user: { id: 7 } } },
    {}, {}, {}
  );
  assert.equal(forbidden, undefined);
  assert.equal(calls.some(call => call[0] === 'calendarRemove'), false);
});

test('calendar print and office exports use PostgreSQL document data, auth, and audit', async () => {
  const { routes, documentCalls, audits, setCanAccess } = setup();
  const paths = [
    'GET /api/kalender-akademik/cetak',
    'GET /api/kalender-akademik/export',
    'GET /api/kalender-akademik/word'
  ];
  for (const path of paths) assert.equal(routes.get(path).options?.postgresTenant, true);

  const responseOf = () => ({
    status: 0, headers: {}, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; return body; }
  });
  const printResponse = responseOf();
  await routes.get(paths[0]).fn({}, printResponse, { ta: '12', orient: 'landscape' }, {});
  assert.equal(printResponse.status, 200);
  assert.equal(printResponse.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(printResponse.body, 'print:landscape');

  const excelResponse = responseOf();
  await routes.get(paths[1]).fn({}, excelResponse, { ta: '12' }, {});
  assert.equal(excelResponse.status, 200);
  assert.match(excelResponse.headers['Content-Type'], /spreadsheetml/);
  assert.equal(excelResponse.body.subarray(0, 2).toString(), 'PK');

  const wordResponse = responseOf();
  await routes.get(paths[2]).fn({}, wordResponse, { ta: '12' }, {});
  assert.equal(wordResponse.status, 200);
  assert.match(wordResponse.headers['Content-Type'], /application\/msword/);
  assert.equal(wordResponse.body, '<html>word</html>');
  assert.equal(documentCalls.length, 3);
  assert.ok(documentCalls.every(call => call[0] === 44));
  assert.deepEqual(audits.map(audit => audit[2]), ['CETAK', 'EXPORT', 'EXPORT']);

  setCanAccess(false);
  const denied = await routes.get(paths[0]).fn(
    { context: { scope: 'tenant', tenant: { id: 44, status: 'aktif', lifetime: 1 }, user: { id: 7 } } },
    responseOf(), {}, {}
  );
  assert.equal(denied, undefined);
  assert.equal(documentCalls.length, 3);
});

test('calendar document database errors fail closed without rendering or fallback', async () => {
  const { routes, api } = setup();
  let renderCalls = 0;
  api.calendarData.document = async () => { throw Object.assign(new Error('connection failed'), { code: 'ECONNREFUSED' }); };
  api.calendarDocuments.printHtml = () => { renderCalls++; return 'must not render'; };
  const response = await routes.get('GET /api/kalender-akademik/cetak').fn(
    {}, {}, { ta: '12' }, {}
  );
  assert.equal(response.status, 503);
  assert.match(response.body.error, /PostgreSQL/);
  assert.equal(renderCalls, 0);
});

test('write routes reject missing authorization and public exports require a valid prefixed tenant token', async () => {
  const { routes, calls } = setup();
  const denied = await routes.get('POST /api/jadwal/reset').fn(
    { body: { ta: 12 }, context: null }, {}, {}, {}
  );
  assert.equal(denied, undefined);
  assert.equal(calls.length, 0);

  const publicRoute = routes.get('GET /api/public/jadwal/:token');
  const valid = await publicRoute.fn(
    { __postgresPublicTenant: { id: 44 } }, {}, {}, { token: '0044.jp.aabb' }
  );
  assert.equal(valid.status, 200);
  assert.equal(valid.body.ok, true);

  const invalid = await publicRoute.fn(
    { __postgresPublicTenant: { id: 44 } }, {}, {}, { token: '0044.jp.wrong' }
  );
  assert.equal(invalid.status, 404);
});

test('schedule print design validates before saving and persists normalized PostgreSQL settings', async () => {
  const { routes, savedSettings, tenant, user } = setup();
  const invalid = await routes.get('POST /api/jadwal/desain').fn(
    { body: { judul: '  ', tampil: { kode: 0, nama: 0 } } }, {}, {}, {}
  );
  assert.equal(invalid.status, 400);
  assert.equal(savedSettings.length, 0);

  const response = await routes.get('POST /api/jadwal/desain').fn(
    { body: {
      judul: ' Jadwal Utama ', semester: 'Genap', tempat: 'Ciamis',
      pengawas_tampil: 0, kepala_nama: 'Kepala PG',
      tampil: { kode: 1, nama: 0, kolomJam: 999, kolomFont: 5 }
    } }, {}, {}, {}
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.desain.judul, 'Jadwal Utama');
  assert.equal(response.body.desain.kepala_nama, 'Kepala PG');
  assert.deepEqual(response.body.tampil, {
    kode: 1, nama: 0, guru: 1, ruang: 0, gabungan: 1, kolomJam: 200, kolomFont: 6
  });
  assert.equal(savedSettings.length, 1);
  assert.equal(savedSettings[0][0], tenant.id);
  assert.equal(savedSettings[0][1], user);
  assert.equal(savedSettings[0][2].jadwal_judul, 'Jadwal Utama');
});

test('teacher target routes are PostgreSQL tenant routes and read/write through the schedule service', async () => {
  const { routes, calls, tenant, user } = setup();
  const read = await routes.get('GET /api/jadwal/guru-target').fn(
    { query: { ta: '12', bulan: '2027-01' } }, {}, { ta: '12', bulan: '2027-01' }
  );
  assert.equal(read.status, 200);
  assert.equal(read.body.ta, 12);
  assert.deepEqual(calls[0], ['teacherTargets', tenant.id, '12', '2027-01']);

  const write = await routes.get('POST /api/jadwal/guru-target').fn(
    { body: { ta: 12, bulan: '2027-01', items: [{ guru_id: 31, target_minggu: 5 }] } }, {}, {}, {}
  );
  assert.equal(write.status, 200);
  assert.equal(write.body.jumlah, 1);
  assert.equal(write.body.pesan, 'Target jam mengajar 1 guru disimpan.');
  assert.equal(calls[1][0], 'saveTeacherTargets');
  assert.equal(calls[1][1], tenant.id);
  assert.equal(calls[1][2], user);
  assert.equal(calls[1][4], '127.0.0.1');
  assert.deepEqual(calls[2], ['teacherTargets', tenant.id, 12, '2027-01']);
});
