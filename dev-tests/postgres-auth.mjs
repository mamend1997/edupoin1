import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import identityModule from '../postgres-identity.js';
import contextModule from '../postgres-context.js';
import authModule from '../postgres-auth.js';
import lib from '../lib.js';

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

function parseCookies(req) {
  const output = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) output[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return output;
}

test('PostgreSQL auth authenticates imported-style hashes and persists tenant/admin sessions', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const identity = identityModule.createPostgresIdentityStore(postgres, {
    now: () => '2026-12-31 10:00:00'
  });
  const auth = authModule.createPostgresAuth(identity, {
    verifyPassword: lib.verifyPassword,
    now: () => '2026-12-31 10:00:00'
  });
  const context = contextModule.createPostgresContextLoader(identity, { parseCookies });

  try {
    await postgres.query(
      `INSERT INTO tenants(id,kode,nama,db_file,status)
       VALUES($1,$2,$3,$4,$5)`,
      [401, '1525', 'SMK Contoh', 'data/sekolah/1525.sqlite', 'aktif']
    );
    await postgres.query(
      `INSERT INTO saas_admins(id,nama,username,email,pass_hash,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [31, 'Admin Platform', 'super', 'admin@example.test', lib.hashPassword('super-pass'), 1]
    );
    await postgres.createTenantSchema(401);
    await postgres.withSchema('tenant_401', () => postgres.query(
      `INSERT INTO users(id,nama,username,pass_hash,role,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [17, 'Guru Sekolah', 'guru', lib.hashPassword('school-pass'), 'guru', 1]
    ));

    const admin = await auth.authenticateAdmin('ADMIN@example.test', 'super-pass', '127.0.0.1');
    assert.equal(admin.nama, 'Admin Platform');
    assert.equal(await auth.authenticateAdmin('super', 'salah', '127.0.0.1'), null);

    const schoolLogin = await auth.authenticateTenant('1525', 'GURU', 'school-pass', '127.0.0.1');
    assert.equal(schoolLogin.tenant.nama, 'SMK Contoh');
    assert.equal(schoolLogin.user.nama, 'Guru Sekolah');
    assert.equal((await auth.authenticateTenant('1525', 'guru', 'salah')).user, null);
    assert.deepEqual(await auth.authenticateTenant('9999', 'guru', 'school-pass'), {
      tenant: null, user: null
    });

    await auth.createSession('school-session', {
      scope: 'tenant', user: schoolLogin.user, tenant: schoolLogin.tenant, ua: 'test-agent'
    });
    const request = { headers: { cookie: 'stt_sid=school-session' } };
    const loaded = await context.load(request);
    assert.equal(loaded.scope, 'tenant');
    assert.equal(loaded.user.nama, 'Guru Sekolah');
    assert.equal(loaded.tenant.kode, '1525');

    await auth.createSession('admin-session', {
      scope: 'super', user: admin, ua: 'test-agent'
    });
    const adminRequest = {
      headers: { cookie: 'stt_super=admin-session', 'x-client-panel': 'saas' }
    };
    const loadedAdmin = await context.load(adminRequest);
    assert.equal(loadedAdmin.scope, 'super');
    assert.equal(loadedAdmin.user.nama, 'Admin Platform');
    assert.equal(loadedAdmin.tenant, null);

    const audits = await postgres.query('SELECT aksi FROM saas_audit ORDER BY id');
    assert.deepEqual(audits.rows.map(row => row.aksi), ['LOGIN', 'LOGIN GAGAL', 'LOGIN GAGAL']);
    const tenantAudit = await postgres.withSchema('tenant_401', () => postgres.query(
      'SELECT aksi FROM audit ORDER BY id'
    ));
    assert.deepEqual(tenantAudit.rows.map(row => row.aksi), ['LOGIN']);
  } finally {
    await postgres.close();
  }
});
