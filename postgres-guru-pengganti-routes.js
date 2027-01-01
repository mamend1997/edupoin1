'use strict';

const substitutionModule = require('./postgres-guru-pengganti-data');

module.exports = function mountPostgresGuruPenggantiRoutes(api) {
  const { get, post, json, fail, readBody, ipOf } = api;
  const postgres = api.postgres;
  const attendance = api.attendanceData;
  const substitution = api.substitutionData
    || substitutionModule.createPostgresGuruPenggantiData(postgres, attendance);
  const authorize = api.authorized;
  const audit = api.auditTenant;
  if (typeof get !== 'function' || typeof post !== 'function' || typeof json !== 'function'
    || typeof fail !== 'function' || typeof readBody !== 'function' || !postgres
    || !attendance || typeof authorize !== 'function' || typeof audit !== 'function') {
    throw new TypeError('Wiring rute guru pengganti PostgreSQL tidak lengkap.');
  }

  const option = Object.freeze({ postgresTenant: true });
  const registerGet = (path, handler) => get(path, handler, option);
  const registerPost = (path, handler) => post(path, handler, option);

  async function contextFor(req, res, action) {
    const context = await authorize(req, res, [{ feature: 'guru_pengganti', action }]);
    if (!context) return null;
    if (!context.user || !context.tenant || context.scope !== 'tenant') {
      fail(res, 401, 'Sesi tenant PostgreSQL tidak valid.');
      return null;
    }
    const expected = postgres.schemaForTenantId(Number(context.tenant.id));
    if (context.schema && context.schema !== expected) {
      fail(res, 503, 'Schema tenant PostgreSQL tidak sesuai dengan identitas tenant.');
      return null;
    }
    return { ...context, schema: expected };
  }

  function sendError(res, error) {
    const status = Number(error && error.statusCode);
    if (status >= 400 && status < 500) return fail(res, status, error.message || 'Permintaan tidak valid.', {
      ...(error && error.lewat ? { lewat: true } : {})
    });
    if (error && error.code) {
      console.error('[guru-pengganti-postgres] request failed:', error.code);
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    console.error('[guru-pengganti-postgres] request failed:', error && error.message || error);
    return fail(res, 500, 'Guru pengganti tidak dapat diproses.');
  }

  const inTenant = (context, fn) => substitution.inTenant(context.tenant.id, fn);
  const auditTenant = (tenantId, user, action, module, description, ip) =>
    audit(tenantId, user, action, module, description, ip);

  registerGet('/api/guru-pengganti', async (req, res, query) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      const result = await inTenant(context, () =>
        substitution.overview(context.tenant.id, query || {}, context.user));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/guru-pengganti/kandidat', async (req, res, query) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      const result = await inTenant(context, () => substitution.candidates(context.tenant.id, query || {}));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/guru-pengganti/riwayat/detail', async (req, res, query) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      const result = await inTenant(context, () =>
        substitution.historyDetail(context.user, query && query.id));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/guru-pengganti/tunjuk', async (req, res) => {
    const context = await contextFor(req, res, 'write');
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => substitution.assign(
        context.tenant.id, context.user, body || {}, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/guru-pengganti/riwayat/hapus', async (req, res) => {
    const context = await contextFor(req, res, 'write');
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => substitution.deleteHistory(
        context.tenant.id, context.user, body || {}, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/guru-pengganti/batal', async (req, res) => {
    const context = await contextFor(req, res, 'write');
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => substitution.cancelAssignment(
        context.tenant.id, context.user, body && body.id, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });
};
