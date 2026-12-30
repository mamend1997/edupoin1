'use strict';

module.exports = function mount({ get, json, fail, guardSuper, postgres }) {
  get('/api/super/postgres/health', async (req, res) => {
    if (!guardSuper(req, res)) return;
    if (!postgres) return fail(res, 503, 'DATABASE_URL belum diatur pada server.');

    try {
      const state = await postgres.transaction(async () => {
        const probe = await postgres.query('SELECT 1::integer AS ok');
        const template = await postgres.query(
          "SELECT COUNT(*)::integer AS tables FROM pg_catalog.pg_tables WHERE schemaname='tenant_template'"
        );
        return {
          connected: Number(probe.rows[0] && probe.rows[0].ok) === 1,
          tenant_template_tables: Number(template.rows[0] && template.rows[0].tables) || 0
        };
      });
      json(res, state.connected ? 200 : 503, {
        ok: state.connected,
        connected: state.connected,
        tenant_template_ready: state.tenant_template_tables > 0,
        tenant_template_tables: state.tenant_template_tables
      });
    } catch (error) {
      console.error('[postgres-health] query failed:', error.code || 'unknown');
      fail(res, 503, 'PostgreSQL belum dapat digunakan.');
    }
  }, { saas: true });
};
