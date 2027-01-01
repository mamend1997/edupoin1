import assert from 'node:assert/strict';
import test from 'node:test';
import mountSuperTenantRoutes from '../postgres-super-tenant-routes.js';

function setup({ tenant = true, admin = true, queryError = null, authorized = true } = {}) {
  const routes = new Map();
  const calls = [];
  const targetTenant = { id: 44, kode: '0044', nama: 'Sekolah PG' };
  const adminUser = { id: 7, nama: 'Admin Tenant', role: 'admin', aktif: 1 };
  const api = {
    post: (path, handler) => routes.set(`POST ${path}`, handler),
    json: (_res, status, body) => ({ status, body }),
    fail: (_res, status, error) => ({ status, body: { ok: false, error } }),
    readBody: async req => req.body || {},
    guardSuper: async () => authorized,
    contextOf: () => ({ user: { nama: 'Super Admin PG' } }),
    identity: {
      async tenantById(id) {
        calls.push(['tenantById', id]);
        return tenant ? targetTenant : null;
      },
      async recordAudit(...args) { calls.push(['audit', ...args]); }
    },
    postgres: {
      schemaForTenantId: id => `tenant_${id}`,
      async withSchema(schema, callback) {
        calls.push(['schema', schema]);
        return callback();
      },
      async query(sql) {
        calls.push(['query', sql]);
        if (queryError) throw queryError;
        return { rows: admin ? [adminUser] : [] };
      }
    },
    async createPostgresTenantSession(res, user, req, tenantRow) {
      calls.push(['session', user.id, req.headers['user-agent'], tenantRow.id]);
    },
    ipOf: () => '127.0.0.1'
  };
  mountSuperTenantRoutes(api);
  return { routes, calls };
}

test('Login as Tenant resolves the PostgreSQL tenant admin, session, and platform audit', async () => {
  const { routes, calls } = setup();
  const response = await routes.get('POST /api/super/sekolah/impersonate')(
    { body: { id: 44 }, headers: { 'user-agent': 'test-agent' } }, {}
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.deepEqual(calls[0], ['tenantById', 44]);
  assert.deepEqual(calls[1], ['schema', 'tenant_44']);
  assert.match(calls[2][1], /role='admin' AND aktif=1/);
  assert.deepEqual(calls[3], ['session', 7, 'test-agent', 44]);
  assert.deepEqual(calls[4], [
    'audit', 'Super Admin PG', 'LOGIN AS TENANT', 'sekolah',
    'Masuk sebagai admin Sekolah PG (0044)', '127.0.0.1'
  ]);
});

test('Login as Tenant refuses missing tenants and inactive or absent admins', async () => {
  const missing = setup({ tenant: false });
  const notFound = await missing.routes.get('POST /api/super/sekolah/impersonate')(
    { body: { id: 44 } }, {}
  );
  assert.equal(notFound.status, 404);
  assert.equal(missing.calls.some(call => call[0] === 'session'), false);

  const noAdmin = setup({ admin: false });
  const rejected = await noAdmin.routes.get('POST /api/super/sekolah/impersonate')(
    { body: { id: 44 } }, {}
  );
  assert.equal(rejected.status, 400);
  assert.equal(noAdmin.calls.some(call => call[0] === 'session'), false);
});

test('Login as Tenant keeps Super Admin authorization and fails closed on PostgreSQL errors', async () => {
  const denied = setup({ authorized: false });
  const deniedResult = await denied.routes.get('POST /api/super/sekolah/impersonate')(
    { body: { id: 44 } }, {}
  );
  assert.equal(deniedResult, undefined);
  assert.equal(denied.calls.length, 0);

  const unavailable = setup({ queryError: Object.assign(new Error('database unavailable'), { code: '08006' }) });
  const failed = await unavailable.routes.get('POST /api/super/sekolah/impersonate')(
    { body: { id: 44 } }, {}
  );
  assert.equal(failed.status, 503);
  assert.equal(unavailable.calls.some(call => call[0] === 'session'), false);
});
