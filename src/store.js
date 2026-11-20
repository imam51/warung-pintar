/**
 * store.js — Penyimpanan data Warung Pintar.
 *
 * Backend utama: Firestore (bila Firebase tersambung).
 * Fallback: localStorage di perangkat (mode offline). Fallback ini
 * HANYA menyimpan data stok/transaksi — bukan mock AI dan bukan data
 * palsu. Bila Firestore gagal (mis. tidak ada internet atau aturan
 * belum mengizinkan), aplikasi tetap bisa dipakai dan menampilkan
 * status "Mode offline".
 *
 * Koleksi Firestore (lihat firestore.rules untuk validasi lengkap):
 * - items: { uid, nama, stok, hargaBeli, hargaJual, ambangMenipis, updatedAt }
 * - transactions: { uid, jenis: 'jual'|'beli', itemId, nama, jumlah,
 *     hargaSatuan, hargaBeli, total, tanggal, createdAt }
 *
 * Semua dokumen membawa `uid` pemilik (Auth anonim) dan semua query
 * memfilter `where('uid', '==', uid)` — sorting dilakukan di sisi klien
 * supaya tidak butuh composite index. Tanpa uid (auth belum aktif /
 * gagal), aplikasi jatuh ke mode lokal.
 *
 * CATATAN KEAMANAN: Firestore proyek ini masih memakai aturan test mode
 * yang kedaluwarsa 18 Des 2026 (lihat README). Jangan ubah mode/rules
 * tanpa memberi tahu pemilik proyek.
 */
import {
  collection,
  doc,
  getDocs,
  setDoc,
  deleteDoc,
  query,
  where,
} from 'firebase/firestore';
import {
  getDb,
  getCurrentUid,
  getAuthClient,
  getAppCheckToken,
  ensureAuthUid,
  isAuthUnavailable,
} from './firebase.js';
import { firebaseConfig } from './firebase-config.js';

const LS_ITEMS = 'warung-pintar:items';
const LS_TX = 'warung-pintar:transactions';
const LS_SEEDED = 'warung-pintar:seeded';

export const LOW_STOCK_DEFAULT = 5;

let useLocal = !getDb();
let degraded = false;
let cachedUid = null;

const FIRESTORE_TIMEOUT_MS = 8000;

// Batasi waktu tunggu Firestore: warung sering internetnya lemot, dan
// di lingkungan pengujian egress bisa lambat. Bila Firestore tidak
// menjawab dalam batas ini, aplikasi langsung jatuh ke mode lokal
// (localStorage) supaya UI tidak menggantung.
function withTimeout(promise, ms = FIRESTORE_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Firestore timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** UID pemilik (Auth anonim), ditunggu sebentar; null bila auth tidak tersedia. */
async function ownerUid() {
  if (cachedUid) return cachedUid;
  const live = getCurrentUid();
  if (live) {
    cachedUid = live;
    return live;
  }
  // Auth belum siap / sempat gagal: jangan spam percobaan tiap operasi —
  // jeda 60 detik sebelum mencoba lagi. ensureAuthUid sendiri sudah
  // menunggu sign-in selesai (bukan timer buta), jadi null di sini
  // artinya auth benar-benar belum bisa dipakai saat ini.
  if (Date.now() < authCooldownUntil) return null;
  const uid = await ensureAuthUid();
  if (uid) {
    cachedUid = uid;
    return uid;
  }
  authCooldownUntil = Date.now() + AUTH_RETRY_COOLDOWN_MS;
  return null;
}

// Batas jeda antar percobaan auth ulang (lihat ownerUid).
const AUTH_RETRY_COOLDOWN_MS = 60000;
let authCooldownUntil = 0;

function newId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function loadLocal(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveLocal(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Penyimpanan penuh/diblokir — abaikan, data tetap di memori sesi ini.
  }
}

/** Data contoh untuk demo pertama (ditandai di README sebagai data contoh). */
const SEED_ITEMS = [
  { nama: 'Gula Pasir 1kg', stok: 8, hargaBeli: 17500, hargaJual: 21000, ambangMenipis: 5 },
  { nama: 'Minyak Goreng 1L', stok: 3, hargaBeli: 38500, hargaJual: 44000, ambangMenipis: 5 },
  { nama: 'Kopi Sachet (renceng)', stok: 12, hargaBeli: 9500, hargaJual: 12000, ambangMenipis: 5 },
  { nama: 'Mie Instan Goreng', stok: 4, hargaBeli: 3200, hargaJual: 4000, ambangMenipis: 5 },
  { nama: 'Teh Celup (kotak)', stok: 9, hargaBeli: 6500, hargaJual: 8000, ambangMenipis: 5 },
];

function seedIfEmpty(items) {
  if (items.length > 0 || loadLocal(LS_SEEDED, false)) return items;
  const seeded = SEED_ITEMS.map((i) => ({ ...i, id: newId(), updatedAt: Date.now() }));
  saveLocal(LS_ITEMS, seeded);
  saveLocal(LS_SEEDED, true);
  return seeded;
}

export function isOfflineMode() {
  return useLocal;
}

export function isDegraded() {
  return degraded;
}

function todayKey(d = null) {
  // Format lokal YYYY-MM-DD (zona waktu perangkat). Tanpa argumen,
  // tanggal diambil dari jam SERVER bila offset-nya sudah diketahui
  // (lihat serverOffsetMs di bawah), supaya ringkasan harian memakai
  // hari yang sama dengan tanggal transaksi yang tersimpan.
  const date = d || new Date(Date.now() + (serverOffsetMs ?? 0));
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/* --------------------- Waktu server (bukan jam perangkat) --------------------- */

// CATATAN PENTING — kenapa tanggal TIDAK ditulis dengan
// FieldValue.serverTimestamp():
// firestore.rules (sudah ter-deploy, dan TIDAK BOLEH diubah dalam tugas
// ini) mewajibkan `tanggal` berupa string YYYY-MM-DD dan `createdAt`
// berupa int epoch — nilai serverTimestamp() akan DITOLAK rules dan semua
// tulis transaksi gagal (aplikasi lalu jatuh ke mode lokal). Sebagai
// gantinya, jam server diambil sekali per sesi lewat `readTime` dari
// Firestore REST API (runQuery, read-only, memakai token user sendiri),
// lalu selisihnya dengan jam perangkat disimpan sebagai offset dan
// dipakai untuk semua tanggal transaksi. Gagal/offline -> fallback ke jam
// perangkat (perilaku lama), dicatat di console — tidak pernah lebih
// buruk dari sebelumnya.
let serverOffsetMs = null; // selisih jam server - jam perangkat (ms)
let serverTimePromise = null;
let serverTimeOk = false; // true bila offset berasal dari jam server asli
let serverTimeCheckedAt = 0;
const SERVER_TIME_RETRY_MS = 60000;
const SERVER_TIME_TIMEOUT_MS = 5000;

/** Jam server (ms epoch) lewat readTime REST runQuery; null bila gagal. */
async function fetchServerTime(uid) {
  const auth = getAuthClient();
  const user = auth ? auth.currentUser : null;
  if (!user) return null;
  try {
    const token = await user.getIdToken();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    // Bila Firestore menegakkan App Check, sertakan tokennya — tanpa
    // ini lookup ditolak dan tanggal jatuh ke jam perangkat.
    const appCheckToken = await getAppCheckToken();
    if (appCheckToken) headers['X-Firebase-AppCheck'] = appCheckToken;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SERVER_TIME_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(
        `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents:runQuery`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            structuredQuery: {
              from: [{ collectionId: 'transactions' }],
              where: {
                fieldFilter: {
                  field: { fieldPath: 'uid' },
                  op: 'EQUAL',
                  value: { stringValue: uid },
                },
              },
              limit: 1,
            },
          }),
          signal: controller.signal,
        },
      );
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return null;
    const text = await res.text();
    // Respons runQuery: array JSON (pretty-printed) berisi objek-objek
    // RunQueryResponse; tiap objek membawa readTime. Bentuk lain (satu
    // JSON per baris) tetap ditangani sebagai fallback.
    const candidates = [];
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) candidates.push(...parsed);
      else if (parsed && typeof parsed === 'object') candidates.push(parsed);
    } catch {
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          candidates.push(JSON.parse(trimmed));
        } catch {
          // Baris bukan JSON utuh — lanjut ke baris berikutnya.
        }
      }
    }
    for (const obj of candidates) {
      if (obj && obj.readTime) {
        const serverMs = Date.parse(obj.readTime);
        if (Number.isFinite(serverMs)) return serverMs;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Selisih jam server vs perangkat (ms); dihitung sekali per sesi. */
async function serverOffset(uid) {
  if (serverOffsetMs !== null) {
    // Bila lookup sebelumnya GAGAL (fallback 0) dan sudah lewat jeda,
    // izinkan hitung ulang — internet mungkin sudah pulih.
    if (!serverTimeOk && Date.now() - serverTimeCheckedAt > SERVER_TIME_RETRY_MS) {
      serverTimePromise = null;
      serverOffsetMs = null;
    } else {
      return serverOffsetMs;
    }
  }
  if (!serverTimePromise) {
    serverTimePromise = (async () => {
      const serverMs = await fetchServerTime(uid);
      serverTimeCheckedAt = Date.now();
      if (serverMs === null) {
        serverTimeOk = false;
        return 0;
      }
      serverTimeOk = true;
      return serverMs - Date.now();
    })();
  }
  serverOffsetMs = await serverTimePromise;
  return serverOffsetMs ?? 0;
}

/**
 * Hitung offset jam server di background (fire-and-forget, dipanggil
 * saat aplikasi mulai) supaya biasanya sudah siap sebelum transaksi
 * pertama dicatat. Tidak pernah memblokir UI.
 */
export function warmUpServerTime() {
  ownerUid()
    .then((uid) => {
      if (uid) return serverOffset(uid);
      return 0;
    })
    .catch(() => {
      // Abaikan — addTransaction akan fallback ke jam perangkat.
    });
}

/** Offset jam server yang sudah diketahui (ms), atau null bila belum. */
export function getServerTimeOffsetMs() {
  return serverOffsetMs;
}

/** Label ramah untuk tanggal transaksi di UI. */
export function formatTanggal(tanggal) {
  if (!tanggal || typeof tanggal !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
    // Dokumen lama / tanggal belum tersinkron: jangan tampilkan mentah.
    return 'Waktu belum tersinkron';
  }
  if (tanggal === todayKey()) return 'Hari ini';
  return tanggal;
}

/* ------------------------------ ITEMS ------------------------------ */

export async function listItems() {
  const db = getDb();
  if (db && !useLocal) {
    const uid = await ownerUid();
    if (!uid) {
      console.warn('[Warung Pintar] Belum masuk (anonim), pakai data lokal.');
      degraded = true;
      // Sama seperti listTransactions: jangan kunci mode lokal hanya
      // karena auth belum siap — kecuali auth ditolak definitif.
      if (isAuthUnavailable()) useLocal = true;
    } else {
      try {
        const snap = await withTimeout(
          getDocs(query(collection(db, 'items'), where('uid', '==', uid))),
        );
        // Sort di klien (berdasarkan nama) supaya tidak butuh composite index.
        const items = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => String(a.nama || '').localeCompare(String(b.nama || ''), 'id'));
        if (items.length > 0) return items;
        if (loadLocal(LS_SEEDED, false)) return items; // user sengaja mengosongkan
        // Koleksi masih kosong: isi data contoh supaya demo pertama
        // langsung terlihat (ditandai di README sebagai data contoh).
        const seeded = SEED_ITEMS.map((i) => ({
          ...i,
          id: newId(),
          updatedAt: Date.now(),
        }));
        try {
          await Promise.all(
            seeded.map((s) => {
              const { id, ...data } = s;
              return withTimeout(setDoc(doc(db, 'items', id), { ...data, uid }));
            }),
          );
          saveLocal(LS_SEEDED, true);
          return seeded;
        } catch (seedErr) {
          // Seed ke Firestore gagal (mis. backend tak terjangkau):
          // JANGAN kembalikan daftar kosong — jatuh ke seed lokal di bawah.
          console.warn('[Warung Pintar] Seed Firestore gagal, pakai data lokal:', seedErr);
          degraded = true;
          useLocal = true;
        }
      } catch (err) {
        console.warn('[Warung Pintar] Firestore gagal dibaca, pakai data lokal:', err);
        degraded = true;
        useLocal = true;
      }
    }
  }
  return seedIfEmpty(loadLocal(LS_ITEMS, []));
}

export async function saveItem(item) {
  const db = getDb();
  const uid = db && !useLocal ? await ownerUid() : null;
  const data = {
    nama: item.nama,
    stok: Number(item.stok) || 0,
    hargaBeli: Number(item.hargaBeli) || 0,
    hargaJual: Number(item.hargaJual) || 0,
    ambangMenipis: Number(item.ambangMenipis) || LOW_STOCK_DEFAULT,
    updatedAt: Date.now(),
  };
  if (db && !useLocal && uid) {
    try {
      const id = item.id || newId();
      await withTimeout(setDoc(doc(db, 'items', id), { ...data, uid }));
      return { ...data, uid, id };
    } catch (err) {
      console.warn('[Warung Pintar] Firestore gagal simpan, pakai data lokal:', err);
      degraded = true;
      useLocal = true;
    }
  }
  const items = loadLocal(LS_ITEMS, []);
  const id = item.id || newId();
  const idx = items.findIndex((i) => i.id === id);
  const saved = { ...data, id };
  if (idx >= 0) items[idx] = saved;
  else items.push(saved);
  saveLocal(LS_ITEMS, items);
  return saved;
}

export async function deleteItem(id) {
  const db = getDb();
  if (db && !useLocal && (await ownerUid())) {
    try {
      await withTimeout(deleteDoc(doc(db, 'items', id)));
    } catch (err) {
      console.warn('[Warung Pintar] Firestore gagal hapus, hapus lokal:', err);
      degraded = true;
      useLocal = true;
    }
  }
  const items = loadLocal(LS_ITEMS, []).filter((i) => i.id !== id);
  saveLocal(LS_ITEMS, items);
}

/* --------------------------- TRANSACTIONS --------------------------- */

export async function listTransactions() {
  const db = getDb();
  if (db && !useLocal) {
    const uid = await ownerUid();
    if (!uid) {
      // Auth belum siap (bukan ditolak definitif): pakai data lokal
      // untuk panggilan ini saja, JANGAN kunci useLocal — percobaan
      // berikutnya (setelah cooldown 60 dtk) bisa kembali ke Firestore.
      degraded = true;
      if (isAuthUnavailable()) useLocal = true;
    } else {
      try {
        const snap = await withTimeout(
          getDocs(query(collection(db, 'transactions'), where('uid', '==', uid))),
        );
        // Sort di klien (terbaru dulu) supaya tidak butuh composite index.
        return snap.docs
          .map((d) => normalizeTx({ id: d.id, ...d.data() }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      } catch (err) {
        console.warn('[Warung Pintar] Firestore gagal dibaca, pakai data lokal:', err);
        degraded = true;
        useLocal = true;
      }
    }
  }
  return loadLocal(LS_TX, [])
    .map(normalizeTx)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * Normalisasi transaksi saat dibaca: dokumen lama (atau yang tanggalnya
 * belum tersinkron) tidak boleh membuat UI tampil aneh — tanggal yang
 * hilang/invalid dianggap hari ini, createdAt yang hilang jadi 0.
 * Normalisasi hanya di memori baca; dokumen Firestore TIDAK ditulis
 * ulang (transaksi immutable menurut firestore.rules).
 */
function normalizeTx(tx) {
  const tanggal =
    typeof tx.tanggal === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tx.tanggal)
      ? tx.tanggal
      : todayKey();
  return {
    ...tx,
    tanggal,
    createdAt: Number(tx.createdAt) || 0,
  };
}

export async function addTransaction(tx) {
  const db = getDb();
  const uid = db && !useLocal ? await ownerUid() : null;
  // Tanggal transaksi dari JAM SERVER, bukan jam perangkat (yang bisa
  // miring): offset dihitung sekali per sesi lewat readTime REST
  // (lihat serverOffset). Bila belum sempat dihitung (transaksi
  // pertama), tunggu sebentar (maks. 5 dtk); gagal -> pakai jam
  // perangkat seperti sebelumnya. `tanggal` tetap string YYYY-MM-DD
  // dan `createdAt` tetap int epoch — sesuai firestore.rules.
  let offset = 0;
  if (db && !useLocal && uid) {
    try {
      offset = await Promise.race([
        serverOffset(uid),
        new Promise((resolve) => setTimeout(() => resolve(0), 5000)),
      ]);
    } catch {
      offset = 0;
    }
  }
  const now = Date.now() + offset;
  const data = {
    jenis: tx.jenis, // 'jual' | 'beli'
    itemId: tx.itemId || null,
    nama: tx.nama,
    jumlah: Number(tx.jumlah) || 0,
    hargaSatuan: Number(tx.hargaSatuan) || 0,
    hargaBeli: Number(tx.hargaBeli) || 0,
    total: Number(tx.total) || 0,
    tanggal: tx.tanggal || todayKey(new Date(now)),
    createdAt: now,
  };
  if (db && !useLocal && uid) {
    try {
      const id = newId();
      await withTimeout(setDoc(doc(db, 'transactions', id), { ...data, uid }));
      return { ...data, uid, id };
    } catch (err) {
      console.warn('[Warung Pintar] Firestore gagal simpan, pakai data lokal:', err);
      degraded = true;
      useLocal = true;
    }
  }
  const list = loadLocal(LS_TX, []);
  const saved = { ...data, id: newId() };
  list.push(saved);
  saveLocal(LS_TX, list);
  return saved;
}

/* ---------------------------- RINGKASAN ----------------------------- */

/** Ringkasan hari ini: pemasukan, pengeluaran, perkiraan untung. */
export function summarizeDay(transactions, dateKey = todayKey()) {
  const day = transactions.filter((t) => t.tanggal === dateKey);
  let pemasukan = 0;
  let pengeluaran = 0;
  let untung = 0;
  for (const t of day) {
    if (t.jenis === 'jual') {
      pemasukan += t.total;
      untung += t.total - (t.jumlah || 0) * (t.hargaBeli || 0);
    } else if (t.jenis === 'beli') {
      pengeluaran += t.total;
    }
  }
  return { pemasukan, pengeluaran, untung, jumlahTransaksi: day.length, transaksi: day };
}

/** Barang menipis + saran jumlah beli + perkiraan untung. */
export function restockSuggestions(items) {
  return items
    .filter((i) => i.stok <= (i.ambangMenipis ?? LOW_STOCK_DEFAULT))
    .map((i) => {
      const saranBeli = Math.max(10 - i.stok, 5);
      const margin = Math.max((i.hargaJual || 0) - (i.hargaBeli || 0), 0);
      return { ...i, saranBeli, perkiraanUntung: saranBeli * margin };
    })
    .sort((a, b) => a.stok - b.stok);
}
