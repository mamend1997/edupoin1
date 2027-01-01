'use strict';

module.exports = function mountPostgresSuperTenantRoutes(api) {
  const {
    post, json, fail, readBody, guardSuper, contextOf, identity, postgres,
    createPostgresTenantSession, ipOf
  } = api;

  if (!identity || typeof identity.tenantById !== 'function'
    || typeof identity.recordAudit !== 'function'
    || !postgres || typeof postgres.withSchema !== 'function'
    || typeof createPostgresTenantSession !== 'function') {
    throw new TypeError('Service Login as Tenant PostgreSQL belum lengkap.');
  }

  post('/api/super/sekolah/impersonate', async (req, res) => {
    if (!await guardSuper(req, res)) return;
    const body = await readBody(req);
    const tenantId = Number(body && body.id);
    if (!Number.isSafeInteger(tenantId) || tenantId < 1) {
      return fail(res, 400, 'Sekolah tidak ditemukan.');
    }

    try {
      const tenant = await identity.tenantById(tenantId);
      if (!tenant) return fail(res, 404, 'Sekolah tidak ditemukan.');
      const schema = postgres.schemaForTenantId(tenant.id);
      const result = await postgres.withSchema(schema, () => postgres.query(
        `SELECT * FROM users WHERE role='admin' AND aktif=1 ORDER BY id LIMIT 1`
      ));
      const user = result.rows[0];
      if (!user) return fail(res, 400, 'Akun admin sekolah tidak ditemukan atau tidak aktif.');

      await createPostgresTenantSession(res, user, req, tenant);
      const context = contextOf(req);
      await identity.recordAudit(
        context && context.user && context.user.nama || 'Super Admin',
        'LOGIN AS TENANT', 'sekolah',
        `Masuk sebagai admin ${tenant.nama} (${tenant.kode})`, ipOf(req)
      );
      return json(res, 200, {
        ok: true, pesan: `Masuk sebagai admin ${tenant.nama}.`
      });
    } catch (error) {
      if (error && error.code) {
        console.error('[postgres-super-tenant] impersonation failed:', error.code);
        return fail(res, 503, 'Sesi tenant PostgreSQL gagal dibuat.');
      }
      console.error('[postgres-super-tenant] impersonation failed:', error && error.message);
      return fail(res, 500, 'Sesi tenant PostgreSQL gagal dibuat.');
    }
  });
};
