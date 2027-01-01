'use strict';

function createPostgresAuth(identity, options = {}) {
  if (!identity || typeof identity.adminByUsername !== 'function'
    || typeof identity.tenantByKode !== 'function'
    || typeof identity.tenantUserByUsername !== 'function'
    || typeof identity.sessionSave !== 'function'
    || typeof identity.sessionGet !== 'function'
    || typeof identity.sessionDelete !== 'function'
    || typeof identity.recordAudit !== 'function'
    || typeof identity.recordTenantAudit !== 'function') {
    throw new TypeError('Repository identitas PostgreSQL tidak lengkap.');
  }
  if (typeof options.verifyPassword !== 'function') {
    throw new TypeError('Verifier kata sandi wajib disediakan.');
  }

  const verifyPassword = options.verifyPassword;
  const timestamp = typeof options.now === 'function'
    ? options.now
    : () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  const active = row => !!row && Number(row.aktif) === 1;

  async function adminByIdentifier(identifier) {
    return await identity.adminByUsername(identifier)
      || await identity.adminByEmail(identifier);
  }

  async function authenticateAdmin(identifier, password, ip = '') {
    const admin = await adminByIdentifier(identifier);
    if (!active(admin) || !verifyPassword(password, admin.pass_hash)) {
      await identity.recordAudit(identifier || '-', 'LOGIN GAGAL', 'auth',
        'Percobaan masuk panel Super Admin', ip);
      return null;
    }

    await identity.recordAdminLogin(admin.id, timestamp());
    await identity.recordAudit(admin.nama, 'LOGIN', 'auth',
      'Masuk portal Super Admin', ip);
    return admin;
  }

  async function authenticateTenant(kode, username, password, ip = '') {
    const tenant = await identity.tenantByKode(kode);
    if (!tenant) return { tenant: null, user: null };

    const user = await identity.tenantUserByUsername(tenant.id, username);
    if (!active(user) || !verifyPassword(password, user.pass_hash)) {
      await identity.recordAudit(username || '-', 'LOGIN GAGAL', 'auth',
        `Percobaan masuk sekolah ${tenant.kode}`, ip);
      return { tenant, user: null };
    }

    await identity.recordTenantLogin(tenant.id, timestamp());
    await identity.recordTenantAudit(tenant.id, user, 'LOGIN', 'auth',
      `Masuk sebagai ${user.role}`, ip);
    return { tenant, user };
  }

  async function createSession(sid, { scope, user, tenant, ua }) {
    if (!user || !user.id) throw new TypeError('Pengguna sesi PostgreSQL tidak valid.');
    if (scope === 'tenant' && (!tenant || !tenant.id)) {
      throw new TypeError('Tenant wajib untuk sesi sekolah PostgreSQL.');
    }
    if (scope !== 'tenant' && scope !== 'super') {
      throw new TypeError('Scope sesi PostgreSQL tidak valid.');
    }
    return identity.sessionSave(sid, {
      scope,
      userId: user.id,
      tenantId: tenant ? tenant.id : null,
      ua
    });
  }

  return Object.freeze({
    authenticateAdmin,
    authenticateTenant,
    createSession,
    sessionGet: identity.sessionGet,
    sessionDelete: identity.sessionDelete,
    sessionPurge: identity.sessionPurge
  });
}

module.exports = { createPostgresAuth };
