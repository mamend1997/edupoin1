import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import identityModule from '../postgres-identity.js';
import contextModule from '../postgres-context.js';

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

test('PostgreSQL context loader resolves tenant and Super Admin sessions with panel precedence', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const identity = identityModule.createPostgresIdentityStore(postgres, {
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
      `INSERT INTO saas_admins(id,nama,username,pass_hash,aktif)
       VALUES($1,$2,$3,$4,$5)`,
      [31, 'Admin Platform', 'super', 'hash-admin', 1]
    );
    await postgres.createTenantSchema(401);
    await postgres.withSchema('tenant_401', () => postgres.query(
      `INSERT INTO users(id,nama,username,pass_hash,role,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [17, 'Guru Sekolah', 'guru', 'hash-guru', 'guru', 1]
    ));
    await identity.sessionSave('tenant-session', {
      scope: 'tenant', userId: 17, tenantId: 401
    });
    await identity.sessionSave('super-session', {
      scope: 'super', userId: 31
    });

    const schoolRequest = { headers: { cookie: 'stt_sid=tenant-session' } };
    const schoolContext = await context.load(schoolRequest);
    assert.equal(schoolContext.scope, 'tenant');
    assert.equal(schoolContext.user.nama, 'Guru Sekolah');
    assert.equal(schoolContext.tenant.kode, '1525');
    assert.equal(await context.load(schoolRequest), schoolContext);

    const panelRequest = {
      headers: {
        cookie: 'stt_sid=tenant-session; stt_super=super-session',
        'x-client-panel': 'saas'
      }
    };
    const panelContext = await context.load(panelRequest);
    assert.equal(panelContext.scope, 'super');
    assert.equal(panelContext.user.nama, 'Admin Platform');
    assert.equal(panelContext.tenant, null);
    assert.equal(panelContext.sid, null);
    assert.equal(panelContext.sidS, 'super-session');

    const publicRequest = { headers: { 'x-sekolah-kode': '1525' } };
    assert.equal((await context.load(publicRequest)).tenant.id, 401);
  } finally {
    await postgres.close();
  }
});

test('PostgreSQL context loader removes sessions for inactive tenant users', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const identity = identityModule.createPostgresIdentityStore(postgres, {
    now: () => '2026-12-31 10:00:00'
  });
  const context = contextModule.createPostgresContextLoader(identity, { parseCookies });

  try {
    await postgres.query(
      `INSERT INTO tenants(id,kode,nama,db_file,status)
       VALUES($1,$2,$3,$4,$5)`,
      [401, '1525', 'SMK Contoh', 'data/sekolah/1525.sqlite', 'aktif']
    );
    await postgres.createTenantSchema(401);
    await postgres.withSchema('tenant_401', () => postgres.query(
      `INSERT INTO users(id,nama,username,pass_hash,role,aktif)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [17, 'Guru Nonaktif', 'guru', 'hash-guru', 'guru', 0]
    ));
    await identity.sessionSave('inactive-session', {
      scope: 'tenant', userId: 17, tenantId: 401
    });

    const request = { headers: { cookie: 'stt_sid=inactive-session' } };
    const loaded = await context.load(request);
    assert.equal(loaded.scope, null);
    assert.equal(loaded.user, null);
    assert.equal(await identity.sessionGet('inactive-session'), null);
  } finally {
    await postgres.close();
  }
});
