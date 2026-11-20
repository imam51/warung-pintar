/**
 * ai.js — Lapisan AI Warung Pintar (Firebase AI Logic, hybrid inference).
 *
 * Sumber API: skill firebase-ai-logic-basics v1.0.1 (repo resmi Google
 * firebase/agent-skills) — SKILL.md + references/usage_patterns_web.md —
 * dan dokumentasi resmi Firebase AI Logic untuk Web. JANGAN menebak API:
 *
 *   import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode }
 *     from "firebase/ai";
 *   const ai = getAI(app, {
 *     backend: new GoogleAIBackend(),
 *     useLimitedUseAppCheckTokens: true,   // wajib — replay protection
 *   });
 *   const model = getGenerativeModel(ai, {
 *     model: "<latest_supported_model>",
 *     mode: InferenceMode.PREFER_ON_DEVICE,
 *   });
 *   await model.initializeDeviceModel(cb);   // setelah interaksi user
 *   const result = await model.generateContent([prompt, imagePart]);
 *   result.response.text();                  // teks jawaban
 *   result.response.inferenceSource;         // 'ON_DEVICE' | 'IN_CLOUD'
 *
 * Model hybrid (skill firebase-ai-logic-advanced, routing per tugas):
 * - Ekstraksi nota (1 nota, ringan): PREFER_IN_CLOUD dengan
 *   responseSchema di inCloudParams — skema JSON ditegakkan SDK di cloud.
 *   (Sebelumnya PREFER_ON_DEVICE + generationConfig top-level: SDK
 *   MENGABAIKAN generationConfig top-level dalam mode hybrid, sehingga
 *   structured output tidak pernah ditegakkan dan ekstraksi flaky ~50%,
 *   foto selalu 0 barang — verifier 19 Nov 00:43 WIB.) Bila hasil utama
 *   kosong/gagal, salvage sekali via jalur hybrid (Nano bila ada,
 *   fallback cloud tanpa skema) + parser toleran sebagai jaring pengaman.
 *   Model cloud ekstraksi: gemini-3.5-flash-lite (default SDK).
 * - Analisis restock (berat, butuh penalaran): PREFER_IN_CLOUD dengan
 *   override fallback ke gemini-3.5-flash-lite (inCloudParams) — tetap
 *   Spark-gratis, tanpa model 4.x (butuh Blaze) dan tanpa 2.x (shutdown).
 *   (Sebelumnya gemini-3.8-flash; kuota 20 req/hari habis → 429 terus
 *   sejak 19 Nov 00:59 WIB. flash-lite aman: 9 panggilan tanpa 429.
 *   Switch 19 Nov ~12:05 WIB, perintah user "Coba dulu memenuhi syarat gk".)
 * - On-device hanya mendukung single-turn text generation (bukan chat),
 *   teks atau teks+gambar (JPEG/PNG), dan structured output (JSON/enum).
 *   Fitur yang BELUM didukung hybrid (dibaca dari
 *   hybrid_inference_web.md): Live API, server prompt templates,
 *   count tokens, image generation on-device, input gambar selain
 *   JPEG/PNG on-device — TIDAK ADA yang dipakai aplikasi ini.
 *
 * Ketersediaan Nano dicek eksplisit via LanguageModel.availability()
 * (lihat checkDeviceAvailability) dan pre-download dimulai dengan
 * progres UI; initializeDeviceModel() tetap dipanggil setelah klik
 * tombol (syarat user activation Chrome Prompt API).
 *
 * TIDAK ADA mock di file ini. Bila Firebase belum tersambung atau AI
 * gagal, fungsi melempar Error dengan pesan yang bisa ditampilkan ke
 * user — UI lalu menawarkan input manual, bukan hasil palsu.
 */
import { getGenerativeModel, InferenceMode, Schema } from 'firebase/ai';
import { getAIClient } from './firebase.js';
import { getExtractionModelName, getAnalysisModelName } from './remote-config.js';

/** Model cloud untuk fallback hybrid ekstraksi (default SDK, Spark-gratis). */
const EXTRACTION_FALLBACK = 'gemini-3.5-flash-lite';
/** Model cloud untuk analisis berat (override via inCloudParams). */
const ANALYSIS_FALLBACK = 'gemini-3.5-flash-lite';

/** Jeda sebelum satu-satunya ulangan saat kena rate-limit (ms). */
const RATE_LIMIT_RETRY_DELAY_MS = 2000;

/**
 * Deteksi error kuota/rate-limit (HTTP 429) dari berbagai bentuk error
 * SDK Firebase AI (code/status/pesan bisa berbeda-beda).
 */
export function isRateLimitError(err) {
  const hay = `${err?.code || ''} ${err?.status || ''} ${err?.message || ''}`;
  return /429|quota|rate[- ]?limit|resource[- ]?exhausted|too many requests/i.test(hay);
}

/**
 * Pesan ramah (Bahasa Indonesia) untuk error AI — JANGAN tampilkan teks
 * mentah SDK (kode/URL kuota) ke pemilik warung.
 */
export function friendlyAiError(err) {
  if (isRateLimitError(err)) {
    return 'AI lagi sibuk, coba lagi sebentar lagi.';
  }
  if (
    /network|fetch|failed to fetch|timeout|unavailable|offline|tidak ada internet/i.test(
      `${err?.code || ''} ${err?.message || ''}`,
    )
  ) {
    return 'Koneksi internet bermasalah. Periksa internet, lalu coba lagi.';
  }
  return 'AI tidak merespons. Coba lagi sebentar lagi — atau isi barang secara manual.';
}

/**
 * Jalankan satu panggilan AI; bila kena rate-limit (429), tunggu
 * sebentar lalu coba SEKALI lagi. Bila tetap gagal, error dilempar ke
 * pemanggil apa adanya (pemanggil yang mengubahnya jadi pesan ramah).
 * Jangan spam retry: kuota harian tidak akan kembali hanya karena
 * diulang-ulang.
 */
export async function withRateLimitRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!isRateLimitError(err)) throw err;
    console.info(
      '[Warung Pintar] Kena rate-limit (429), coba sekali lagi setelah jeda singkat.',
    );
    await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_RETRY_DELAY_MS));
    return fn();
  }
}

let modelDevice = null;
let modelCloud = null;
let deviceInitTried = false;

/** Opsi on-device (Prompt API Chrome): input/output teks Bahasa Indonesia. */
const DEVICE_CREATE_OPTIONS = {
  expectedInputs: [{ type: 'text', languages: ['id'] }],
  expectedOutputs: [{ type: 'text', languages: ['id'] }],
  initialPrompts: [
    {
      role: 'system',
      content: [
        {
          type: 'text',
          value: 'Kamu asisten pemilik warung kelontong di Indonesia. Jawab singkat, langsung ke intinya, Bahasa Indonesia.',
        },
      ],
    },
  ],
};

/**
 * Cek ketersediaan Gemini Nano SEBELUM request pertama (skill advanced §1).
 * @returns {'available'|'downloading'|'downloadable'|'unavailable'}
 * Bila 'downloadable', download dimulai di background dan progres
 * dilaporkan lewat onProgress (0..1). Gagal/unsupported -> 'unavailable'.
 */
export async function checkDeviceAvailability(onProgress) {
  if (typeof window === 'undefined' || !('LanguageModel' in window)) {
    return 'unavailable';
  }
  try {
    const status = await window.LanguageModel.availability();
    if (status === 'downloadable') {
      try {
        await window.LanguageModel.create({
          monitor(m) {
            m.addEventListener('downloadprogress', (e) => {
              if (typeof onProgress === 'function' && e.loaded != null) {
                onProgress(e.loaded);
              }
            });
          },
        });
        return await window.LanguageModel.availability();
      } catch {
        // create() bisa butuh user activation — biarkan warmUpDeviceModel
        // di klik tombol yang mengurusnya; untuk sekarang laporkan status awal.
        return status;
      }
    }
    return status;
  } catch {
    return 'unavailable';
  }
}

/** Model hybrid yang mengutamakan on-device (dipakai untuk salvage ekstraksi). */
function getDevicePreferredModel() {
  const ai = getAIClient();
  if (!ai) return null;
  if (!modelDevice) {
    // Model cloud fallback HARUS di inCloudParams — "model" top-level
    // diabaikan SDK dalam mode hybrid (peringatan @firebase/ai).
    modelDevice = getGenerativeModel(ai, {
      mode: InferenceMode.PREFER_ON_DEVICE,
      onDeviceParams: { createOptions: DEVICE_CREATE_OPTIONS },
      inCloudParams: { model: getExtractionModelName() || EXTRACTION_FALLBACK },
    });
  }
  return modelDevice;
}

let modelExtractCloud = null;
/** Model cloud khusus ekstraksi (JALUR UTAMA) — PREFER_IN_CLOUD dengan
 * generationConfig/responseSchema DI DALAM inCloudParams. Ini penting:
 * generationConfig top-level DIABAIKAN SDK dalam mode hybrid (peringatan
 * @firebase/ai di console), sehingga structured output tidak pernah
 * ditegakkan dan jawaban model bebas bentuknya (bare array, snake_case)
 * → ekstraksi flaky ~50% dan foto selalu 0 barang (verifier 19 Nov).
 * Dengan skema di inCloudParams, SDK menegakkan JSON sesuai skema saat
 * request jalan di cloud. Retry ekstraksi juga memakai model ini —
 * JANGAN pakai model analisis (gemini-3.5-flash-lite) yang kuotanya
 * dipakai bersama restock. */
function getExtractionCloudModel() {
  const ai = getAIClient();
  if (!ai) return null;
  if (!modelExtractCloud) {
    modelExtractCloud = getGenerativeModel(ai, {
      mode: InferenceMode.PREFER_IN_CLOUD,
      inCloudParams: {
        model: getExtractionModelName() || EXTRACTION_FALLBACK,
        generationConfig: {
          maxOutputTokens: 1024,
          responseMimeType: 'application/json',
          responseSchema: extractionSchema(),
        },
      },
    });
  }
  return modelExtractCloud;
}

/** Model hybrid yang mengutamakan cloud (dipakai untuk analisis restock). */
function getCloudPreferredModel() {
  const ai = getAIClient();
  if (!ai) return null;
  if (!modelCloud) {
    modelCloud = getGenerativeModel(ai, {
      mode: InferenceMode.PREFER_IN_CLOUD,
      inCloudParams: {
        model: getAnalysisModelName() || ANALYSIS_FALLBACK,
        generationConfig: { maxOutputTokens: 1024 },
      },
    });
  }
  return modelCloud;
}

/**
 * initializeDeviceModel() WAJIB dipanggil setelah interaksi user
 * (mis. klik tombol) dan sebelum generateContent pertama — ini syarat
 * Chrome Prompt API. Dipanggil sekali; kegagalan diabaikan karena
 * mode PREFER_ON_DEVICE akan fallback ke cloud.
 */
export async function warmUpDeviceModel(onProgress) {
  const model = getDevicePreferredModel();
  if (!model || deviceInitTried) return;
  deviceInitTried = true;
  try {
    await model.initializeDeviceModel((v) => {
      if (typeof onProgress === 'function') onProgress(v);
    });
  } catch (err) {
    // On-device tidak tersedia (mis. bukan Chrome Desktop 139+):
    // biarkan fallback cloud yang bekerja.
    console.info('[Warung Pintar] Model on-device belum siap, pakai cloud bila perlu:', err?.message);
  }
}

/** Label berbahasa Indonesia untuk sumber inferensi. */
export function labelForSource(source) {
  if (source === 'ON_DEVICE') return 'On-device (Gemini Nano)';
  if (source === 'IN_CLOUD') return 'Cloud (Gemini)';
  return 'Cloud (Gemini)';
}

/** Status engine AI untuk badge di UI. */
export function getEngineStatus() {
  const ai = getAIClient();
  if (!ai) {
    return { ready: false, label: 'AI belum tersambung', detail: 'Firebase tidak terinisialisasi.' };
  }
  const onDeviceHint =
    typeof window !== 'undefined' && 'LanguageModel' in window
      ? 'Perangkat ini mendukung Prompt API Chrome.'
      : 'Perangkat ini belum tentu mendukung model on-device (perlu Chrome Desktop 139+).';
  return {
    ready: true,
    label: 'Firebase AI Logic aktif',
    detail: `Hybrid: Gemini Nano bila tersedia, fallback cloud. ${onDeviceHint}`,
  };
}

/** Ubah File gambar menjadi Part inlineData (format resmi dari docs). */
async function fileToGenerativePart(file) {
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.readAsDataURL(file);
  });
  return {
    type: 'inlineData',
    inlineData: { data: base64, mimeType: file.type || 'image/jpeg' },
  };
}

const EXTRACT_SYSTEM = `Kamu asisten untuk pemilik warung kelontong di Indonesia.
Dari foto nota belanja ATAU catatan teks, ekstrak daftar barang belanjaan.
Untuk tiap barang kembalikan: nama barang (Bahasa Indonesia, singkat),
jumlah (angka), harga beli per satuan dalam Rupiah (angka, tanpa titik/koma),
dan harga jual per satuan (harga beli + margin 20%, dibulatkan ke 100 terdekat)
bila harga jual tidak tertulis.
Abaikan ongkir, pajak, dan total nota. Bila harga tidak terbaca, isi 0.
Jawab HANYA dengan JSON sesuai skema yang diminta, tanpa teks lain.`;

/** Skema JSON terstruktur untuk hasil ekstraksi (Schema API firebase/ai). */
function extractionSchema() {
  return Schema.object({
    properties: {
      items: Schema.array({
        items: Schema.object({
          properties: {
            nama: Schema.string({ description: 'Nama barang, singkat' }),
            jumlah: Schema.number({ description: 'Jumlah barang' }),
            hargaBeli: Schema.number({ description: 'Harga beli per satuan (Rp)' }),
            hargaJual: Schema.number({ description: 'Harga jual per satuan (Rp)' }),
          },
          required: ['nama', 'jumlah', 'hargaBeli', 'hargaJual'],
        }),
      }),
    },
    required: ['items'],
  });
}

/**
 * Ekstrak daftar barang dari foto nota dan/atau catatan teks.
 * Jalur utama: model cloud dengan responseSchema yang ditegakkan SDK
 * (lihat getExtractionCloudModel). Bila panggilan utama gagal ATAU
 * hasilnya 0 barang, salvage SEKALI lewat jalur hybrid
 * (PREFER_ON_DEVICE — Nano bila ada, fallback cloud tanpa skema) dan
 * parse toleran tetap dipakai sebagai jaring pengaman.
 * @param {{ imageFile?: File|null, text?: string }} input
 * @returns {Promise<{ items: Array, source: string, durationMs: number }>}
 * @throws Error bila Firebase/AI tidak tersedia atau gagal.
 */
export async function extractItems({ imageFile = null, text = '' } = {}) {
  const cloudModel = getExtractionCloudModel();
  const deviceModel = getDevicePreferredModel();
  if (!cloudModel && !deviceModel) {
    throw new Error(
      'AI belum tersambung (Firebase tidak terinisialisasi). Periksa koneksi internet, lalu coba lagi — atau isi barang secara manual.',
    );
  }
  if (!imageFile && !String(text || '').trim()) {
    throw new Error('Foto nota atau catatan teks masih kosong.');
  }

  const startedAt = Date.now();
  const parts = [];
  if (String(text || '').trim()) {
    parts.push(`${EXTRACT_SYSTEM}\n\nCatatan:\n${String(text).trim()}`);
  } else {
    parts.push(EXTRACT_SYSTEM);
  }
  if (imageFile) {
    parts.push(await fileToGenerativePart(imageFile));
  }

  // 1. Jalur utama: cloud + structured output (skema ditegakkan SDK).
  // Kena 429 -> ulangi sekali setelah jeda singkat (withRateLimitRetry).
  let result = null;
  let lastError = null;
  if (cloudModel) {
    try {
      result = await withRateLimitRetry(() => cloudModel.generateContent(parts));
    } catch (err) {
      lastError = err;
      console.info('[Warung Pintar] Ekstraksi cloud+skema gagal, coba salvage:', err?.message);
    }
  }

  let items = result ? parseItemsJson(result.response.text()) : [];

  // 2. Salvage sekali via jalur hybrid bila hasil utama kosong/gagal.
  // Model kecil kadang gagal format walau isinya benar; parser toleran
  // (snake_case/camelCase/Inggris + wrapper items/barang/data) yang
  // menangani bentuk jawaban yang longgar.
  if (items.length === 0 && deviceModel) {
    try {
      console.info('[Warung Pintar] Hasil ekstraksi kosong, salvage sekali via jalur hybrid.');
      const salvage = await deviceModel.generateContent(parts);
      const salvageItems = parseItemsJson(salvage.response.text());
      if (salvageItems.length > 0) {
        items = salvageItems;
        const src = salvage.response.inferenceSource || 'IN_CLOUD';
        console.info('[Warung Pintar] Salvage hybrid berhasil, inferenceSource:', src);
        return { items, source: src, durationMs: Date.now() - startedAt };
      }
    } catch (salvageErr) {
      console.info('[Warung Pintar] Salvage hybrid gagal:', salvageErr?.message);
    }
  }

  if (!result) {
    // Semua jalur gagal: lempar pesan ramah (429 -> "AI lagi sibuk…"),
    // bukan teks mentah SDK. Salvage sudah jadi percobaan kedua, jadi
    // di sini TIDAK ada retry lagi.
    throw new Error(friendlyAiError(lastError));
  }
  const source = result.response.inferenceSource || 'IN_CLOUD';
  console.info('[Warung Pintar] Ekstraksi selesai, inferenceSource:', source);
  return {
    items,
    source,
    durationMs: Date.now() - startedAt,
  };
}

/** Ambil nilai dari beberapa kemungkinan nama kunci. Diperlukan karena
 * responseSchema diabaikan SDK dalam mode hybrid (peringatan @firebase/ai:
 * generationConfig tidak bisa di-config di top level) — model bebas memilih
 * bentuk kunci (snake_case / camelCase / Inggris), dan parser yang kaku
 * membuat harga jadi 0 atau barang hilang total. */
function pickField(obj, ...keys) {
  for (const k of keys) {
    const v = obj ? obj[k] : undefined;
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/** Parse teks jawaban AI menjadi daftar barang (JSON utuh atau potongan {...}). */
function parseItemsJson(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const match = String(raw || '').match(/\{[\s\S]*\}/);
    if (match) {
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        parsed = null;
      }
    }
  }
  const list = parsed
    ? Array.isArray(parsed)
      ? parsed
      : parsed.items || parsed.barang || parsed.data || []
    : [];
  return list
    .filter((i) => i && (i.nama || i.name || i.barang))
    .map((i) => {
      const hargaBeli = Math.max(
        0,
        Math.round(
          Number(
            pickField(
              i,
              'hargaBeli',
              'harga_beli',
              'hargaBeliSatuan',
              'buyPrice',
              'purchasePrice',
              'harga',
            ),
          ) || 0,
        ),
      );
      let hargaJual = Math.max(
        0,
        Math.round(
          Number(pickField(i, 'hargaJual', 'harga_jual', 'sellPrice', 'salePrice', 'price')) ||
            0,
        ),
      );
      // Bila harga jual tidak tertulis, hitung margin 20% dibulatkan ke 100
      // terdekat (sesuai instruksi di prompt sistem).
      if (!hargaJual && hargaBeli > 0) {
        hargaJual = Math.round((hargaBeli * 1.2) / 100) * 100;
      }
      return {
        nama: String(pickField(i, 'nama', 'name', 'barang', 'item') || '').trim(),
        jumlah: Math.max(
          1,
          Math.round(Number(pickField(i, 'jumlah', 'qty', 'quantity', 'count')) || 1),
        ),
        hargaBeli,
        hargaJual,
        estimasiHargaJual: true,
      };
    });
}

/**
 * Analisis saran restock dari daftar stok.
 * Per skill firebase-ai-logic-advanced §8, analisis stok adalah tugas
 * berat -> selalu PREFER_IN_CLOUD (fallback on-device otomatis bila
 * cloud tidak tersedia). Bukan lagi on-device untuk daftar pendek.
 */
export async function analyzeRestock(lowItems, allItems) {
  const model = getCloudPreferredModel();
  if (!model) {
    throw new Error('AI belum tersambung (Firebase tidak terinisialisasi).');
  }
  const daftar = lowItems
    .map(
      (i) =>
        `- ${i.nama}: stok ${i.stok}, harga beli Rp${i.hargaBeli}, harga jual Rp${i.hargaJual}`,
    )
    .join('\n');
  const totalBarang = allItems.length;
  const prompt = `Kamu asisten pemilik warung. Total ${totalBarang} jenis barang di warung.
Barang yang stoknya menipis (<= ambang):
${daftar}
Beri saran restock singkat dalam Bahasa Indonesia: barang mana yang diprioritaskan,
berapa jumlah yang disarankan, dan perkiraan untungnya (harga jual - harga beli).
Maksimal 6 baris. Tulis seperti catatan singkat ke pemilik warung: langsung sebut
barangnya, tanpa pembuka seperti "Berikut adalah" atau "Kesimpulan", tanpa
rangkuman penutup, tanpa kata-kata bombastis.`;
  const startedAt = Date.now();
  let result;
  try {
    // Kena 429 -> ulangi sekali setelah jeda singkat.
    result = await withRateLimitRetry(() => model.generateContent(prompt));
  } catch (err) {
    throw new Error(friendlyAiError(err));
  }
  const source = result.response.inferenceSource || 'IN_CLOUD';
  console.info('[Warung Pintar] Analisis restock selesai, inferenceSource:', source);
  return {
    text: result.response.text().trim(),
    source,
    durationMs: Date.now() - startedAt,
  };
}
