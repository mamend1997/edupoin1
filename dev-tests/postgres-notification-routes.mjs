import assert from 'node:assert/strict';
import test from 'node:test';
import mountPostgresNotificationRoutes from '../postgres-notification-routes.js';

function setup({ context, announcements, error } = {}) {
  const routes = new Map();
  const calls = [];
  const api = {
    get(path, fn, options) {
      routes.set(path, { fn, options });
    },
    json: (_res, status, body) => ({ status, body }),
    fail: (_res, status, message) => ({ status, body: { ok: false, error: message } }),
    contextOf: () => context === undefined
      ? { scope: 'tenant', tenant: { id: 44 }, user: { id: 7 } }
      : context,
    controlPlane: {
      async pengumumanList(options) {
        calls.push(options);
        if (error) throw error;
        return announcements || [];
      }
    }
  };
  mountPostgresNotificationRoutes(api);
  return { routes, calls };
}

test('notifications route is PostgreSQL tenant-only and returns active platform announcements', async () => {
  const rows = [{ id: 3, judul: 'Pengumuman' }];
  const { routes, calls } = setup({ announcements: rows });
  const route = routes.get('/api/notifikasi');

  assert.deepEqual(route.options, { postgresTenant: true });
  assert.deepEqual(await route.fn({}, {}), {
    status: 200,
    body: { ok: true, rows }
  });
  assert.deepEqual(calls, [{ aktifOnly: true }]);
});

test('notifications route rejects missing and non-tenant sessions before querying PostgreSQL', async () => {
  for (const context of [null, { scope: 'super', user: { id: 1 } }, { scope: 'tenant' }]) {
    const { routes, calls } = setup({ context });
    const response = await routes.get('/api/notifikasi').fn({}, {});
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  }
});

test('notifications route fails closed when PostgreSQL is unavailable', async () => {
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const { routes } = setup({ error: Object.assign(new Error('connection refused'), { code: '08006' }) });
    const response = await routes.get('/api/notifikasi').fn({}, {});
    assert.equal(response.status, 503);
    assert.match(response.body.error, /Notifikasi sementara tidak tersedia/);
    assert.deepEqual(logged, [['[notifications-postgres] request failed:', '08006']]);
  } finally {
    console.error = originalError;
  }
});
