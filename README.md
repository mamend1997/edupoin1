# SMART TATA TERTIB SISWA

Sistem manajemen kedisiplinan & poin siswa (React + Vite + Tailwind di sisi klien,
server Node.js tanpa framework + SQLite di sisi server).

## Struktur

| Berkas | Isi |
|---|---|
| `server.js` | HTTP server, router mini, sesi cookie, RBAC, API JSON, penyedia berkas statis `dist/`, favicon dari logo sekolah, resolusi tenant per permintaan |
| `saas.js` | **Control plane multi-tenant**: tabel `tenants`/`saas_paket`/`saas_tagihan`/`saas_pembayaran`/`saas_tiket`/`saas_pengumuman`/`saas_audit`/`saas_sesi`/`saas_settings`; provisioning DB sekolah, penagihan otomatis (cron), tiket, backup, WhatsApp, sesi Super Admin |
| `saas-routes.js` | Rute panel Super Admin (`/api/super/...`) + layanan langganan sekolah (`/api/langganan`, `/api/domain`, `/api/tiket`, `/api/panduan`, `/api/legal`) + pendaftaran mandiri `POST /api/daftar` |
| `telegram-backup.js` | Validasi jadwal harian, pengiriman Telegram, zona waktu, dan penyamaran rahasia pada arsip |
| `db.js` | Skema SQLite, seed master data (sekolah, 8 akun, 6 kelas, 17 kategori — tanpa siswa/riwayat contoh), helper poin/status/deteksi dini |
| `doc.js` | Dokumen cetak: kop surat, rekapitulasi poin, surat panggilan & SP 1–3 (A4/F4, `@media print`) |
| `lib.js` | Utilitas: tanggal Indonesia, hash scrypt, ZIP/XLSX writer, normalisasi nomor HP |
| `xlsx-read.js` | Pembaca XLSX/CSV tanpa dependency (untuk import siswa & kelas) |
| `src/` | Aplikasi React (halaman, komponen, tema) |
| `src/components/ImportModal.jsx` | Import Excel generik: siswa, kelas, akun guru (pratinjau + deteksi duplikat) |
| `dev-tests/` | Uji otomatis API, UI (Playwright), cetak PDF, dan publikasi sub-path |

## Perintah

```bash
npm install          # dependency
npm run build        # build React → dist/
node server.js       # jalankan (PORT dari env, default 3000)

node dev-tests/smoke.js    # 56 cek API dasar
node dev-tests/round2.js   # 62 cek API fitur lanjutan (bulk, import akun, profil, tindak lanjut, jurnal, analitik, sanksi, role baru)
node dev-tests/ui.js       # 39 cek UI Playwright
node dev-tests/ui-round2.js# 42 cek UI fitur lanjutan (checkbox bulk, profil, jurnal, analitik, portal mobile)
node dev-tests/print.js    # 12 cek cetak PDF (A4/F4, kop & TTD Kepsek/Wakasek)
node dev-tests/telegram-backup.js # validasi jadwal WIB, idempotensi menit, masking, dan respons Telegram
node dev-tests/round3.js   # 63 cek API ronde 3 (tanpa data dummy, hapus riwayat massal, kotak sampah,
                           # backup/restore JSON, audit data yatim, reset tahun ajaran, kalender, hak akses,
                           # endpoint data contoh 404, ukuran font kop per baris ikut tercetak)
node dev-tests/ui-round3.js# 37 cek UI ronde 3 (kalender, baris deteksi dini clickable, kotak sampah,
                           # tab backup/reset, data contoh hilang, form kop interaktif, audit tersembunyi,
                           # siswa baru bersih, mobile)
node dev-tests/kategori.js # 29 cek API import Kategori Poin: template Excel, pratinjau (jenis/poin/duplikat),
                           # commit idempoten, CSV, validasi berkas, hak akses
node dev-tests/ui-kategori.js # 22 cek Playwright: masuk dashboard Super Admin (2 jalur) +
                           # import Kategori Poin lewat UI (unduh template, unggah, pratinjau, simpan)
node dev-tests/saas.js     # 136 cek API SaaS: login Super Admin, dashboard 3 metrik, tambah sekolah + kode
                           # 4 digit, kelas otomatis per jenjang, kontrol fitur per paket, reset sandi,
                           # Login as Tenant, paket CRUD, pembayaran + verifikasi + cron idempoten,
                           # suspend otomatis, tiket dua arah, pengumuman & maintenance, panduan, legal,
                           # branding, QRIS + promo, menu default, audit, WA, backup ZIP/SQL/source/restore,
                           # database manager, pendaftaran mandiri, domain custom, batas akses, isolasi data
node dev-tests/ui-saas.js  # 95 cek Playwright: tombol "Daftarkan Sekolah" + form + auto login, menu akun
                           # (Info & Layanan/Pusat Bantuan/Petunjuk/Legal), 15 menu panel Super Admin,
                           # detail sekolah bertab, verifikasi pembayaran, cron, pengaturan platform,
                           # database manager, mobile 390px, tanpa error JS
node dev-tests/kop.js      # 25 cek kop surat: teks dicetak apa adanya (tanpa KAPITAL paksa),
                           # ukuran logo lebar/tinggi + validasi, migrasi kop manual lama, tersimpan & terbaca ulang
node dev-tests/ui-kop.js   # 22 cek UI Playwright: teks kop dapat diketik, ukuran font per baris,
                           # ukuran logo pada pratinjau, simpan + muat ulang, mobile 390px
node dev-tests/base.js     # 7 cek publikasi sub-path (proxy meniru platform)
```

## Data awal

Instalasi baru **hanya** berisi master data (identitas sekolah, akun, kelas, kategori poin, tahun pelajaran).
Tidak ada siswa/riwayat contoh otomatis — setiap siswa baru benar-benar bersih. Fitur pembuat data
dummy ("Data Contoh") sudah **dihapus** dari aplikasi: tidak ada menu, tombol, maupun endpoint yang
dapat memuat data contoh ke dalam sistem.

Menu tambahan: **Kotak Sampah** (restore/hapus permanen, retensi 30 hari), **Kalender Disiplin**, dan di
Pengaturan: **Backup & Restore (.json)**, **Reset Tahun Ajaran**, dan tautan ke halaman
**Audit Data Tersembunyi** (khusus Administrator, tidak tampil di navigasi).
Backup Telegram dapat diatur terpisah pada setiap sekolah dan Super Admin, dengan beberapa jam harian
(zona waktu aplikasi), uji koneksi, dan pengiriman manual. Arsip adalah cadangan satu arah, bukan sinkronisasi
dua arah; token bot dan kunci layanan tidak disertakan dalam arsip.

## Multi-tenant (SaaS)

Satu pemasangan aplikasi melayani banyak sekolah:

* **Super Admin platform** — buka `#/saas` (mis. `/tata-tertib/#/saas`) atau klik tautan
  **Panel Super Admin** di bawah form login. Akun bawaan `superadmin` / `superadmin123`
  (ubah lewat env `SAAS_ADMIN_USER` / `SAAS_ADMIN_PASS`). Akun Super Admin yang dimasukkan pada
  form login sekolah otomatis diarahkan ke panel platform (tidak memakai panel sekolah). Lupa sandi
  dapat dipulihkan dengan OTP WhatsApp ke nomor akun yang terdaftar; gateway WhatsApp platform harus aktif.
  15 menu: Dashboard, Daftar Sekolah, Pembayaran & Penagihan, Paket Langganan, Default Menu,
  Branding, QRIS & Harga, Syarat & SLA, Pusat Tiket, Pengumuman & Maintenance, Petunjuk Pengguna,
  Audit Logs, WhatsApp Gateway, Backup & Restore, Database Manager.
* **Database terpisah per sekolah** — `data/saas.sqlite` (control plane) + `data/sekolah/<kode>-<slug>.sqlite`.
  Berkas DB sekolah pertama (data lama) otomatis dijadikan tenant **Lifetime**.
* **Pendaftaran mandiri** — tombol *Daftarkan Sekolah* di halaman login, masa uji coba 7 hari,
  kelas bawaan otomatis mengikuti jenjang (SD I–VI, SMP VII–IX, SMA/SMK X–XII, dst.), langsung masuk dashboard.
* **Panel sekolah** mendapat menu **Info & Layanan** (paket, tanggal register, tagihan, masa aktif,
  tombol Perpanjang + QRIS/instruksi), **Pusat Bantuan** (tiket dua arah), **Petunjuk Pengguna**, **Legal & SLA**.

Variabel lingkungan baru: `SAAS_DB_PATH` (control plane), `SAAS_ADMIN_USER`, `SAAS_ADMIN_PASS`,
`SAAS_ADMIN_EMAIL`, `SAAS_ADMIN_PHONE` (mendaftarkan nomor pemulihan untuk akun awal; untuk akun lama,
isi variabel `SAAS_ADMIN_PHONE` dan pastikan `SAAS_ADMIN_USER` cocok dengan username akun, lalu restart aplikasi),
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `WA_API_URL`,
`WA_API_TOKEN`, `APP_BASE_URL`.
Bila `DB_PATH` diarahkan ke tempat lain (mis. saat pengujian), control plane & folder database sekolah
otomatis ikut ke folder tersebut supaya data produksi tidak tersentuh.

### AI Tutorial edupoin

Endpoint AI Tutorial edupoin kompatibel dengan OpenAI. API key dapat disimpan dari
**Super Admin → Integrasi → AI Tutorial edupoin** (berlaku global pada database platform), atau diatur
sebagai Railway Variable. Nilai environment `EDUPOIN_AI_API_KEY` memiliki prioritas atas nilai di panel:

| Variabel | Nilai |
|---|---|
| `EDUPOIN_AI_API_KEY` | Opsional; API key penyedia AI |
| `EDUPOIN_AI_BASE_URL` | Opsional; default `https://api.openai.com/v1` |
| `EDUPOIN_AI_MODEL` | Opsional; default `gpt-4o-mini` |
| `EDUPOIN_AI_FALLBACK_API_KEY` | Opsional; API key Groq untuk failover otomatis |
| `EDUPOIN_AI_FALLBACK_BASE_URL` | Opsional; default `https://api.groq.com/openai/v1` |
| `EDUPOIN_AI_FALLBACK_MODEL` | Opsional; default `llama-3.3-70b-versatile` |

Endpoint publik harus menggunakan HTTPS; HTTP hanya diizinkan untuk `localhost` saat pengembangan.
Chat mengirim pertanyaan dan dokumentasi FAQ yang relevan saja, bukan database tenant atau data siswa.
API key tidak pernah ditampilkan kembali pada halaman pengaturan. Target tombol yang dapat disorot dibatasi
ke daftar dokumentasi dan izin role pengguna. Jika provider utama gagal, permintaan yang sama dicoba ke
provider cadangan Groq. Keluaran JSON diminta secara eksplisit agar jawaban dan sorotan tombol dapat diproses.
Pada halaman konfigurasi tersedia **Tes Koneksi AI** untuk memeriksa HTTP/model setiap provider tanpa
menampilkan key atau isi respons. Tombol bantuan mengambang tidak lagi ditampilkan pada akun sekolah. Pesan gagal chat menampilkan diagnosis aman
seperti HTTP 401/404/429, timeout, atau koneksi gagal; tanpa key aktif, AI tidak dapat dipakai. Pertanyaan dan
konteks FAQ dapat dikirim ke kedua provider pada satu permintaan saat failover terjadi.

### Deploy di Railway

SQLite harus disimpan pada **Railway Volume** agar akun dan data tidak hilang saat deploy ulang.
Buat Volume dan mount pada service aplikasi; ketika `RAILWAY_VOLUME_MOUNT_PATH` tersedia,
aplikasi otomatis menaruh `tata-tertib.sqlite`, `saas.sqlite`, serta database tiap sekolah di sana.
Jika menetapkan `DB_PATH` atau `SAAS_DB_PATH` sendiri, arahkan keduanya ke Volume tersebut.

Deploy otomatis dijalankan oleh GitHub Actions setiap ada push ke branch `main`. Siapkan
`RAILWAY_TOKEN` sebagai repository secret dan `RAILWAY_SERVICE` sebagai repository variable
di **GitHub → Settings → Secrets and variables → Actions**. Token harus memiliki akses deploy
ke project Railway tujuan; isi variable dengan nama atau ID service Railway. Build memakai
Railpack dan Node.js 22+ (dibutuhkan dependency SQLite native), menjalankan `npm run build`,
lalu menjalankan `npm start` di Railway.

### Persiapan impor PostgreSQL

`npm run test:migrate:postgres` menguji pemetaan skema. `npm run migrate:postgres` (default)
memeriksa seluruh file SQLite di `data/` tanpa mengubah PostgreSQL. Hanya `npm run migrate:postgres -- --apply`
menjalankan impor; perintah itu membaca `DATABASE_URL`, membuat
skema `public` untuk control plane SaaS dan `tenant_<id>` untuk setiap database sekolah
terdaftar; file SQLite yang tidak terdaftar masuk ke skema `legacy_<nama>`. Impor berjalan
dalam satu transaksi dan menolak menimpa skema/tabel yang sudah ada.
Endpoint impor sementara Dokploy memakai `DATABASE_URL` secara default. Untuk menguji
snapshot sebelum cutover tanpa menyentuh database aplikasi, set `MIGRATION_DATABASE_NAME`
ke nama database staging yang sudah dibuat pada server PostgreSQL yang sama; koneksi
memakai host, kredensial, dan opsi SSL dari `DATABASE_URL`. Setelah verifikasi, lakukan
cutover secara terpisah dan hapus token impor.

Fondasi runtime async PostgreSQL ada di `postgres-db.js`: query terparameterisasi, transaksi
bersarang via savepoint, dan `search_path` yang dikunci per schema tenant di koneksi pool. Tesnya
memakai pool tiruan dan PGlite; sudah ada integrasi terbatas pada HTTP health check serta service
pilot Masukan & Kendala.
`postgres-sql.js` menangani placeholder `?`, `INSERT OR IGNORE`, dan `IFNULL` pada query yang
dialihkan melalui adapter; konstruksi yang belum setara (mis. `INSERT OR REPLACE` dan `json_each`)
ditolak secara eksplisit agar tidak diam-diam mengubah perilaku.
Jika `DATABASE_URL` tersedia, adapter dipasang di aplikasi dan endpoint terjaga Super Admin
`GET /api/super/postgres/health` menguji koneksi, transaksi, dan kesiapan schema template.

`npm run generate:postgres:schema` membuat `migrations/postgres/000-schema.sql` dari database
SQLite baru yang disiapkan di folder sementara; perintah ini tidak membuka database lokal
`data/`. Skema memuat control plane di `public` dan template struktur sekolah di
`tenant_template`. `postgres-db.js` dapat memprovisikan schema `tenant_<id>` dari template
tersebut dengan tabel/index terisolasi. Generator belum menjalankan SQL terhadap server PostgreSQL.

Untuk database impor yang sudah berisi `public` dan schema tenant, tetapi belum memiliki template,
`node scripts/generate-postgres-schema.js --tenant-template-only` membuat
`migrations/postgres/001-tenant-template.sql`. Berkas ini hanya membuat schema, tabel, dan index
`tenant_template` yang belum ada (`IF NOT EXISTS`); tidak menyalin data, mengubah tabel yang ada,
atau menghapus data. Tinjau berkas dan kondisi database sebelum menerapkannya secara terpisah.
Jika template sudah ada sebagian, periksa perbedaan strukturnya terlebih dahulu karena DDL ini
tidak memperbaiki kolom atau index yang sudah ada tetapi berbeda.

Pilot domain pertama tersedia untuk Masukan & Kendala melalui `POSTGRES_FEEDBACK=1`.
Dalam mode ini daftar, pembuatan, perubahan status/balasan, penghapusan, statistik halaman
Masukan, dan angka dashboard dibaca/ditulis pada schema tenant PostgreSQL. Tanpa flag, semua
operasi tetap memakai SQLite. Flag ini **hanya boleh diaktifkan setelah data feedback tenant
sudah diimpor dan schema target sudah dimigrasikan**; autentikasi, RBAC, audit, serta domain
lainnya masih memakai SQLite. Koneksi/tenant PostgreSQL yang gagal menghasilkan respons error
eksplisit, tidak ada fallback otomatis ke SQLite yang dapat membuat split-brain. Uji CRUD/
isolasi service dengan `npm run test:migrate:postgres`; tes ini memakai PGlite, bukan server
PostgreSQL Dokploy.

Jalur autentikasi bertahap dapat diuji dengan `POSTGRES_AUTH_STAGE=1` setelah `DATABASE_URL`
menunjuk ke database hasil impor. Mode ini memakai lookup akun, sesi, bootstrap Super Admin,
dashboard dan daftar/detail tenant, pembaruan profil Super Admin, serta perubahan status/reset sandi/nonaktif tenant,
paket, menu default (termasuk penerapan lintas schema tenant), legal, branding & kebijakan pendaftaran,
konfigurasi branding login publik,
tiket, pengumuman/maintenance, panduan, dan audit lewat PostgreSQL.
Fitur Login as Tenant juga mencari akun admin aktif pada schema PostgreSQL tenant,
membuat sesi tenant PostgreSQL, dan mencatat audit platform.
Polling pengumuman tenant melalui `GET /api/notifikasi` juga membaca control plane PostgreSQL.
Pendaftaran mandiri beserta verifikasi OTP kini memakai pengaturan PostgreSQL, gateway WhatsApp
PostgreSQL, provisioning tenant, dan sesi login otomatis; token OTP serta penghitung anti-spam masih
disimpan dalam memori proses seperti perilaku sebelumnya.
Panel pembayaran PostgreSQL dapat melihat pembayaran, membuat tagihan manual, dan memverifikasi atau
menolak pembayaran; akun sekolah dapat melihat info langganan, mengajukan pembayaran manual maupun
gateway, memeriksa status, dan menyelesaikan simulasi sandbox. Callback gateway dan webhook Kasera
bertanda tangan serta idempoten juga diproses di PostgreSQL. Pengaturan QRIS platform dibaca/disimpan
di PostgreSQL dan kredensial tetap disamarkan. Gateway WhatsApp Super Admin dapat dikonfigurasi,
diuji, dan log hasilnya disimpan di PostgreSQL. Pemeriksaan billing yang dijalankan melalui endpoint
Super Admin membuat invoice dan menangguhkan akun kedaluwarsa secara idempoten; pengingat H-7 dan
notifikasi penangguhan dikirim lewat gateway PostgreSQL jika aktif. Pengingat H-7 hanya ditandai
terkirim setelah provider menerima pesan dan dapat dicoba ulang setelah gagal; balasan tiket belum
mengirim WhatsApp. Dalam mode PostgreSQL, pemeriksaan billing otomatis berjalan saat startup dan
setiap menit, dengan pencegahan overlap dalam satu proses serta pencatatan error eksplisit.
Provisioning/penghapusan permanen tenant membuat schema terisolasi,
master seed lengkap, dan satu akun admin dalam transaksi; penghapusan permanen menghapus schema,
metadata terkait, dan sesi secara transaksional. Backup/restore dan rute operasional lain yang belum
dialihkan tetap mengembalikan 503 agar tidak membaca atau menulis SQLite secara tidak sengaja.
Perpanjangan manual tenant serta pengaturan/pemeriksaan domain custom tenant dan Super Admin juga
berjalan di PostgreSQL, termasuk validasi domain duplikat dan pencatatan hasil pemeriksaan DNS.
portal tiket PostgreSQL mendukung daftar, pembuatan, dan balasan dua arah dengan pembatasan tenant.
Bootstrap tenant, master/form-master, daftar/detail/simpan siswa, daftar/simpan kelas, serta
daftar/simpan kategori, daftar/pencatatan kejadian, buku penghubung (jurnal), dan catatan tindak
lanjut siswa, pemindahan kelas massal dan penghapusan siswa dengan arsip riwayat ke Kotak Sampah,
manajemen akun/izin (termasuk impor), serta profil akun sekolah sudah membaca dan
menulis schema tenant PostgreSQL dengan pemeriksaan akses. Template, pratinjau berbasis katalog
PostgreSQL, dan commit transaksional untuk impor siswa, kelas, serta kategori poin juga sudah
dialihkan; commit memvalidasi ulang kelas/wali/duplikat dan menulis audit. Pengaturan dasar, navigasi, dan
pemilihan tahun pelajaran aktif juga tersimpan di PostgreSQL. Daftar serta pembuatan/perubahan
tahun pelajaran, pratinjau kenaikan kelas, promosi siswa, kelulusan tingkat akhir, salin periodik
kelas tanpa memindahkan siswa pada tahun nonaktif, dan snapshot/audit promosi kini berjalan
transaksional di PostgreSQL. Pratinjau dampak dan penghapusan tahun nonaktif juga berjalan
di PostgreSQL; penghapusan dengan data terkait memerlukan konfirmasi paksa dan menyimpan snapshot
sebelum transaksi, termasuk data jadwal/absensi turunannya. Kotak Sampah PostgreSQL mendukung daftar, pemulihan, dan
penghapusan permanen dengan audit serta validasi konflik saat pemulihan. Penghapusan kategori
tunggal/massal dan penghapusan kelas tunggal/massal juga telah dialihkan; kelas dengan siswa aktif
ditolak dan data kelas yang dihapus masuk Kotak Sampah. Kategori otomatis absensi tetap dilindungi.
Pengaturan jenjang/format tingkat dan penerapan remap nama kelas berjalan transaksional di PostgreSQL.
Daftar/hapus berkas, statistik kuota, dan metadata hasil unggahan tenant juga memakai PostgreSQL; objek
tetap disimpan pada layanan media yang dikonfigurasi atau sebagai data URL pada mode lokal. Rekap poin
siswa (daftar, cetak, ekspor Excel/Word, dan surat panggilan/SP) membaca/menulis PostgreSQL dan menulis audit tenant.
Endpoint backup tenant JSON/ZIP/info/restore dan Telegram, serta backup/restore Super Admin lintas
schema, juga memakai PostgreSQL. Restore membuat snapshot sebelum transaksi, membatasi jumlah baris,
meredaksi kredensial pada arsip, memulihkan sequence identity, dan menghapus sesi setelah pemulihan.
Mode `POSTGRES_AUTH_STAGE` masih fail-closed untuk endpoint operasional lain yang belum dimigrasikan;
scheduler tenant berbasis SQLite juga dinonaktifkan pada mode ini agar tidak menulis data lama.
Pengaturan jadwal/absensi, matriks jadwal, slot tambah/ubah/pindah/duplikat/hapus, desain cetak,
impor/ekspor/cetak dan tautan publik jadwal kini memakai schema tenant PostgreSQL.
Pemetaan target jam guru, perhitungan pekan efektif dari kalender, dan penyimpanan target
per guru juga memakai PostgreSQL.
Master mata pelajaran mendukung daftar, simpan, hapus dengan pratinjau dampak/cascade lintas tahun
ajaran, serta template, pratinjau berbasis katalog PostgreSQL, dan commit impor transaksional.
Check-in dan jurnal guru, alur presensi siswa termasuk token publik, poin otomatis, agenda guru,
rekap presensi siswa/guru, rekap bulanan, peringkat, hapus riwayat dengan PIN/snapshot, serta
pengaturan dan pengiriman WA rekap Wali Kelas memakai PostgreSQL. Scheduler PostgreSQL menjalankan
ALFA otomatis dan rekap WA Wali Kelas; scheduler WA kelas legacy berbasis SQLite tidak berjalan
dalam mode ini. Kanal aduan, layanan BK, asesmen, bank soal, analisis, import/export, dan dokumen
BK/asesmen juga memakai PostgreSQL dengan validasi token publik, identitas, RBAC, dan isolasi tenant.
Monitoring KBM, pratinjau alur absensi/jurnal/dokumentasi, serta penonaktifan satu atau banyak rentang
KBM juga membaca dan menulis PostgreSQL tenant secara transaksional; kegagalan koneksi atau skema
mengembalikan error tanpa beralih ke SQLite. Pengajuan dan keputusan tukar jadwal hari yang sama
maupun lintas hari karena sakit/izin, guru efektif, riwayat, dan permintaan pembatalan juga memakai
PostgreSQL tenant dengan validasi sesi, transaksi, otorisasi, dan audit.
Daftar/riwayat guru pengganti, kandidat, penunjukan, pembatalan, pemulihan status izin guru asal,
serta pembersihan presensi/jurnal pengganti juga telah dialihkan ke PostgreSQL tenant.
AI timetable kini membaca konfigurasi dan master tenant PostgreSQL, menyimpan batasan guru/beban/ruang,
membuat pratinjau, dan menerapkan jadwal secara transaksional dengan cascade absensi, validasi bentrok,
audit, serta fail-closed. Generator legacy juga mempertahankan slot lama saat mode tambah (termasuk
`kelas_ids` yang sudah berbentuk array) sehingga pengulangan pratinjau tidak membuat slot duplikat.
Kalender Akademik sudah mendukung daftar, simpan massal per rentang/hari, hapus satu/rentang,
pengaturan semester/warna/pengawas, serta cetak/PDF, ekspor Excel, dan ekspor Word dari schema tenant
PostgreSQL. Seluruh dokumen memakai sumber data dan identitas sekolah PostgreSQL yang sama, memeriksa
izin lihat kalender, dan mencatat audit tenant; kegagalan database tetap fail-closed.
Mode ini **bukan cutover dan tidak boleh dipakai untuk deployment pengguna**. Tes `postgres-auth`
dan `postgres-control-plane` memakai PGlite dengan schema yang sama; tes billing mencakup checkout,
pelunasan sandbox, serta webhook Kasera bertanda tangan dan deduplikasi. `npm run test:migrate:postgres`
mencakup tes CRUD tenant, promosi/salin kelas, jadwal, kalender akademik, AI timetable, absensi,
monitoring KBM, tukar jadwal, guru pengganti, rekap, BK/asesmen, dan backup/restore PostgreSQL. Tes akademik baru mencakup transaksi,
otorisasi, audit, pemulihan/pembersihan data turunan, alur same-day/lintas-hari, pratinjau, serta
fail-closed saat tabel tenant tidak tersedia.
Tes PGlite belum menggantikan validasi baca/tulis terhadap data impor Dokploy. Probe read-only
terakhir ke database Dokploy gagal dengan `ENOTFOUND`; koneksi target harus berhasil sebelum cutover.

**Pilot feedback bukan migrasi penuh dan belum membuktikan kompatibilitas Dokploy.**
Jangan arahkan deployment aktif ke PostgreSQL sebelum data sudah diimpor dan seluruh domain,
autentikasi/control plane, backup/restore, serta migrasi schema selesai diuji terhadap PostgreSQL
target.

Kuota penyimpanan aplikasi bawaan adalah **5 GB (5120 MB)**. Migrasi otomatis menaikkan nilai
lama yang masih tepat 1 GB; kuota lain yang sudah dikustomisasi tetap dipertahankan. Kuota ini
adalah indikator penyimpanan aplikasi, terpisah dari kapasitas Railway Volume yang dikonfigurasi
di dashboard Railway.

Pada instalasi baru, halaman login akan mengisi otomatis kode sekolah bila hanya ada satu sekolah.
Untuk beberapa sekolah, pilih kode dari saran pada kolom Kode Sekolah. Akun administrator awal
adalah `admin` dengan kata sandi `admin123`; segera ubah kata sandi setelah berhasil masuk.

## Import data dari Excel

Tersedia di beberapa modul (tombol **Template Excel** + **Import**):

| Modul | Template | Kolom |
|---|---|---|
| Data Siswa | `/api/siswa-template.xlsx` | NAMA, NIS, NISN, KELAS, JK, TGL LAHIR, NO HP |
| Data Kelas | `/api/kelas-template.xlsx` | NAMA KELAS, TINGKAT, JURUSAN, WALI KELAS |
| Akun Pengguna | `/api/users-template.xlsx` | NAMA, JABATAN, USERNAME, ROLE, NIP, NO HP, KATA SANDI |
| **Kategori Poin** | `/api/kategori-template.xlsx` | NAMA KATEGORI, JENIS (Pelanggaran/Prestasi), POIN, KETERANGAN |

Alur semua import sama: unduh template → unggah berkas (xlsx/csv) → **pratinjau** dengan validasi &
deteksi duplikat → **Simpan** (hanya baris valid; baris ganda/error dilewati). Import Kategori Poin
idempoten: mengulang import berkas yang sama tidak membuat kategori dobel.

## Akun contoh (ubah di menu Akun Pengguna)

| Role | Username | Sandi |
|---|---|---|
| Administrator | `admin` | `admin123` |
| Kepala Sekolah | `kepsek` | `kepsek123` |
| Guru BK | `bk` | `bk12345` |
| Guru Kesiswaan | `kesiswaan` | `kesiswaan123` |
| Wali Kelas | `wali1` / `wali2` / `wali3` | `wali123` |
| Guru Mata Pelajaran | `guru` | `guru123` |
| Guru Umum (piket) | `guruumum` | `guruumum123` |
| Tenaga Administrasi (TU) | `tu` | `tu123456` |
