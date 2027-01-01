import assert from 'node:assert/strict';
import test from 'node:test';
import mountPostgresBkRoutes from '../postgres-bk-routes.js';

test('PostgreSQL BK routes mark every route tenant-scoped and public routes use resolved tenant', async () => {
  const routes = [];
  const get = (path, fn, opt) => routes.push({ method: 'GET', path, fn, opt });
  const post = (path, fn, opt) => routes.push({ method: 'POST', path, fn, opt });
  const del = (path, fn, opt) => routes.push({ method: 'DELETE', path, fn, opt });
  const tenant = { id: 88, nama: 'SMK PG', kode: '1088' };
  const user = { id: 7, nama: 'Guru BK', role: 'guru_bk' };
  const contextOf = req => req.__ctx;
  let lastFail = null;
  const bkData = {
    async aduanRowsForOwner(tenantId, owner, filters, id) {
      return owner.id === 7 && (Number(id) === 0 || Number(id) === 41)
        ? [{ id: 41, guru_id: owner.id, nama_siswa: 'Siswa Uji', kelas_nama: 'X RPL',
          created_at: '2027-01-01 08:00:00', status: 'baru', jenis: 'Perundungan',
          lokasi: 'Kelas', kronologi: 'Laporan uji', pelaku: 'Anonim', kontak: '',
          tanggapan: '', tanggapan_oleh: '', tanggapan_at: '' }] : [];
    },
    async settings() { return { sekolah_nama: 'SMK PG', print_tempat: 'Cikoneng' }; },
    async aduanPublicResolve(tenantId, token) {
      return tenantId === 88 && token === '1088.aduan.valid'
        ? { id: 7, nama: 'Guru BK' } : null;
    },
    async publicStudentSearch(tenantId, q) {
      return tenantId === 88 && q === 'Nan' ? [{ id: 31, nama: 'Nanda', kelas_nama: 'X RPL' }] : [];
    },
    async aduanSubmit(tenantId, token, body) {
      return { ok: true, tenantId, token, nama: body.nama };
    },
    async asesmenList() {
      return [{ kode: 'akpd', nama: 'AKPD', jumlah_soal: 3, jumlah_hasil: 2 }];
    },
    async asesmenSoal() {
      return { instrumen: { kode: 'akpd', nama: 'AKPD' }, rows: [] };
    },
    async asesmenClasses() { return [{ id: 11, nama: 'X RPL' }]; },
    async asesmenHasil() { return { instrument: { kode: 'akpd' }, rows: [] }; }
  };
  let maintenance = false;
  const controlPlane = {
    async settings() { return maintenance ? { maintenance_aktif: '1' } : {}; },
    async tenantFeatureAllowed() { return true; },
    async tenantCan() { return true; }
  };
  mountPostgresBkRoutes({
    get, post, del,
    contextOf, bkData, controlPlane,
    dbm: {
      userRoleList: account => [account.role],
      ASESMEN_KATEGORI: {
        akpd: [{ key: 'belajar', label: 'Bidang Belajar' }]
      }
    },
    identity: { async recordTenantAudit() {} },
    postgres: {
      schemaForTenantId: id => `tenant_${id}`,
      withSchema: (_schema, fn) => fn(),
      query: async () => ({ rows: [{ aduan_token: '1088.aduan.valid' }] })
    },
    appBaseUrl: () => 'https://example.test',
    ipOf: () => '127.0.0.1',
    readBody: async req => req.body || {},
    json: (_res, status, body) => { assert.equal(status, 200); return body; },
    fail: (_res, status, message) => {
      lastFail = { error: true, status, message };
      return lastFail;
    },
    lib: null, sendFile: null,
    printdoc: { page: ({ body }) => `<html>${body}</html>` },
    doc: { wordPage: ({ body }) => `<word>${body}</word>` }
  });

  assert.ok(routes.length >= 25);
  assert.ok(routes.every(route => route.opt && route.opt.postgresTenant === true));
  const publicSearch = routes.find(route =>
    route.method === 'GET' && route.path === '/api/public/aduan/:token/siswa');
  assert.ok(publicSearch);

  let result = await publicSearch.fn({
    __postgresPublicTenant: tenant,
    __ctx: { scope: 'tenant', tenant, user }
  }, {}, { q: 'Nan' }, { token: '1088.aduan.valid' });
  assert.equal(result.rows[0].nama, 'Nanda');

  const publicSubmit = routes.find(route =>
    route.method === 'POST' && route.path === '/api/public/aduan/:token');
  result = await publicSubmit.fn({
    __postgresPublicTenant: tenant,
    body: { siswa_id: 31, tanggal_lahir: '2010-05-10', nama: 'Nanda' }
  }, {}, {}, { token: '1088.aduan.valid' });
  assert.equal(result.tenantId, 88);
  assert.equal(result.token, '1088.aduan.valid');

  const documentResponse = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(html) { this.html = html; return html; }
  };
  const reportPrint = routes.find(route => route.path === '/api/aduan/cetak');
  await reportPrint.fn({
    __ctx: { scope: 'tenant', tenant, user }
  }, documentResponse, { status: 'baru', q: 'siswa' });
  assert.match(documentResponse.html, /Rekapitulasi Aduan/);
  assert.match(documentResponse.html, /Siswa Uji/);
  const reportWordResponse = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(html) { this.html = html; return html; }
  };
  const reportWord = routes.find(route => route.path === '/api/aduan/word');
  await reportWord.fn({
    __ctx: { scope: 'tenant', tenant, user }
  }, reportWordResponse, {});
  assert.equal(reportWordResponse.status, 200);
  assert.equal(reportWordResponse.headers['Content-Type'], 'application/msword; charset=utf-8');
  assert.match(reportWordResponse.html, /Siswa Uji/);

  const ownerPrint = routes.find(route => route.path === '/api/aduan/:id/cetak');
  result = await ownerPrint.fn({
    __ctx: { scope: 'tenant', tenant, user }
  }, documentResponse, {}, { id: '41' });
  assert.match(documentResponse.html, /Siswa Uji/);
  assert.equal(documentResponse.status, 200);

  const nonOwnerResponse = {
    writeHead(status) { this.status = status; },
    end(html) { this.html = html; return html; }
  };
  const nonOwner = routes.find(route => route.path === '/api/aduan/:id/word');
  result = await nonOwner.fn({
    __ctx: { scope: 'tenant', tenant, user: { ...user, id: 8 } }
  }, nonOwnerResponse, {}, { id: '41' });
  assert.equal(result.status, 404);
  assert.equal(nonOwnerResponse.html, undefined);
  for (const path of ['/api/aduan/cetak', '/api/aduan/word',
    '/api/aduan/:id/cetak', '/api/aduan/:id/word']) {
    assert.ok(routes.some(route => route.path === path && route.opt.postgresTenant === true));
  }

  const absent = await publicSubmit.fn({
    __postgresPublicTenant: null
  }, {}, {}, { token: '9999.aduan.invalid' });
  assert.equal(absent.error, true);
  assert.equal(absent.status, 404);

  const assessmentList = routes.find(route => route.method === 'GET' && route.path === '/api/asesmen');
  const listed = await assessmentList.fn({
    __ctx: { scope: 'tenant', tenant, user }
  }, {}, {});
  assert.equal(listed.rows[0].jumlah_soal, 3);
  assert.equal(listed.kategori.akpd[0].key, 'belajar');

  const assessmentResults = routes.find(route =>
    route.method === 'GET' && route.path === '/api/asesmen/hasil');
  const results = await assessmentResults.fn({
    __ctx: { scope: 'tenant', tenant, user }
  }, {}, { kode: 'akpd' });
  assert.equal(results.kelas[0].nama, 'X RPL');
  assert.equal(results.kategori[0].key, 'belajar');

  const importPreview = routes.find(route =>
    route.method === 'POST' && route.path === '/api/asesmen/import/preview');
  const csv = 'NO,PERNYATAAN,KATEGORI,INDIKATOR\n1,"Saya belajar tekun",belajar,Disiplin';
  const preview = await importPreview.fn({
    __ctx: { scope: 'tenant', tenant, user },
    body: { kode: 'akpd', filename: 'bank.csv', base64: Buffer.from(csv).toString('base64') }
  }, {}, {}, {});
  assert.equal(preview.rows[0].kategori, 'belajar');
  assert.equal(preview.siap, 1);
  for (const path of [
    '/api/asesmen/template.xlsx', '/api/asesmen/cetak',
    '/api/bk/layanan/cetak', '/api/bk/layanan/word',
    '/api/bk/layanan/:id/cetak', '/api/bk/layanan/:id/word'
  ]) {
    assert.ok(routes.some(route => route.path === path), `registered ${path}`);
  }
  maintenance = true;
  const blocked = await assessmentList.fn({
    __ctx: { scope: 'tenant', tenant, user }
  }, {}, {});
  assert.equal(blocked, undefined);
  assert.equal(lastFail.status, 503);
});
