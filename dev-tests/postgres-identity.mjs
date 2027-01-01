import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import identityModule from '../postgres-identity.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = await fs.readFile(path.join(root, 'migrations', 'postgres', '000-schema.sql'), 'utf8');

function createPool(engine) {
  const client = {
    query: (text, values) => engine.query(text, values),
    release() {}
  };
  return {
    query: (text, values) => engine.query(text, values),
    async connect() { return client; },
    async end() { await engine.close(); }
  };
}

test('PostgreSQL identity store resolves tenant/admin/users and scopes tenant users', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const identity = identityModule.createPostgresIdentityStore(postgres, {
    now: () => '2026-12-31 10:00:00'
  });

  try {
    await postgres.query(
      `INSERT INTO tenants(id,kode,nama,slug,custom_domain,db_file,status)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [401, '1525', 'SMK Contoh', 'smk-contoh', 'sekolah.example.test', 'data/sekolah/1525.sqlite', 'aktif']
    );
    await postgres.query(
      `INSERT INTO saas_admins(id,nama,username,email,pass_hash,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [31, 'Admin Platform', 'super', 'admin@example.test', 'hash', 1]
    );
    await postgres.createTenantSchema(401);
    await postgres.createTenantSchema(402);
    await postgres.withSchema('tenant_401', () => postgres.query(
      `INSERT INTO users(id,nama,username,pass_hash,role,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [17, 'Guru Sekolah', 'guru', 'hash-guru', 'guru', 1]
    ));
    await postgres.withSchema('tenant_402', () => postgres.query(
      `INSERT INTO users(id,nama,username,pass_hash,role,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [17, 'Guru Tenant Lain', 'guru', 'hash-lain', 'guru', 1]
    ));
    await postgres.query(
      'INSERT INTO saas_settings(key,value) VALUES($1,$2)',
      ['maintenance', '0']
    );

    assert.equal((await identity.tenantByKode('1525')).id, 401);
    assert.equal((await identity.tenantById(401)).nama, 'SMK Contoh');
    assert.equal((await identity.tenantBySlug('smk-contoh')).id, 401);
    assert.equal((await identity.tenantByDomain('www.sekolah.example.test:443')).id, 401);
    assert.equal((await identity.tenantUtama()).id, 401);
    assert.equal((await identity.tenants({ q: 'contoh' }))[0].kode, '1525');
    assert.equal((await identity.adminByUsername('SUPER')).id, 31);
    assert.equal((await identity.adminByEmail('ADMIN@example.test')).id, 31);
    assert.equal((await identity.tenantUserByUsername(401, 'GURU')).nama, 'Guru Sekolah');
    assert.equal((await identity.tenantUserById(402, 17)).nama, 'Guru Tenant Lain');
    assert.equal(await identity.setting('maintenance'), '0');
    assert.equal(await identity.setting('missing', 'fallback'), 'fallback');
    assert.deepEqual(await identity.settings(), { maintenance: '0' });
    assert.equal(await identity.recordAdminLogin(31, '2026-12-31 10:01:00'), 1);
    assert.equal((await identity.adminById(31)).terakhir_masuk, '2026-12-31 10:01:00');
    assert.equal(await identity.recordTenantLogin(401, '2026-12-31 10:02:00'), 1);
    assert.equal((await identity.tenantById(401)).terakhir_masuk, '2026-12-31 10:02:00');
  } finally {
    await postgres.close();
  }
});

test('PostgreSQL identity store saves, refreshes, expires, and purges sessions', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  let clock = '2026-12-31 10:00:00';
  const identity = identityModule.createPostgresIdentityStore(postgres, { now: () => clock, sessionDays: 30 });

  try {
    assert.equal(await identity.sessionSave('tenant-session', {
      scope: 'tenant', userId: 17, tenantId: 401, ua: 'test-agent'
    }), 'tenant-session');
    const saved = await identity.sessionGet('tenant-session');
    assert.equal(saved.scope, 'tenant');
    assert.equal(Number(saved.user_id), 17);
    assert.equal(Number(saved.tenant_id), 401);
    assert.equal(saved.expires_at, '2027-01-30 23:59:59');
    assert.equal(saved.last_seen, clock);

    clock = '2027-02-01 10:00:00';
    assert.equal(await identity.sessionGet('tenant-session'), null);
    assert.equal(await identity.sessionDelete('tenant-session'), 0);

    await postgres.query(
      `INSERT INTO saas_sesi(sid,scope,created_at,last_seen,expires_at)
       VALUES($1,$2,$3,$3,$4)`,
      ['expired-session', 'super', clock, '2027-01-01 00:00:00']
    );
    assert.equal(await identity.sessionPurge(), 1);

    await identity.sessionSave('delete-tenant', { scope: 'tenant', userId: 18, tenantId: 401 });
    await identity.sessionSave('delete-user-session', { scope: 'tenant', userId: 20, tenantId: 401 });
    await identity.sessionSave('keep-user-session', { scope: 'tenant', userId: 21, tenantId: 401 });
    await identity.sessionSave('keep-tenant', { scope: 'tenant', userId: 19, tenantId: 402 });
    assert.equal(await identity.sessionDeleteTenantUser(401, 20), 1);
    assert.equal(await identity.sessionGet('delete-user-session'), null);
    assert.equal((await identity.sessionGet('keep-user-session')).user_id, 21);
    assert.equal(await identity.sessionDeleteTenant(401), 2);
    assert.equal(await identity.sessionGet('delete-tenant'), null);
    assert.equal(await identity.sessionGet('keep-user-session'), null);
    assert.equal((await identity.sessionGet('keep-tenant')).tenant_id, 402);
  } finally {
    await postgres.close();
  }
});
