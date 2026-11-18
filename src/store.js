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
import { getDb, getCurrentUid, waitForAuthUid } from './firebase.js';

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
  const uid = getCurrentUid() || (await waitForAuthUid());
  if (uid) cachedUid = uid;
  return uid;
}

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

function todayKey(d = new Date()) {
  // Format lokal YYYY-MM-DD (zona waktu perangkat).
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/* ------------------------------ ITEMS ------------------------------ */

export async function listItems() {
  const db = getDb();
  if (db && !useLocal) {
    const uid = await ownerUid();
    if (!uid) {
      console.warn('[Warung Pintar] Belum masuk (anonim), pakai data lokal.');
      degraded = true;
      useLocal = true;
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
      degraded = true;
      useLocal = true;
    } else {
      try {
        const snap = await withTimeout(
          getDocs(query(collection(db, 'transactions'), where('uid', '==', uid))),
        );
        // Sort di klien (terbaru dulu) supaya tidak butuh composite index.
        return snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      } catch (err) {
        console.warn('[Warung Pintar] Firestore gagal dibaca, pakai data lokal:', err);
        degraded = true;
        useLocal = true;
      }
    }
  }
  return loadLocal(LS_TX, []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function addTransaction(tx) {
  const db = getDb();
  const uid = db && !useLocal ? await ownerUid() : null;
  const data = {
    jenis: tx.jenis, // 'jual' | 'beli'
    itemId: tx.itemId || null,
    nama: tx.nama,
    jumlah: Number(tx.jumlah) || 0,
    hargaSatuan: Number(tx.hargaSatuan) || 0,
    hargaBeli: Number(tx.hargaBeli) || 0,
    total: Number(tx.total) || 0,
    tanggal: tx.tanggal || todayKey(),
    createdAt: Date.now(),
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
