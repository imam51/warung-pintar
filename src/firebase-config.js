/**
 * firebase-config.js — SATU-SATUNYA tempat konfigurasi Firebase.
 *
 * Proyek: "Warung Pintar" (project ID: warung-pintar-bec7e),
 * paket Spark (gratis), tanpa Analytics.
 *
 * Nilai di bawah adalah konfigurasi web Firebase standar (client config).
 * apiKey web Firebase adalah pengenal publik aplikasi client, BUKAN
 * secret server — akses ke Firestore dan AI Logic dilindungi oleh
 * Security Rules + Firebase App Check, bukan oleh key ini.
 */

export const firebaseConfig = {
  apiKey: "AIzaSyBXhn_89CTeLouXqTRWButc7Zt1CdS2M-I",
  authDomain: "warung-pintar-bec7e.firebaseapp.com",
  projectId: "warung-pintar-bec7e",
  storageBucket: "warung-pintar-bec7e.firebasestorage.app",
  messagingSenderId: "988138993368",
  appId: "1:988138993368:web:31b8066b7a05a3fa7ac9ad"
};

/**
 * Kunci situs reCAPTCHA v3 untuk App Check (produksi).
 * Untuk development/submission, App Check memakai debug token
 * (lihat src/firebase.js). Boleh dikosongkan selama memakai debug token.
 */
export const recaptchaSiteKey = '';

/** True bila konfigurasi Firebase asli sudah terisi (bukan placeholder). */
export function isConfigured() {
  return (
    Boolean(firebaseConfig.apiKey) &&
    firebaseConfig.apiKey !== 'ISI_API_KEY_ANDA' &&
    Boolean(firebaseConfig.projectId) &&
    firebaseConfig.projectId !== 'ISI_PROJECT_ID_ANDA' &&
    Boolean(firebaseConfig.appId)
  );
}
