import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import postgresAdapter from '../postgres-db.js';
import whatsappModule from '../postgres-wa.js';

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

test('tenant WhatsApp configuration, Fonnte send, logs and cooldown use PostgreSQL', async () => {
  const engine = new PGlite();
  await engine.exec(schemaSql);
  const postgres = postgresAdapter.createPostgresDatabase(createPool(engine));
  const schema = await postgres.createTenantSchema(712);
  const settings = {
    wa_aktif: '1', wa_gateway_url: 'https://api.fonnte.com/send',
    wa_gateway_token: 'Bearer fonnte-secret', wa_provider: 'generik',
    wa_cooldown_jam: '24', wa_template: 'Halo {nama}', wa_template_massal: '',
    wa_alfa_aktif: '1', wa_izin_aktif: '1', wa_jadwal_ingat_aktif: '0',
    sekolah_nama: 'Sekolah Uji'
  };
  const settingWrites = [];
  const tenantData = {
    async settings() { return { ...settings }; },
    async saveSettingValues(...args) { settingWrites.push(args); }
  };
  const requests = [];
  const whatsapp = whatsappModule.createPostgresTenantWhatsApp(
    postgres, tenantData, {}, {
      now: () => '2027-01-01 08:00:00',
      normalizePhone: value => String(value).replace(/[^\d]/g, ''),
      fetch: async (url, init) => {
        requests.push({ url, init });
        return { ok: true, status: 200, text: async () => '{"status":true}' };
      }
    }
  );

  try {
    const current = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await postgres.withSchema(schema, async () => {
      await postgres.query(
        `INSERT INTO settings(key,value,tenant_kode) VALUES('tenant','712','0712')`
      );
      await postgres.query(
        `INSERT INTO siswa(id,nama,parent_phone,status)
         VALUES(31,'Siswa Satu','628123456789','aktif')`
      );
      await postgres.query(
        `INSERT INTO wa_log(siswa_id,nama,phone,jenis,pesan,created_at,status,sumber)
         VALUES(31,'Siswa Satu','628123456789','peringatan','Halo','${current}','terkirim','gateway')`
      );
    });

    const config = await whatsapp.config(712);
    assert.equal(config.gateway.provider, 'fonnte');
    assert.equal(config.gateway.aktif, true);
    assert.equal(config.gateway.template, 'Halo {nama}');
    const logs = await whatsapp.logs(712, 10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].kelas_nama, null);
    const lastMap = await whatsapp.lastMap(712);
    assert.ok(whatsapp.lockOf(31, lastMap, 24));
    assert.equal(whatsapp.lockOf(31, new Map([[31, '2020-01-01 08:00:00']]), 24), null);

    const sent = await whatsapp.send('08123456789', 'Pesan uji', config.gateway, 712);
    assert.equal(sent.status, 'terkirim');
    assert.equal(requests[0].url, settings.wa_gateway_url);
    assert.equal(requests[0].init.headers.Authorization, 'fonnte-secret');
    assert.equal(requests[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(requests[0].init.body)), {
      target: '08123456789', message: 'Pesan uji'
    });

    const saved = await whatsapp.saveSettings(712, { id: 8, nama: 'Admin' }, {
      aktif: false, token_hapus: '1', provider: 'generik', jadwal_ingat_menit: 20,
      kepsek_wa: '+62 812-3456-7890'
    }, '127.0.0.1');
    assert.equal(saved.ok, true);
    assert.equal(settingWrites.length, 1);
    assert.deepEqual(settingWrites[0][2], {
      wa_aktif: '0', wa_gateway_token: '', wa_provider: 'generik',
      wa_jadwal_ingat_menit: '20', kepsek_wa: '6281234567890'
    });
    await assert.rejects(
      () => whatsapp.saveSettings(712, {}, { absensi_wa_jam: '25:00' }),
      /Jam kirim absensi tidak valid/
    );

    const rowId = await whatsapp.addLog(712, {
      siswaId: 31, nama: 'Siswa Satu', phone: '628123456789', jenis: 'uji',
      pesan: 'Log PostgreSQL', status: 'terkirim', sumber: 'gateway'
    });
    assert.ok(rowId > 0);
    const view = await whatsapp.settingsView(712);
    assert.equal(view.config.aktif, true);
    assert.equal(view.config.token_set, true);
  } finally {
    await postgres.close();
  }
});
