'use strict';

const monitorModule = require('./postgres-monitor-data');

module.exports = function mountPostgresMonitorRoutes(api) {
  const { get, post, json, fail, readBody, ipOf } = api;
  const postgres = api.postgres;
  const attendance = api.attendanceData;
  const monitor = api.monitorData || monitorModule.createPostgresMonitorData(postgres, attendance);
  const authorize = api.authorized;
  const audit = api.auditTenant;
  if (typeof get !== 'function' || typeof post !== 'function' || typeof json !== 'function'
    || typeof fail !== 'function' || typeof readBody !== 'function' || !postgres
    || !attendance || typeof authorize !== 'function' || typeof audit !== 'function') {
    throw new TypeError('Wiring rute Monitoring KBM PostgreSQL tidak lengkap.');
  }

  const option = Object.freeze({ postgresTenant: true });
  const registerGet = (path, handler) => get(path, handler, option);
  const registerPost = (path, handler) => post(path, handler, option);
  const rolesOf = user => attendance.parseRoles(user || {});

  async function contextFor(req, res, action) {
    const context = await authorize(req, res, [{ feature: 'monitor_kbm', action }]);
    if (!context) return null;
    if (!context.user || !context.tenant || context.scope !== 'tenant') {
      fail(res, 401, 'Sesi tenant PostgreSQL tidak valid.');
      return null;
    }
    if (!postgres.schemaForTenantId || !postgres.withSchema) {
      fail(res, 503, 'Database tenant PostgreSQL tidak tersedia.');
      return null;
    }
    const expectedSchema = postgres.schemaForTenantId(Number(context.tenant.id));
    if (context.schema && context.schema !== expectedSchema) {
      fail(res, 503, 'Schema tenant PostgreSQL tidak sesuai dengan identitas tenant.');
      return null;
    }
    return { ...context, schema: expectedSchema };
  }

  function sendError(res, error) {
    const status = Number(error && error.statusCode);
    if (status >= 400 && status < 500) return fail(res, status, error.message || 'Permintaan tidak valid.');
    if (error && error.code) {
      console.error('[monitor-kbm-postgres] request failed:', error.code);
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    console.error('[monitor-kbm-postgres] request failed:', error && error.message || error);
    return fail(res, 500, 'Monitoring KBM tidak dapat diproses.');
  }

  registerGet('/api/monitor-kbm', async (req, res, query) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      const result = await monitor.monitor(context.tenant.id, query || {}, context.user);
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/monitor-kbm/pratinjau', async (req, res, query) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      const result = await monitor.preview(context.tenant.id, query || {});
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  async function disable(req, res, body, mass) {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    if (!rolesOf(context.user).some(role => ['admin', 'kepala_sekolah', 'wakasek_kurikulum'].includes(role))) {
      return fail(res, 403, 'Hanya Admin, Kepala Sekolah, atau Wakasek Kurikulum yang dapat menonaktifkan KBM.');
    }
    try {
      const result = await monitor.inTenant(context.tenant.id, () =>
        monitor.disable(context.tenant.id, context.user, body || {}, ipOf(req), mass,
          (tenantId, user, action, module, description, ip) =>
            audit(tenantId, user, action, module, description, ip)));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  }

  registerPost('/api/monitor-kbm/nonaktif', async (req, res) => {
    try { return await disable(req, res, await readBody(req), false); }
    catch (error) { return sendError(res, error); }
  });

  registerPost('/api/monitor-kbm/nonaktif-masal', async (req, res) => {
    try { return await disable(req, res, await readBody(req), true); }
    catch (error) { return sendError(res, error); }
  });
};
