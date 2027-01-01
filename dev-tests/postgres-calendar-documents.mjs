import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../lib');
const doc = require('../doc');
const { createPostgresCalendarDocuments } = require('../postgres-calendar-documents.js');

const render = createPostgresCalendarDocuments(lib, doc, () => '2027-01-01');
const data = {
  ta: { id: 12, nama: '2026/2027', tanggal_mulai: '2026-07-01', tanggal_selesai: '2027-06-30' },
  settings: { sekolah_nama: 'Sekolah PostgreSQL', kop_nama: 'SEKOLAH POSTGRESQL' },
  judul: 'KALENDER AKADEMIK',
  semester: {
    ganjil: { mulai: '2026-07-01', selesai: '2026-12-31' },
    genap: { mulai: '2027-01-01', selesai: '2027-06-30' }
  },
  bagian: [
    {
      label: 'Semester 1 (Ganjil)', rentang: { mulai: '2026-07-01', selesai: '2026-12-31' },
      bulan: ['2026-07', '2026-08'], rows: []
    },
    {
      label: 'Semester 2 (Genap)', rentang: { mulai: '2027-01-01', selesai: '2027-06-30' },
      bulan: ['2027-01', '2027-02'], rows: []
    }
  ],
  rows: [
    {
      id: 1, tanggal: '2026-08-17', kategori: 'libur', judul: 'Hari Kemerdekaan',
      keterangan: 'Agenda sekolah', nonaktif: 1, warna: '#8B5CF6'
    },
    {
      id: 2, tanggal: '2027-02-01', kategori: 'ujian', judul: 'Ujian Tengah Semester',
      keterangan: '', nonaktif: 1, warna: ''
    }
  ],
  warna: {
    libur: { bg: '#EF4444', text: '#FFFFFF', border: '#DC2626' },
    ujian: { bg: '#EDE9FE', text: '#5B21B6', border: '#C4B5FD' },
    kegiatan: { bg: '#E0F2FE', text: '#075985', border: '#7DD3FC' }
  },
  kategoriLabel: {
    libur: 'Hari Libur Nasional', ujian: 'Jadwal Ujian', kegiatan: 'Kegiatan Sekolah Lainnya'
  },
  cfg: { hari: [1, 2, 3, 4, 5] },
  hariEfektif: { '2026-08': { hari: 21, libur: 1 } },
  bulanTahun: ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12',
    '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06'],
  tempat: 'Ciamis',
  tanggal: 'Januari 2027',
  kepala: { nama: 'Kepala PG', nip: '001' },
  wakasek: { nama: 'Wakasek PG', nip: '002', jabatan: 'Wakasek Kurikulum' },
  pengawas: { nama: 'Pengawas PG', nip: '003' }
};

test('calendar print HTML renders semester/year coverage, orientation, colors, and signatures', () => {
  const html = render.printHtml(data, { ta: '12', orient: 'landscape' });
  assert.match(html, /@page \{ size: A4 landscape/);
  assert.match(html, /class="kop sym"/);
  assert.match(html, /Hari Kemerdekaan/);
  assert.match(html, /background:#8B5CF6/);
  assert.match(html, /Kepala Sekolah,/);
  assert.match(html, /Wakasek Kurikulum/);
  assert.match(html, /Pengawas Pembina,/);
  assert.match(html, /page-break-before:\s*always/);

  const year = render.printHtml(data, { cakupan: 'tahun', orient: 'portrait' });
  assert.match(year, /@page \{ size: A4 portrait/);
  assert.equal((year.match(/class="kop sym"/g) || []).length, 1);
  assert.doesNotMatch(year, /kal-sem pagebreak/);

  const semester = render.printHtml(data, { semester: '2' });
  assert.match(semester, /Semester 2 \(Genap\)/);
  assert.doesNotMatch(semester, /Hari Kemerdekaan/);
});

test('calendar Excel and Word exports produce office documents with PostgreSQL data', () => {
  const workbook = render.excelBuffer(data);
  assert.equal(workbook.subarray(0, 2).toString(), 'PK');

  const word = render.wordHtml(data);
  assert.match(word, /application\/msword|urn:schemas-microsoft-com:office:word/);
  assert.match(word, /Hari Kemerdekaan/);
  assert.match(word, /Wakasek Kurikulum/);
  assert.match(word, /Pengawas Pembina/);
  assert.match(word, /background:#8B5CF6/);
  assert.equal((word.match(/Pengawas Pembina/g) || []).length, 2);
});
