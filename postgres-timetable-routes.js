'use strict';

module.exports = function mountPostgresTimetableRoutes(api) {
  const { get, post, json, fail, readBody, ipOf } = api;
  const service = api.timetableData;
  const authorize = api.authorized;
  if (typeof get !== 'function' || typeof post !== 'function' || typeof json !== 'function'
    || typeof fail !== 'function' || typeof readBody !== 'function' || !service
    || typeof authorize !== 'function') {
    throw new TypeError('Wiring rute AI timetable PostgreSQL tidak lengkap.');
  }

  const option = Object.freeze({ postgresTenant: true });
  const registerGet = (path, handler) => get(path, handler, option);
  const registerPost = (path, handler) => post(path, handler, option);

  async function contextFor(req, res, action) {
    const context = await authorize(req, res, [{ feature: 'jadwal', action }]);
    if (!context) return null;
    if (!context.user || !context.tenant || context.scope !== 'tenant') {
      fail(res, 401, 'Sesi tenant PostgreSQL tidak valid.');
      return null;
    }
    return context;
  }

  function sendError(res, error) {
    const status = Number(error && error.statusCode);
    if (status >= 400 && status < 500) {
      return fail(res, status, error.message || 'Permintaan tidak valid.', {
        ...(error && error.konflik ? { konflik: error.konflik } : {}),
        ...(error && error.jenis ? { jenis: error.jenis } : {}),
        ...(error && error.ringkasan ? { ringkasan: error.ringkasan } : {})
      });
    }
    if (error && error.code) {
      console.error('[timetable-postgres] request failed:', error.code);
      return fail(res, 503, 'Database sekolah PostgreSQL sementara tidak tersedia.');
    }
    console.error('[timetable-postgres] request failed:', error && error.message || error);
    return fail(res, 500, 'AI timetable tidak dapat diproses.');
  }

  registerGet('/api/jadwal/ai/konfigurasi', async (req, res, query) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      return json(res, 200, await service.configuration(context.tenant.id, query || {}));
    } catch (error) { return sendError(res, error); }
  });

  registerGet('/api/jadwal/ai/terakhir', async (req, res) => {
    const context = await contextFor(req, res, 'view');
    if (!context) return;
    try {
      return json(res, 200, await service.last(context.tenant.id));
    } catch (error) { return sendError(res, error); }
  });

  const postRoute = (path, action, method) => registerPost(path, async (req, res) => {
    const context = await contextFor(req, res, action);
    if (!context) return;
    try {
      const body = (await readBody(req)) || {};
      const result = await method(context, body, req.query || {}, ipOf(req));
      return json(res, 200, result);
    } catch (error) { return sendError(res, error); }
  });

  postRoute('/api/jadwal/ai/konfigurasi', 'write', (context, body, _query, ip) =>
    service.saveConfig(context.tenant.id, context.user, body, ip));
  postRoute('/api/jadwal/ai/guru', 'write', (context, body, _query, ip) =>
    service.saveTeachers(context.tenant.id, context.user, body, ip));
  postRoute('/api/jadwal/ai/beban', 'write', (context, body, _query, ip) =>
    service.saveLoads(context.tenant.id, context.user, body, ip));
  postRoute('/api/jadwal/ai/beban/sinkron', 'write', (context, body, _query, ip) =>
    service.synchronizeLoads(context.tenant.id, context.user, body, ip));
  postRoute('/api/jadwal/ai/ruang', 'write', (context, body, _query, ip) =>
    service.saveRoom(context.tenant.id, context.user, body, ip));
  postRoute('/api/jadwal/ai/ruang/hapus', 'write', (context, body, _query, ip) =>
    service.deleteRoom(context.tenant.id, context.user, body.id, ip));
  postRoute('/api/jadwal/ai/generate', 'view', (context, body, query, ip) =>
    service.generatePreview(context.tenant.id, context.user, query, body, ip));
  postRoute('/api/jadwal/ai/apply', 'write', (context, body, query, ip) =>
    service.apply(context.tenant.id, context.user, query, body, ip));
};
