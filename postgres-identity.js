'use strict';

function createPostgresIdentityStore(postgres, options = {}) {
  if (!postgres || typeof postgres.query !== 'function' || typeof postgres.withSchema !== 'function'
    || typeof postgres.schemaForTenantId !== 'function') {
    throw new TypeError('Adapter PostgreSQL wajib menyediakan query(), withSchema(), dan schemaForTenantId().');
  }
  if (typeof options.now !== 'function') {
    throw new TypeError('Fungsi now wajib disediakan untuk penyimpanan sesi PostgreSQL.');
  }

  const now = options.now;
  const sessionDays = Math.max(1, Math.floor(Number(options.sessionDays) || 30));
  const clean = value => String(value === null || value === undefined ? '' : value).trim();
  const tenantSchema = tenantId => postgres.schemaForTenantId(tenantId);
  const inPublic = callback => postgres.withSchema('public', callback);
  const expiry = () => {
    const date = new Date(`${String(now()).slice(0, 10)}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + sessionDays);
    return `${date.toISOString().slice(0, 10)} 23:59:59`;
  };

  async function setting(key, fallback = '') {
    const result = await inPublic(() => postgres.query(
      'SELECT value FROM saas_settings WHERE key=$1',
      [String(key)]
    ));
    return result.rows.length && result.rows[0].value !== null
      ? result.rows[0].value
      : fallback;
  }

  async function settings() {
    const result = await inPublic(() => postgres.query('SELECT key,value FROM saas_settings'));
    return Object.fromEntries(result.rows.map(row => [row.key, row.value]));
  }

  async function tenantById(id) {
    const result = await inPublic(() => postgres.query(
      'SELECT * FROM tenants WHERE id=$1',
      [Number(id)]
    ));
    return result.rows[0] || null;
  }

  async function tenantByKode(kode) {
    const result = await inPublic(() => postgres.query(
      'SELECT * FROM tenants WHERE kode=$1',
      [clean(kode)]
    ));
    return result.rows[0] || null;
  }

  async function tenantBySlug(slug) {
    const result = await inPublic(() => postgres.query(
      'SELECT * FROM tenants WHERE slug=$1',
      [clean(slug)]
    ));
    return result.rows[0] || null;
  }

  async function tenantByDomain(host) {
    const domain = clean(host).toLowerCase().replace(/^www\./, '').split(':')[0];
    if (!domain) return null;
    const result = await inPublic(() => postgres.query(
      "SELECT * FROM tenants WHERE lower(COALESCE(custom_domain,''))=$1",
      [domain]
    ));
    return result.rows[0] || null;
  }

  async function tenantUtama(dbFile = '') {
    if (dbFile) {
      const result = await inPublic(() => postgres.query(
        'SELECT * FROM tenants WHERE db_file=$1',
        [String(dbFile)]
      ));
      if (result.rows[0]) return result.rows[0];
    }
    const result = await inPublic(() => postgres.query(
      "SELECT * FROM tenants WHERE status<>'nonaktif' ORDER BY id LIMIT 1"
    ));
    return result.rows[0] || null;
  }

  async function tenants(filters = {}) {
    const where = [];
    const values = [];
    const add = (sql, value) => {
      values.push(value);
      where.push(sql.replace('?', `$${values.length}`));
    };
    if (filters.status) add('status=?', filters.status);
    if (filters.paket) add('paket=?', filters.paket);
    if (filters.q) {
      const search = `%${clean(filters.q).toLowerCase()}%`;
      values.push(search);
      const parameter = `$${values.length}`;
      where.push(`(lower(nama) LIKE ${parameter} OR kode LIKE ${parameter}
        OR lower(COALESCE(email_admin,'')) LIKE ${parameter}
        OR lower(COALESCE(custom_domain,'')) LIKE ${parameter})`);
    }
    const result = await inPublic(() => postgres.query(
      `SELECT * FROM tenants${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id`,
      values
    ));
    return result.rows;
  }

  async function tenantByPortalSlug(slug) {
    const value = clean(slug).toLowerCase();
    if (!value) return null;
    const result = await inPublic(() => postgres.query(
      `SELECT * FROM tenants
       WHERE lower(COALESCE(portal_slug, ''))=$1
          OR ((portal_slug IS NULL OR portal_slug='') AND lower(COALESCE(slug,''))=$1)
       ORDER BY id LIMIT 1`,
      [value]
    ));
    return result.rows[0] || null;
  }

  async function adminByUsername(username) {
    const result = await inPublic(() => postgres.query(
      'SELECT * FROM saas_admins WHERE lower(username)=lower($1)',
      [clean(username)]
    ));
    return result.rows[0] || null;
  }

  async function adminByEmail(email) {
    const result = await inPublic(() => postgres.query(
      "SELECT * FROM saas_admins WHERE lower(COALESCE(email,''))=lower($1)",
      [clean(email)]
    ));
    return result.rows[0] || null;
  }

  async function adminById(id) {
    const result = await inPublic(() => postgres.query(
      'SELECT * FROM saas_admins WHERE id=$1',
      [Number(id)]
    ));
    return result.rows[0] || null;
  }

  async function tenantUserByUsername(tenantId, username) {
    const result = await postgres.withSchema(tenantSchema(tenantId), () => postgres.query(
      'SELECT * FROM users WHERE lower(username)=lower($1)',
      [clean(username)]
    ));
    return result.rows[0] || null;
  }

  async function tenantUserById(tenantId, userId) {
    const result = await postgres.withSchema(tenantSchema(tenantId), () => postgres.query(
      'SELECT * FROM users WHERE id=$1',
      [Number(userId)]
    ));
    return result.rows[0] || null;
  }

  async function sessionSave(sid, { scope, userId, tenantId, ua }) {
    const current = now();
    const exp = expiry();
    await inPublic(() => postgres.query(
      `INSERT INTO saas_sesi(sid,scope,user_id,tenant_id,created_at,last_seen,expires_at,user_agent)
       VALUES($1,$2,$3,$4,$5,$5,$6,$7)
       ON CONFLICT(sid) DO UPDATE SET last_seen=EXCLUDED.last_seen,expires_at=EXCLUDED.expires_at`,
      [String(sid), String(scope), userId || null, tenantId || null, current, exp, clean(ua).slice(0, 250)]
    ));
    return sid;
  }

  async function sessionGet(sid) {
    if (!sid) return null;
    const current = now();
    const result = await inPublic(() => postgres.query(
      `UPDATE saas_sesi SET last_seen=$2,expires_at=$3
       WHERE sid=$1 AND (expires_at IS NULL OR expires_at='' OR expires_at >= $2)
       RETURNING *`,
      [String(sid), current, expiry()]
    ));
    if (result.rows[0]) return result.rows[0];
    await inPublic(() => postgres.query(
      `DELETE FROM saas_sesi
       WHERE sid=$1 AND expires_at IS NOT NULL AND expires_at<>'' AND expires_at < $2`,
      [String(sid), current]
    ));
    return null;
  }

  async function sessionDelete(sid) {
    const result = await inPublic(() => postgres.query(
      'DELETE FROM saas_sesi WHERE sid=$1',
      [String(sid)]
    ));
    return result.rowCount;
  }

  async function sessionPurge() {
    const result = await inPublic(() => postgres.query(
      "DELETE FROM saas_sesi WHERE COALESCE(expires_at,'') < $1",
      [now()]
    ));
    return result.rowCount;
  }

  async function sessionDeleteTenant(tenantId) {
    const result = await inPublic(() => postgres.query(
      'DELETE FROM saas_sesi WHERE tenant_id=$1',
      [Number(tenantId)]
    ));
    return result.rowCount;
  }

  async function sessionDeleteTenantUser(tenantId, userId) {
    const result = await inPublic(() => postgres.query(
      "DELETE FROM saas_sesi WHERE scope='tenant' AND tenant_id=$1 AND user_id=$2",
      [Number(tenantId), Number(userId)]
    ));
    return result.rowCount;
  }

  async function recordAdminLogin(id, timestamp = now()) {
    const result = await inPublic(() => postgres.query(
      'UPDATE saas_admins SET terakhir_masuk=$1 WHERE id=$2',
      [timestamp, Number(id)]
    ));
    return result.rowCount;
  }

  async function recordTenantLogin(id, timestamp = now()) {
    const result = await inPublic(() => postgres.query(
      'UPDATE tenants SET terakhir_masuk=$1 WHERE id=$2',
      [timestamp, Number(id)]
    ));
    return result.rowCount;
  }

  async function recordAudit(oleh, aksi, modul, detail, ip = '') {
    const result = await inPublic(() => postgres.query(
      `INSERT INTO saas_audit(oleh,aksi,modul,detail,ip,created_at)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [clean(oleh) || 'Super Admin', clean(aksi), clean(modul), clean(detail), clean(ip), now()]
    ));
    return result.rowCount;
  }

  async function recordTenantAudit(tenantId, user, aksi, modul, detail, ip = '') {
    const result = await postgres.withSchema(tenantSchema(tenantId), () => postgres.query(
      `INSERT INTO audit(user_id,nama,role,aksi,modul,detail,ip,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        user ? Number(user.id) : null,
        user ? clean(user.nama) : 'Sistem',
        user ? clean(user.role) : '-',
        clean(aksi),
        clean(modul),
        clean(detail),
        clean(ip),
        now()
      ]
    ));
    return result.rowCount;
  }

  return Object.freeze({
    setting,
    settings,
    tenantById,
    tenantByKode,
    tenantBySlug,
    tenantByDomain,
    tenantUtama,
    tenants,
    tenantByPortalSlug,
    adminByUsername,
    adminByEmail,
    adminById,
    tenantUserByUsername,
    tenantUserById,
    sessionSave,
    sessionGet,
    sessionDelete,
    sessionPurge,
    sessionDeleteTenant,
    sessionDeleteTenantUser,
    recordAdminLogin,
    recordTenantLogin,
    recordAudit,
    recordTenantAudit
  });
}

module.exports = { createPostgresIdentityStore };
