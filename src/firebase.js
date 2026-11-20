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
import { initializeAppCheck, ReCaptchaV3Provider, getToken } from 'firebase/app-check';
import { getFirestore } from 'firebase/firestore';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import { getAI, GoogleAIBackend } from 'firebase/ai';
import { firebaseConfig, recaptchaSiteKey, isConfigured } from './firebase-config.js';

let app = null;
let db = null;
let ai = null;
let auth = null;
let appCheck = null;
let appCheckReady = false;
let initError = null;
// Janji yang selesai begitu status auth pertama diketahui (uid atau null).
let authReadyPromise = null;
// True bila sign-in anonim DITOLAK secara definitif (mis. Anonymous belum
// diaktifkan di console) — bukan sekadar lambat. Bedakan dari gagal
// jaringan: yang definitif tidak perlu dicoba ulang tiap operasi.
let authFailedDefinitive = false;
// Percobaan sign-in anonim yang sedang berjalan (dibagi semua pemanggil).
let signInAttempt = null;

/**
 * Coba masuk anonim (sekali, + satu ulangan bila gagal jaringan).
 * Berbagi satu promise antar pemanggil; bila berakhir tanpa user,
 * slot dikosongkan supaya percobaan baru bisa dimulai di lain waktu
 * (mis. setelah internet pulih). Gagal konfigurasi (mis.
 * auth/operation-not-allowed) ditandai definitif, bukan diulang.
 */
function attemptSignIn() {
  if (!auth || authFailedDefinitive) return Promise.resolve(null);
  if (signInAttempt) return signInAttempt;
  signInAttempt = (async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const cred = await signInAnonymously(auth);
        return cred.user.uid;
      } catch (err) {
        const code = err?.code || '';
        const msg = err?.message || '';
        const retriable = /network|timeout|unavailable|internal|app-check/i.test(
          `${code} ${msg}`,
        );
        console.warn(
          '[Warung Pintar] Masuk anonim gagal, pakai mode lokal:',
          err?.message,
        );
        if (!retriable) {
          authFailedDefinitive = true;
          return null;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    }
    return null;
  })();
  signInAttempt.then((uid) => {
    if (!uid) signInAttempt = null;
  });
  return signInAttempt;
}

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
      // initializeAppCheck mengembalikan instance AppCheck — simpan
      // untuk getToken() saat panggilan REST butuh header App Check.
      appCheck = initializeAppCheck(app, {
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
    //
    // Perbaikan race auth (~8 detik, 20 Nov 2026):
    // - onAuthStateChanged adalah cara yang direkomendasikan skill
    //   untuk mengetahui user saat ini, dan event PERTAMA-nya baru
    //   menembak SETELAH SDK memulihkan sesi tersimpan (atau memastikan
    //   tidak ada). signInAnonymously() yang dipanggil SEBELUM event
    //   itu — seperti kode lama di init modul — bisa membuat uid anonim
    //   BARU dan data Firestore pemilik lama jadi tidak terbaca, lalu
    //   aplikasi jatuh ke mode lokal / menampilkan data contoh.
    //   Karena itu sign-in baru dimulai setelah event pertama null.
    // - authReadyPromise selesai saat uid pertama diketahui, atau saat
    //   percobaan sign-in selesai tanpa user, atau timeout keras 12 dtk
    //   — BUKAN timer buta 8 detik yang bisa selesai saat sign-in masih
    //   dalam perjalanan.
    // - Gagal jaringan dicoba sekali lagi (jeda 2 detik); gagal
    //   konfigurasi (mis. auth/operation-not-allowed) langsung ditandai
    //   definitif supaya tidak di-retry tiap operasi.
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
        let initialEventSeen = false;
        const unsub = onAuthStateChanged(auth, (user) => {
          if (user) {
            unsub();
            finish(user.uid);
            return;
          }
          if (!initialEventSeen) {
            initialEventSeen = true;
            // Tidak ada sesi tersimpan — baru sekarang aman masuk anonim.
            attemptSignIn().then((uid) => {
              if (uid) {
                unsub();
                finish(uid);
              }
              // Bila null, biarkan timeout keras di bawah yang memutuskan.
            });
          }
        });
        setTimeout(() => {
          unsub();
          finish(auth.currentUser ? auth.currentUser.uid : null);
        }, 12000);
      });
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
export async function waitForAuthUid(timeoutMs = 10000) {
  if (getCurrentUid()) return getCurrentUid();
  if (!authReadyPromise) return null;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(getCurrentUid()), timeoutMs);
  });
  const uid = await Promise.race([authReadyPromise, timeout]);
  clearTimeout(timer);
  // Cek ulang user saat ini: sign-in bisa mendarat tepat setelah janji
  // selesai (mis. timeout keras), dan uid itu tetap valid dipakai.
  return uid || getCurrentUid();
}

/**
 * Pastikan ada uid anonim: bila belum ada user, coba masuk anonim
 * (sekali, berbagi percobaan yang sedang berjalan) lalu tunggu hasilnya.
 * Dipakai store.js sebelum tiap operasi Firestore supaya aplikasi tidak
 * menyerah permanen ke mode lokal hanya karena sign-in pertama lambat.
 */
export async function ensureAuthUid(timeoutMs = 10000) {
  if (getCurrentUid()) return getCurrentUid();
  if (!auth || authFailedDefinitive) return null;
  // Picu percobaan sign-in bila belum ada yang berjalan.
  attemptSignIn();
  return waitForAuthUid(timeoutMs);
}

/** True bila sign-in anonim ditolak secara definitif (bukan sekadar lambat). */
export function isAuthUnavailable() {
  return authFailedDefinitive;
}

export function getAIClient() {
  return ai;
}

/**
 * Token App Check untuk panggilan REST ke layanan Firebase (mis.
 * lookup jam server di store.js). Null bila tidak tersedia — pemanggil
 * tetap lanjut tanpa header (server yang memutuskan).
 */
export async function getAppCheckToken() {
  if (!appCheck) return null;
  try {
    const { token } = await getToken(appCheck, false);
    return token || null;
  } catch {
    return null;
  }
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
