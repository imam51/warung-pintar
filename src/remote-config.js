/**
 * remote-config.js — Nama model AI dari Firebase Remote Config.
 *
 * Skill firebase-remote-config-basics: in-app defaults + fetchAndActivate,
 * nilai baru dipakai pada start berikutnya (loading strategy "load new
 * values for next startup"). Modul ini TIDAK PERNAH memblokir aplikasi:
 * fetch dibatasi 6 detik dan semua kegagalan (service belum disiapkan,
 * offline, dsb.) jatuh ke default lokal — nama model tetap berasal dari
 * satu tempat yang sama seperti sebelumnya.
 *
 * Parameter (lihat remote_config.json):
 * - cloud_model: model cloud fallback ekstraksi nota (default
 *   gemini-3.5-flash-lite).
 * - analysis_model: model cloud analisis restock (default
 *   gemini-3.5-flash-lite — switch dari gemini-3.8-flash 19 Nov ~12:05 WIB
 *   karena kuota flash 20 req/hari habis → 429).
 *
 * Template Remote Config TIDAK ikut ter-deploy dari sini — deploy
 * template butuh review user dulu (aturan skill) + login Firebase CLI.
 */
import { getRemoteConfig, fetchAndActivate, getValue } from 'firebase/remote-config';
import { getFirebaseApp } from './firebase.js';

const DEFAULTS = {
  cloud_model: 'gemini-3.5-flash-lite',
  analysis_model: 'gemini-3.5-flash-lite',
};

const FETCH_TIMEOUT_MS = 6000;

let rc = null;
let activated = false;

/** Ambil template terbaru di background; gagal -> tetap pakai default. */
export async function initRemoteConfig() {
  const app = getFirebaseApp();
  if (!app) return;
  try {
    rc = getRemoteConfig(app);
    rc.settings = {
      minimumFetchIntervalMillis: 3600000, // 1 jam
      fetchTimeoutMillis: 5000,
    };
    rc.defaultConfig = DEFAULTS;
    await Promise.race([
      fetchAndActivate(rc),
      new Promise((resolve) => setTimeout(resolve, FETCH_TIMEOUT_MS)),
    ]);
    activated = true;
  } catch (err) {
    console.info(
      '[Warung Pintar] Remote Config tidak terjangkau, pakai nama model default:',
      err?.message,
    );
  }
}

function value(key) {
  try {
    if (rc && activated) {
      const v = getValue(rc, key).asString();
      if (v) return v;
    }
  } catch {
    // Abaikan — default di bawah yang dipakai.
  }
  return DEFAULTS[key];
}

/** Nama model cloud untuk fallback ekstraksi (hybrid PREFER_ON_DEVICE). */
export function getExtractionModelName() {
  return value('cloud_model');
}

/** Nama model cloud untuk analisis restock (PREFER_IN_CLOUD). */
export function getAnalysisModelName() {
  return value('analysis_model');
}
