'use strict';

function createPostgresContextLoader(identity, options = {}) {
  if (!identity || typeof identity.sessionGet !== 'function'
    || typeof identity.tenantById !== 'function'
    || typeof identity.tenantUserById !== 'function'
    || typeof identity.adminById !== 'function') {
    throw new TypeError('Penyimpanan identitas PostgreSQL tidak lengkap.');
  }
  if (typeof options.parseCookies !== 'function') {
    throw new TypeError('Fungsi parseCookies wajib disediakan.');
  }

  const cookieTenant = String(options.cookieTenant || 'stt_tenant');
  const cookieSession = String(options.cookieSession || 'stt_sid');
  const cookieSuper = String(options.cookieSuper || 'stt_super');

  async function load(req) {
    if (req.__ctx) return req.__ctx;
    const cookies = options.parseCookies(req);
    const out = { scope: null, sid: null, tenant: null, user: null, session: null };
    const sid = cookies[cookieSession];

    if (sid) {
      const row = await identity.sessionGet(sid);
      if (row && row.scope === 'tenant') {
        const tenant = await identity.tenantById(row.tenant_id);
        if (tenant) {
          out.sid = sid;
          out.scope = 'tenant';
          out.session = row;
          out.tenant = tenant;
          out.user = await identity.tenantUserById(tenant.id, row.user_id);
          if (!out.user || !out.user.aktif) {
            await identity.sessionDelete(sid);
            out.scope = null;
            out.user = null;
          }
        } else {
          await identity.sessionDelete(sid);
        }
      } else if (row && row.scope === 'super') {
        const admin = await identity.adminById(row.user_id);
        if (admin && admin.aktif) {
          out.sid = sid;
          out.scope = 'super';
          out.session = row;
          out.user = admin;
        } else {
          await identity.sessionDelete(sid);
        }
      }
    }

    const fromSuperPanel = String(req.headers && req.headers['x-client-panel'] || '') === 'saas';
    if (out.scope !== 'tenant' || fromSuperPanel) {
      const sidSuper = cookies[cookieSuper];
      if (sidSuper) {
        const row = await identity.sessionGet(sidSuper);
        if (row && row.scope === 'super') {
          const admin = await identity.adminById(row.user_id);
          if (admin && admin.aktif) {
            out.sidS = sidSuper;
            out.scope = 'super';
            out.session = row;
            out.user = admin;
            if (fromSuperPanel) {
              out.tenant = null;
              out.sid = null;
            }
          } else {
            await identity.sessionDelete(sidSuper);
          }
        }
      }
    }

    if (!out.tenant && !fromSuperPanel) {
      const code = String(req.headers && req.headers['x-sekolah-kode'] || '')
        || cookies[cookieTenant]
        || '';
      out.tenant = (code && await identity.tenantByKode(code)) || await identity.tenantUtama();
    }

    req.__ctx = out;
    return out;
  }

  return Object.freeze({ load });
}

module.exports = { createPostgresContextLoader };
