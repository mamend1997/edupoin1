'use strict';

const tukarModule = require('./postgres-tukar-data');

module.exports = function mountPostgresTukarRoutes(api) {
  const { get, post, json, fail, readBody, ipOf } = api;
  const postgres = api.postgres;
  const attendance = api.attendanceData;
  const tukar = api.tukarData || tukarModule.createPostgresTukarData(postgres, attendance);
  const authorize = api.authorized;
  const audit = api.auditTenant;
  if (typeof get !== 'function' || typeof post !== 'function' || typeof json !== 'function'
    || typeof fail !== 'function' || typeof readBody !== 'function' || !postgres
    || !attendance || typeof authorize !== 'function' || typeof audit !== 'function') {
    throw new TypeError('Wiring rute tukar jadwal PostgreSQL tidak lengkap.');
  }

  const option = Object.freeze({ postgresTenant: true });
  const registerGet = (path, handler) => get(path, handler, option);
  const registerPost = (path, handler) => post(path, handler, option);
  const rolesOf = user => attendance.parseRoles(user || {});
  const officeRoles = ['admin', 'kepala_sekolah', 'wakasek_kurikulum'];

  async function contextFor(req, res, requirements) {
    const context = await authorize(req, res, requirements);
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
    if (status >= 400 && status < 500) return fail(res, status, error.message || 'Permintaan tidak valid.');
    if (error && error.code) {
      console.error('[tukar-jadwal-postgres] request failed:', error.code);
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    console.error('[tukar-jadwal-postgres] request failed:', error && error.message || error);
    return fail(res, 500, 'Pertukaran jadwal tidak dapat diproses.');
  }

  const auditTenant = (tenantId, user, action, module, description, ip) =>
    audit(tenantId, user, action, module, description, ip);
  const inTenant = (context, fn) => tukar.inTenant(context.tenant.id, fn);

  registerGet('/api/tukar-jadwal/kandidat', async (req, res, query) => {
    const context = await contextFor(req, res, [{ feature: 'absensi_guru', action: 'view' }]);
    if (!context) return;
    try {
      const result = await inTenant(context, () => tukar.candidate(context.tenant.id, context.user, query || {}));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/tukar-jadwal', async (req, res) => {
    const context = await contextFor(req, res, [{ feature: 'absensi_guru', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => tukar.create(
        context.tenant.id, context.user, body || {}, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/tukar-jadwal', async (req, res) => {
    const context = await contextFor(req, res, [{ feature: 'absensi_guru', action: 'view' }]);
    if (!context) return;
    try {
      const result = await inTenant(context, () => tukar.list(context.user.id));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/tukar-jadwal/putus', async (req, res) => {
    const context = await contextFor(req, res, [{ feature: 'absensi_guru', action: 'write' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => tukar.requestDecision(
        context.tenant.id, context.user, body || {}, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/tukar-jadwal/pembatalan/masuk', async (req, res) => {
    const context = await contextFor(req, res, [{ feature: 'guru_pengganti', action: 'view' }]);
    if (!context) return;
    if (!rolesOf(context.user).some(role => officeRoles.includes(role))) {
      return json(res, 200, { ok: true, permintaan: [] });
    }
    try {
      const result = await inTenant(context, () => tukar.pendingCancellation(context.tenant.id));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/tukar-jadwal/pembatalan', async (req, res) => {
    const context = await contextFor(req, res, [{ feature: 'absensi_guru', action: 'view' }]);
    if (!context) return;
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => tukar.requestCancellation(
        context.tenant.id, context.user, body && body.id, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerPost('/api/tukar-jadwal/pembatalan/putus', async (req, res) => {
    const context = await contextFor(req, res, [{ feature: 'guru_pengganti', action: 'write' }]);
    if (!context) return;
    if (!rolesOf(context.user).some(role => officeRoles.includes(role))) {
      return fail(res, 403, 'Hanya Admin, Kepala Sekolah, atau Wakasek Kurikulum yang dapat memutus permintaan pembatalan.');
    }
    try {
      const body = await readBody(req);
      const result = await inTenant(context, () => tukar.decideCancellation(
        context.tenant.id, context.user, body || {}, ipOf(req), auditTenant
      ));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });
};
