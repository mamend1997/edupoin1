'use strict';

module.exports = function mountPostgresNotificationRoutes(api) {
  const { get, json, fail, contextOf, controlPlane } = api;
  if (!controlPlane || typeof controlPlane.pengumumanList !== 'function') {
    throw new TypeError('Service notifikasi PostgreSQL belum dipasang.');
  }

  get('/api/notifikasi', async (req, res) => {
    const context = contextOf(req);
    if (!context || !context.user || context.scope !== 'tenant') {
      return fail(res, 401, 'Sesi sekolah berakhir. Silakan masuk kembali.');
    }

    try {
      const rows = await controlPlane.pengumumanList({ aktifOnly: true });
      return json(res, 200, { ok: true, rows });
    } catch (error) {
      if (error && error.code) {
        console.error('[notifications-postgres] request failed:', error.code);
        return fail(res, 503, 'Notifikasi sementara tidak tersedia.');
      }
      throw error;
    }
  }, { postgresTenant: true });
};
