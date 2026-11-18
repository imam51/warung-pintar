/**
 * firebase.js — Inisialisasi Firebase (app, App Check, Firestore, AI Logic).
 *
 * Proyek: warung-pintar-bec7e (Spark, tanpa Analytics).
 * Config asli sudah terisi di src/firebase-config.js.
 *
 * Bila inisialisasi gagal (misal tidak ada internet), app/db/ai bernilai
 * null dan UI menampilkan status "Firebase tidak tersambung". Data stok
 * tetap bisa dipakai lewat penyimpanan lokal (localStorage) sebagai
 * fallback offline — itu penyimpanan data, BUKAN mock AI. Tidak ada lagi
 * kode mock AI di aplikasi ini.
 */
import { initializeApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaV3Provider } from 'firebase/app-check';
import { getFirestore } from 'firebase/firestore';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import { getAI, GoogleAIBackend } from 'firebase/ai';
import { firebaseConfig, recaptchaSiteKey, isConfigured } from './firebase-config.js';

let app = null;
let db = null;
let ai = null;
let auth = null;
let appCheckReady = false;
let initError = null;
// Janji yang selesai begitu status auth pertama diketahui (uid atau null).
let authReadyPromise = null;

if (isConfigured()) {
  try {
    app = initializeApp(firebaseConfig);

    // App Check: debug provider untuk development/submission.
    // Pola dari skill firebase-ai-logic-basics (usage_patterns_web.md):
    // set self.FIREBASE_APPCHECK_DEBUG_TOKEN SEBELUM initializeAppCheck.
    // Token bisa distabilkan lewat env lokal VITE_APPCHECK_DEBUG_TOKEN
    // (file .env, gitignored — lihat .env.example); fallback `true`
    // membuat SDK mencetak token baru di console browser. JANGAN PERNAH
    // commit token debug ke version control. Token harus didaftarkan di
    // Firebase console (Security > App Check > Apps > Manage debug
    // tokens) agar request cloud diterima saat enforcement aktif.
    // Untuk submission hackathon, debug token diterima.
    try {
      self.FIREBASE_APPCHECK_DEBUG_TOKEN =
        import.meta.env.VITE_APPCHECK_DEBUG_TOKEN || true;
      initializeAppCheck(app, {
        provider: new ReCaptchaV3Provider(recaptchaSiteKey || 'debug-token-only'),
        isTokenAutoRefreshEnabled: true,
      });
      appCheckReady = true;
    } catch (err) {
      console.warn('[Warung Pintar] App Check gagal diinisialisasi:', err);
    }

    db = getFirestore(app);

    // Auth anonim (firebase-auth-basics): tiap perangkat/pemilik warung
    // mendapat uid tanpa perlu daftar/masukkan email — cukup agar
    // Firestore rules bisa membatasi data per pemilik (lihat
    // firestore.rules). HARUS diaktifkan dulu di Firebase console
    // (Authentication > Sign-in method > Anonymous); bila belum aktif
    // atau gagal, aplikasi tetap jalan dalam mode lokal (lihat store.js).
    try {
      auth = getAuth(app);
      authReadyPromise = new Promise((resolve) => {
        let done = false;
        const finish = (uid) => {
          if (!done) {
            done = true;
            resolve(uid);
          }
        };
        // JANGAN resolve pada event null pertama: onAuthStateChanged selalu
        // menembak sekali dengan state awal (null) sebelum signInAnonymously
        // selesai — resolve di situ membuat aplikasi selalu jatuh ke mode
        // lokal walau Auth anonim aktif. Tunggu user non-null; timeout 8 dtk
        // tetap jadi fallback bila sign-in gagal.
        const unsub = onAuthStateChanged(auth, (user) => {
          if (user) {
            unsub();
            finish(user.uid);
          }
        });
        setTimeout(() => {
          unsub();
          finish(auth.currentUser ? auth.currentUser.uid : null);
        }, 8000);
      });
      if (!auth.currentUser) {
        signInAnonymously(auth).catch((err) => {
          console.warn('[Warung Pintar] Masuk anonim gagal, pakai mode lokal:', err?.message);
        });
      }
    } catch (err) {
      console.warn('[Warung Pintar] Auth gagal diinisialisasi:', err);
    }

    // Firebase AI Logic — Gemini Developer API sebagai backend cloud.
    // Model hybrid dibuat di src/ai.js (mode PREFER_ON_DEVICE).
    // useLimitedUseAppCheckTokens: true WAJIB (skill
    // firebase-ai-logic-basics): model generatif menegakkan replay
    // protection dengan token App Check berumur 5 menit; tanpa ini
    // request gagal HTTP 403 "To access this model, you must enforce
    // Firebase App Check".
    ai = getAI(app, {
      backend: new GoogleAIBackend(),
      useLimitedUseAppCheckTokens: true,
    });
  } catch (err) {
    initError = err;
    console.error('[Warung Pintar] Firebase gagal diinisialisasi:', err);
    app = null;
    db = null;
    ai = null;
  }
} else {
  initError = new Error('Konfigurasi Firebase belum diisi (lihat src/firebase-config.js).');
}

export function getFirebaseApp() {
  return app;
}

export function getDb() {
  return db;
}

export function getAuthClient() {
  return auth;
}

/** UID anonim saat ini, atau null bila belum masuk / auth tidak aktif. */
export function getCurrentUid() {
  return auth && auth.currentUser ? auth.currentUser.uid : null;
}

/** Tunggu uid pertama kali diketahui (maks. timeoutMs), lalu kembalikan uid atau null. */
export async function waitForAuthUid(timeoutMs = 8000) {
  if (getCurrentUid()) return getCurrentUid();
  if (!authReadyPromise) return null;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(getCurrentUid()), timeoutMs);
  });
  const uid = await Promise.race([authReadyPromise, timeout]);
  clearTimeout(timer);
  return uid || getCurrentUid();
}

export function getAIClient() {
  return ai;
}

export function isAppCheckReady() {
  return appCheckReady;
}

export function getInitError() {
  return initError;
}

/** 'firebase' bila client Firebase berhasil dibuat, 'offline' bila tidak. */
export function getBackendName() {
  return app ? 'firebase' : 'offline';
}
