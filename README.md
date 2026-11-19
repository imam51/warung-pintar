# Warung Pintar — Asisten AI buat Pemilik Warung

Aplikasi web untuk pemilik warung kelontong: foto nota belanja atau ketik
catatan stok, AI mengubahnya jadi daftar barang, lalu ada saran restock
dan ringkasan harian (pemasukan, pengeluaran, perkiraan untung).

Dibangun untuk **#BuildHybridAI 2026** (Devpost/Firebase). Solo, platform
Web. Deadline submit: **1 Desember 2026, 05:00 WIB**.

## Cara kerja hybrid (Firebase AI Logic)

Aplikasi memakai **Firebase AI Logic** dengan mode hybrid:

| Tugas | Mode | Model cloud | Keterangan |
|---|---|---|---|
| Ekstraksi nota (foto/teks) | `PREFER_ON_DEVICE` | gemini-3.5-flash-lite (default) | Gemini Nano di perangkat bila tersedia; otomatis fallback ke cloud bila tidak |
| Analisis restock | `PREFER_IN_CLOUD` | gemini-3.5-flash-lite (override `inCloudParams`) | Switch dari gemini-3.8-flash 19 Nov 2026 (kuota flash 20 req/hari habis → 429); fallback on-device bila cloud tak tersedia |

Nama model bisa diubah tanpa deploy lewat **Remote Config**
(parameter `cloud_model` / `analysis_model`, lihat
`remote_config.json`; default lokal di `src/remote-config.js`).
Sebelum request pertama, aplikasi mengecek ketersediaan Gemini Nano
(`LanguageModel.availability()`) dan memulai pre-download dengan
progres di UI bila statusnya `downloadable` — jangan sampai request
pertama user yang diam-diam memicu download bermenit-menit.

Setiap jawaban AI menampilkan **dari mana ia diproses** — label
"On-device (Gemini Nano)" atau "Cloud (Gemini)" — dibaca dari
`response.inferenceSource` milik Firebase AI Logic SDK. Tidak ada mock:
bila AI gagal, aplikasi menampilkan pesan error yang jelas dan
menawarkan input manual, bukan hasil palsu.

Model cloud: **gemini-3.5-flash-lite** (ekstraksi dan analisis restock) — nama model saat ini menurut
[halaman model Firebase AI Logic](https://firebase.google.com/docs/ai-logic/models.md.txt),
diakses 18 Nov 2026; "featured", billing tidak diperlukan (paket Spark).
Model Gemini 2.x sudah tidak dipakai (shutdown) dan model 4.x tidak
dipakai (butuh Blaze). Panggilan AI memakai
`useLimitedUseAppCheckTokens: true` (replay protection App Check,
wajib untuk model generatif — tanpanya request gagal HTTP 403).

Detail implementasi ada di `src/ai.js` dan `src/firebase.js`. API yang dipakai mengikuti
skill **firebase-ai-logic-basics v1.0.1** (repo resmi Google
firebase/agent-skills) + dokumentasi resmi Firebase AI Logic untuk Web:
`getAI` + `GoogleAIBackend`, `getGenerativeModel` dengan `model` +
`InferenceMode`, `initializeDeviceModel()` (dipanggil setelah klik
tombol, sesuai syarat Prompt API Chrome), `generateContent()` dengan
teks dan/atau gambar (inlineData JPEG/PNG), dan structured output
(JSON Schema) untuk hasil ekstraksi.

## Fitur

1. **Catat dengan AI** — foto nota (kamera/galeri HP) atau ketik catatan
   → AI ekstrak jadi daftar barang (nama, jumlah, harga beli/jual).
   Hasil bisa diedit sebelum disimpan ke stok.
2. **Stok** — daftar barang tersimpan di Firestore, bisa tambah manual,
   ubah, tambah/kurangi jumlah, hapus (dengan konfirmasi). Stok menipis
   (≤ ambang, default 5) ditandai "Menipis".
3. **Jualan & Belanja** — catat penjualan (stok berkurang, pemasukan
   tercatat) dan belanja/kulakan (stok bertambah, pengeluaran tercatat).
4. **Ringkasan harian** — pemasukan, pengeluaran, perkiraan untung,
   daftar transaksi hari ini, saran restock + analisis AI.
5. **Desain mobile-first** — terang, tombol besar (≥44px), navigasi
   bawah, Bahasa Indonesia.

## Menjalankan

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # hasil di dist/
npm run preview  # sajikan hasil build
```

UI test (Playwright, lihat `scripts/playtest.py`):

```bash
python3 ~/workspace/custom-skills/webapp-testing/scripts/with_server.py \
  --server "npm run dev" --port 5173 \
  -- ~/workspace/.venv-playwright/bin/python scripts/playtest.py
```

## Firebase

- Proyek: **warung-pintar-bec7e** ("Warung Pintar"), paket **Spark
  (gratis)**, tanpa Analytics.
- Config ada di `src/firebase-config.js` (satu-satunya tempat config).
- Firestore aktif. App Check memakai **debug token** (diterima untuk
  submission): token debug tercetak di console browser saat aplikasi
  dibuka — daftarkan di Firebase console (Security > App Check > Apps >
  Manage debug tokens) agar request cloud diterima saat enforcement
  aktif. Supaya token stabil antar sesi, isi `VITE_APPCHECK_DEBUG_TOKEN`
  di file `.env` lokal (lihat `.env.example`; file `.env` di-gitignore
  dan tidak boleh di-commit).
- **Provisioning AI Logic:** sebelum panggilan AI pertama, layanan
  Firebase AI Logic harus diaktifkan di proyek dengan
  `npx -y firebase-tools@latest init ailogic` (Firebase CLI, login
  manual). Tanpa ini, panggilan AI gagal `PERMISSION_DENIED`. Bila tes
  AI mengembalikan error itu, jalankan perintah tersebut di direktori
  proyek, lalu coba lagi.
- **Auth anonim:** aplikasi masuk otomatis sebagai pengguna anonim
  (tanpa email/password) supaya tiap perangkat hanya melihat datanya
  sendiri. **Aktifkan dulu** di Firebase console (Authentication >
  Sign-in method > Anonymous) — bila belum aktif, aplikasi tetap jalan
  dalam mode lokal.

### ⚠️ Catatan keamanan — aturan Firestore

Firestore proyek ini masih memakai **aturan test mode** yang
**kedaluwarsa 18 Desember 2026**. File `firestore.rules` di repo ini
sudah berisi **aturan prototipe** penggantinya: default deny, akses
hanya untuk pemilik (uid anonim), validasi skema ketat di create dan
update, buku kas `transactions` tidak bisa diubah/dihapus. Aturan itu
**belum di-deploy** — langkahnya (butuh login Firebase CLI):

```bash
# 1. Aktifkan Anonymous di console (lihat di atas), lalu:
npx -y firebase-tools@latest deploy --only firestore:rules --dry-run  # cek sintaks
npx -y firebase-tools@latest deploy --only firestore:rules            # deploy
```

**Jangan ubah mode atau aturan tanpa memberi tahu pemilik proyek.**
Aturan prototipe ini perlu direview sebelum dipakai luas (lihat
komentar di `firestore.rules` + hasil auditnya di laporan build).

## Deploy (Firebase Hosting)

Aplikasi ini SPA statis (hasil `npm run build` di `dist/`). Konfigurasi
hosting sudah ada di `firebase.json` (public `dist`, rewrite SPA).
Deploy dilakukan manual (belum pernah di-deploy):

```bash
npm run build
npx -y firebase-tools@latest deploy --only hosting
```

Untuk uji coba sebelum deploy, bisa pakai preview channel:
`npx -y firebase-tools@latest hosting:channel:deploy pratinjau`.

## Data contoh

Saat pertama kali dibuka (dan stok masih kosong), aplikasi mengisi 5
barang contoh (Gula, Minyak, Kopi, Mie, Teh) supaya demo langsung
terlihat. Hapus/edit dari tab Stok bila tidak diperlukan.

## Batasan yang diketahui

- Model on-device (Gemini Nano) hanya tersedia di **Chrome Desktop
  139+** dengan flag `#prompt-api-for-gemini-nano-multimodal-input`.
  Di browser/HP lain, aplikasi otomatis memakai cloud.
- Pengujian headless (Playwright Chromium) tidak punya model on-device,
  jadi alur AI di sana selalu menguji jalur **cloud**. Chromium di VM
  ini juga tidak bisa memakai egress proxy runtime secara langsung —
  playtest memakai shim lokal `scripts/egress-shim.py` (127.0.0.1:3129,
  hanya alat tes) agar browser bisa mencapai Google APIs.
- Panggilan cloud memerlukan App Check debug token yang sudah
  didaftarkan di console; bila belum, cloud mengembalikan error dan
  aplikasi menampilkannya (bukan diam-diam memakai hasil palsu).
  **Catatan:** token debug yang tercetak di console bersifat sementara
  (berubah tiap kali data situs dibersihkan) — daftarkan token yang
  sedang aktif, atau isi `VITE_APPCHECK_DEBUG_TOKEN` di `.env` lokal.
- Remote Config: bila template belum di-deploy di console, aplikasi
  memakai nama model default lokal — perilaku sama, hanya nama model
  tidak bisa diubah dari jauh sampai template di-deploy.

## Lisensi

Apache-2.0 — lihat `LICENSE`.
