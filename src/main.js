/**
 * main.js — UI Warung Pintar (vanilla JS + Vite).
 *
 * Aturan desain yang diterapkan (lihat laporan "Skill yang dipakai"):
 * - ui-ux-pro-max: mobile-first, bottom nav 4 item, target sentuh >= 44px,
 *   label terlihat di semua input, status loading, empty state.
 * - Vercel Web Interface Guidelines (diambil fresh 18 Nov 2026):
 *   <button> untuk aksi, <label> untuk input, aria-label untuk tombol
 *   ikon, aria-live untuk update async, konfirmasi sebelum hapus,
 *   Intl.NumberFormat untuk Rupiah, heading hierarkis.
 * - anti-ui-slop: UI spesifik produk (warung), bukan template generik.
 */
import './style.css';
import {
  listItems,
  saveItem,
  deleteItem,
  listTransactions,
  addTransaction,
  summarizeDay,
  restockSuggestions,
  isOfflineMode,
  isDegraded,
  warmUpServerTime,
  formatTanggal,
  LOW_STOCK_DEFAULT,
} from './store.js';
import {
  extractItems,
  analyzeRestock,
  warmUpDeviceModel,
  checkDeviceAvailability,
  getEngineStatus,
  labelForSource,
} from './ai.js';
import { getBackendName, getInitError } from './firebase.js';
import { initRemoteConfig } from './remote-config.js';

/* ------------------------------ util ------------------------------ */

const rupiah = (n) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Number(n) || 0);

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const ICONS = {
  stok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
  catat:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2v11z"/><circle cx="12" cy="13" r="4"/></svg>',
  jualan:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.7 13.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L23 6H6"/></svg>',
  ringkasan:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
};

/* ------------------------------ state ------------------------------ */

const state = {
  tab: (location.hash || '#stok').replace('#', '') || 'stok',
  loading: false, // true selama akun + data pertama disiapkan (lihat init)
  items: [],
  txs: [],
  extraction: null, // { items, source, durationMs }
  analysis: null, // { text, source, durationMs }
  status: null, // { kind: 'info'|'error'|'success', text }
  editingId: null,
  deleteConfirmId: null,
  photoPreview: null, // object URL
  photoFile: null, // File nota yang dipilih — disimpan di state karena render() membuat ulang <input type=file> (file input tidak bisa diisi ulang secara programatik, jadi tanpa ini foto selalu hilang saat dipilih)
  aiBusy: false,
  aiProgress: null,
  deviceAvailability: null, // 'available'|'downloading'|'downloadable'|'unavailable'
  deviceProgress: null, // 0..1 saat Nano mengunduh
};

const TABS = [
  { id: 'stok', label: 'Stok', icon: ICONS.stok },
  { id: 'catat', label: 'Catat AI', icon: ICONS.catat },
  { id: 'jualan', label: 'Jualan', icon: ICONS.jualan },
  { id: 'ringkasan', label: 'Ringkasan', icon: ICONS.ringkasan },
];

const appEl = document.getElementById('app');

/* ------------------------------ render ------------------------------ */

function engineBadge() {
  const engine = getEngineStatus();
  if (!engine.ready) {
    return `<span class="badge badge-warn"><span class="badge-dot"></span>AI belum tersambung</span>`;
  }
  return `<span class="badge"><span class="badge-dot"></span>AI Logic aktif</span>`;
}

function backendNote() {
  if (getBackendName() === 'offline') {
    return `<p class="helper">Tidak ada internet — data tersimpan dulu di HP ini, dan tersimpan otomatis ke server begitu online.</p>`;
  }
  if (isDegraded()) {
    return `<p class="helper">Koneksi sempat putus — data tersimpan dulu di HP ini.</p>`;
  }
  return '';
}

/** Status model on-device (Gemini Nano) untuk tab Catat AI. */
function deviceStatusHtml() {
  const s = state.deviceAvailability;
  if (s === 'available') {
    return `<p class="helper">Model on-device siap di perangkat ini — nota bisa diproses tanpa internet.</p>`;
  }
  if (s === 'downloading') {
    const pct = state.deviceProgress != null ? ` ${Math.round(state.deviceProgress * 100)}%` : '';
    return `<p class="helper" role="status">Model on-device sedang diunduh…${pct} Selama itu proses pakai cloud dulu.</p>`;
  }
  if (s === 'downloadable') {
    return `<p class="helper">Model on-device belum diunduh — proses pertama pakai cloud dulu.</p>`;
  }
  if (s === 'unavailable') {
    return `<p class="helper">Perangkat ini belum mendukung model on-device — proses pakai cloud.</p>`;
  }
  return '';
}

function statusHtml() {
  if (!state.status) return '';
  return `<div class="status status-${state.status.kind}" role="status">${esc(state.status.text)}</div>`;
}

function render() {
  const tab = TABS.find((t) => t.id === state.tab) ? state.tab : 'stok';
  state.tab = tab;
  const views = { stok: viewStok, catat: viewCatat, jualan: viewJualan, ringkasan: viewRingkasan };
  // Selama akun + data pertama disiapkan, tampilkan layar muat — bukan
  // daftar kosong (refreshData menunggu auth anonim siap, yang di
  // internet lambat bisa beberapa detik).
  const mainHtml = state.loading
    ? `<div class="card" aria-label="Memuat"><p role="status"><span class="spinner" aria-hidden="true"></span> Menyiapkan akun &amp; data…</p><p class="helper">Pertama kali dibuka, aplikasi menyiapkan akun anonim supaya datamu tersimpan di server.</p></div>`
    : views[tab]();
  appEl.innerHTML = `
    <div class="app">
      <header class="header">
        <div class="header-top">
          <div>
            <h1>Warung Pintar</h1>
            <p class="header-sub">Asisten AI buat warung — foto nota, catat stok, saran restock.</p>
          </div>
          ${engineBadge()}
        </div>
        ${backendNote()}
      </header>
      <main id="main">
        <div aria-live="polite">${statusHtml()}</div>
        ${mainHtml}
      </main>
      <nav class="bottom-nav" aria-label="Navigasi utama">
        <div class="bottom-nav-inner">
          ${TABS.map(
            (t) => `
            <button type="button" class="nav-btn" data-action="nav" data-tab="${t.id}"
              aria-current="${t.id === tab ? 'page' : 'false'}" aria-label="${t.label}">
              ${t.icon}<span>${t.label}</span>
            </button>`,
          ).join('')}
        </div>
      </nav>
    </div>`;
  afterRender();
}

function afterRender() {
  // Isi ulang nilai form yang sempat diisi sebelum render ulang (foto/catatan).
  const note = document.getElementById('catat-text');
  if (note && state.draftNote) note.value = state.draftNote;
}

/* ------------------------------ view: Stok ------------------------------ */

function stockItemHtml(item) {
  const low = item.stok <= (item.ambangMenipis ?? LOW_STOCK_DEFAULT);
  const editing = state.editingId === item.id;
  const confirming = state.deleteConfirmId === item.id;
  if (editing) {
    return `
    <li class="stock-item">
      <form data-form="item-edit" data-id="${item.id}">
        <div class="field">
          <label for="edit-nama-${item.id}">Nama barang</label>
          <input id="edit-nama-${item.id}" name="nama" required value="${esc(item.nama)}" autocomplete="off" />
        </div>
        <div class="form-row">
          <div class="field">
            <label for="edit-stok-${item.id}">Stok</label>
            <input id="edit-stok-${item.id}" name="stok" type="number" inputmode="numeric" min="0" required value="${item.stok}" />
          </div>
          <div class="field">
            <label for="edit-beli-${item.id}">Harga beli (Rp)</label>
            <input id="edit-beli-${item.id}" name="hargaBeli" type="number" inputmode="numeric" min="0" required value="${item.hargaBeli}" />
          </div>
          <div class="field">
            <label for="edit-jual-${item.id}">Harga jual (Rp)</label>
            <input id="edit-jual-${item.id}" name="hargaJual" type="number" inputmode="numeric" min="0" required value="${item.hargaJual}" />
          </div>
        </div>
        <div class="stock-actions">
          <button type="submit" class="btn btn-primary btn-small">Simpan</button>
          <button type="button" class="btn btn-ghost btn-small" data-action="item-edit-cancel">Batal</button>
        </div>
      </form>
    </li>`;
  }
  return `
  <li class="stock-item">
    <div class="stock-head">
      <span class="stock-name">${esc(item.nama)}</span>
      <span class="stock-price">${rupiah(item.hargaJual)}</span>
    </div>
    <div class="stock-meta">
      <span>Stok: <strong>${item.stok}</strong></span>
      <span>Beli ${rupiah(item.hargaBeli)}</span>
      ${low ? '<span class="pill pill-low">Menipis</span>' : '<span class="pill">Aman</span>'}
    </div>
    <div class="stock-actions">
      <button type="button" class="btn btn-ghost btn-small qty-btn" data-action="stok-minus" data-id="${item.id}" aria-label="Kurangi stok ${esc(item.nama)}">−</button>
      <button type="button" class="btn btn-ghost btn-small qty-btn" data-action="stok-plus" data-id="${item.id}" aria-label="Tambah stok ${esc(item.nama)}">+</button>
      <button type="button" class="btn btn-ghost btn-small" data-action="item-edit" data-id="${item.id}">Ubah</button>
      ${
        confirming
          ? `<button type="button" class="btn btn-danger btn-small" data-action="item-delete-confirm" data-id="${item.id}">Yakin hapus?</button>
             <button type="button" class="btn btn-ghost btn-small" data-action="item-delete-cancel">Batal</button>`
          : `<button type="button" class="btn btn-ghost btn-small" data-action="item-delete" data-id="${item.id}" aria-label="Hapus ${esc(item.nama)}">Hapus</button>`
      }
    </div>
  </li>`;
}

function viewStok() {
  const items = state.items;
  const list = items.length
    ? `<ul class="stock-list">${items.map(stockItemHtml).join('')}</ul>`
    : `<div class="empty"><strong>Belum ada barang</strong>Tambah barang manual di bawah, atau proses foto nota di tab Catat AI.</div>`;
  return `
    <h2>Stok Barang</h2>
    <section class="card" aria-label="Daftar stok">${list}</section>
    <section class="card" aria-label="Tambah barang manual">
      <h3>Tambah Barang Manual</h3>
      <form data-form="item-add">
        <div class="field">
          <label for="add-nama">Nama barang</label>
          <input id="add-nama" name="nama" required placeholder="Contoh: Gula Pasir 1kg…" autocomplete="off" />
        </div>
        <div class="form-row">
          <div class="field">
            <label for="add-stok">Jumlah stok</label>
            <input id="add-stok" name="stok" type="number" inputmode="numeric" min="0" value="1" required />
          </div>
          <div class="field">
            <label for="add-beli">Harga beli (Rp)</label>
            <input id="add-beli" name="hargaBeli" type="number" inputmode="numeric" min="0" placeholder="Contoh: 17500…" required />
          </div>
          <div class="field">
            <label for="add-jual">Harga jual (Rp)</label>
            <input id="add-jual" name="hargaJual" type="number" inputmode="numeric" min="0" placeholder="Contoh: 21000…" required />
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Tambah ke Stok</button>
      </form>
    </section>`;
}

/* ------------------------------ view: Catat AI ------------------------------ */

function viewCatat() {
  const ex = state.extraction;
  const result = ex
    ? `
    <section class="card" aria-label="Hasil ekstraksi AI">
      <h3>Hasil Ekstraksi</h3>
      <div class="ai-source"><span class="badge-dot"></span>Diproses oleh: ${esc(labelForSource(ex.source))} · ${(ex.durationMs / 1000).toFixed(1)} dtk</div>
      ${
        ex.items.length === 0
          ? `<p class="helper">AI tidak menemukan barang dari foto/catatan itu. Coba foto yang lebih jelas, atau isi barang secara manual di tab Stok.</p>`
          : `
      <form data-form="extraction-save">
        <table class="result-table">
          <thead><tr><th scope="col">Barang</th><th scope="col" class="num">Jml</th><th scope="col" class="num">Beli (Rp)</th><th scope="col" class="num">Jual (Rp)</th></tr></thead>
          <tbody>
            ${ex.items
              .map(
                (it, i) => `
              <tr>
                <td><label><input type="checkbox" name="pakai-${i}" checked /> ${esc(it.nama)}</label></td>
                <td class="num"><input type="number" name="jumlah-${i}" value="${it.jumlah}" min="1" inputmode="numeric" aria-label="Jumlah ${esc(it.nama)}" /></td>
                <td class="num"><input type="number" name="beli-${i}" value="${it.hargaBeli}" min="0" inputmode="numeric" aria-label="Harga beli ${esc(it.nama)}" /></td>
                <td class="num"><input type="number" name="jual-${i}" value="${it.hargaJual}" min="0" inputmode="numeric" aria-label="Harga jual ${esc(it.nama)}" /></td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
        <p class="helper">Harga jual dari AI adalah perkiraan (harga beli + margin 20%). Periksa dan ubah seperlunya sebelum disimpan.</p>
        <button type="submit" class="btn btn-accent btn-block">Simpan yang Dicentang ke Stok</button>
      </form>`
      }
    </section>`
    : '';
  return `
    <h2>Catat dengan AI</h2>
    <p class="helper">Foto nota belanja atau ketik catatan stok — AI mengubahnya jadi daftar barang. Diproses di perangkat (Gemini Nano) kalau bisa, kalau tidak lewat cloud.</p>
    ${deviceStatusHtml()}
    <section class="card" aria-label="Proses nota dengan AI">
      <form data-form="catat-ai">
        <div class="field">
          <label for="catat-foto">Foto nota belanja</label>
          <input id="catat-foto" name="foto" type="file" accept="image/jpeg,image/png" capture="environment" />
          <p class="helper">Format JPG/PNG. Foto diambil dari kamera atau galeri HP.</p>
        </div>
        ${state.photoPreview ? `<p><img class="preview-img" src="${state.photoPreview}" alt="Pratinjau foto nota" /></p>` : ''}
        <div class="field">
          <label for="catat-text">Atau ketik catatan stok</label>
          <textarea id="catat-text" name="catatan" placeholder="Contoh:&#10;Gula 5 17500&#10;Minyak 2 38500…"></textarea>
          <p class="helper">Satu barang per baris: nama, jumlah, harga beli.</p>
        </div>
        <button type="submit" class="btn btn-accent btn-block" ${state.aiBusy ? 'disabled' : ''}>
          ${state.aiBusy ? '<span class="spinner" aria-hidden="true"></span> Memproses…' : 'Proses dengan AI'}
        </button>
        ${state.aiProgress !== null ? `<p class="helper" role="status">Menyiapkan model on-device… ${Math.round(state.aiProgress * 100)}%</p>` : ''}
      </form>
    </section>
    ${result}`;
}

/* ------------------------------ view: Jualan ------------------------------ */

function itemOptions(selectedId) {
  return state.items
    .map((i) => `<option value="${i.id}" ${i.id === selectedId ? 'selected' : ''}>${esc(i.nama)} — stok ${i.stok}</option>`)
    .join('');
}

function viewJualan() {
  if (state.items.length === 0) {
    return `<h2>Jualan &amp; Belanja</h2><div class="empty"><strong>Belum ada barang</strong>Tambah barang dulu di tab Stok atau proses nota di tab Catat AI.</div>`;
  }
  return `
    <h2>Jualan &amp; Belanja</h2>
    <section class="card" aria-label="Catat penjualan">
      <h3>Catat Penjualan</h3>
      <form data-form="jual">
        <div class="field">
          <label for="jual-item">Barang</label>
          <select id="jual-item" name="itemId">${itemOptions()}</select>
        </div>
        <div class="form-row">
          <div class="field">
            <label for="jual-jumlah">Jumlah</label>
            <input id="jual-jumlah" name="jumlah" type="number" inputmode="numeric" min="1" value="1" required />
          </div>
          <div class="field">
            <label for="jual-total">Total terima (Rp)</label>
            <input id="jual-total" name="total" type="number" inputmode="numeric" min="0" readonly aria-readonly="true" />
          </div>
        </div>
        <p class="helper" id="jual-hint">Total dihitung otomatis dari harga jual.</p>
        <button type="submit" class="btn btn-primary btn-block">Catat Penjualan</button>
      </form>
    </section>
    <section class="card" aria-label="Catat belanja">
      <h3>Catat Belanja (Kulakan)</h3>
      <form data-form="beli">
        <div class="field">
          <label for="beli-item">Barang</label>
          <select id="beli-item" name="itemId">
            <option value="">— Barang baru —</option>
            ${itemOptions()}
          </select>
        </div>
        <div class="field" id="beli-nama-wrap" hidden>
          <label for="beli-nama">Nama barang baru</label>
          <input id="beli-nama" name="namaBaru" autocomplete="off" placeholder="Contoh: Sabun Cuci…" />
        </div>
        <div class="form-row">
          <div class="field">
            <label for="beli-jumlah">Jumlah</label>
            <input id="beli-jumlah" name="jumlah" type="number" inputmode="numeric" min="1" value="1" required />
          </div>
          <div class="field">
            <label for="beli-harga">Harga beli / satuan (Rp)</label>
            <input id="beli-harga" name="hargaBeli" type="number" inputmode="numeric" min="0" required />
          </div>
        </div>
        <p class="helper">Stok bertambah otomatis. Barang baru: harga jual disarankan = harga beli + 20%.</p>
        <button type="submit" class="btn btn-primary btn-block">Catat Belanja</button>
      </form>
    </section>`;
}

/* ------------------------------ view: Ringkasan ------------------------------ */

function viewRingkasan() {
  const sum = summarizeDay(state.txs);
  const saran = restockSuggestions(state.items);
  const analysis = state.analysis;
  return `
    <h2>Ringkasan Hari Ini</h2>
    <div class="summary-grid">
      <div class="summary-card"><div class="label">Pemasukan</div><div class="value">${rupiah(sum.pemasukan)}</div></div>
      <div class="summary-card"><div class="label">Pengeluaran</div><div class="value">${rupiah(sum.pengeluaran)}</div></div>
      <div class="summary-card profit"><div class="label">Perkiraan Untung</div><div class="value">${rupiah(sum.untung)}</div></div>
      <div class="summary-card"><div class="label">Transaksi</div><div class="value">${sum.jumlahTransaksi} kali</div></div>
    </div>
    <section class="card" aria-label="Transaksi hari ini">
      <h3>Transaksi Hari Ini</h3>
      ${
        sum.transaksi.length === 0
          ? '<p class="helper">Belum ada transaksi hari ini. Catat penjualan atau belanja di tab Jualan.</p>'
          : `<ul class="tx-list">${sum.transaksi
              .map(
                (t) => `
              <li><span>${t.jenis === 'jual' ? 'Jual' : 'Beli'} — ${esc(t.nama)} × ${t.jumlah}<br /><span class="tx-date">${esc(formatTanggal(t.tanggal))}</span></span>
              <span class="tx-amount">${t.jenis === 'jual' ? '+' : '−'}${rupiah(t.total)}</span></li>`,
              )
              .join('')}</ul>`
      }
    </section>
    <section class="card" aria-label="Saran restock">
      <h3>Saran Restock</h3>
      ${
        saran.length === 0
          ? '<p class="helper">Stok aman — tidak ada barang yang menipis.</p>'
          : `
        <ul class="tx-list">
          ${saran
            .map(
              (s) => `<li><span>${esc(s.nama)} — sisa ${s.stok}, saran beli ${s.saranBeli}</span><span class="tx-amount">+${rupiah(s.perkiraanUntung)}</span></li>`,
            )
            .join('')}
        </ul>
        <p class="helper">Perkiraan untung = jumlah saran × (harga jual − harga beli).</p>
        <button type="button" class="btn btn-accent btn-block" data-action="analysis-run" ${state.aiBusy ? 'disabled' : ''}>
          ${state.aiBusy ? 'Menganalisis…' : 'Minta Analisis AI'}
        </button>
        ${
          analysis
            ? `<div class="ai-source"><span class="badge-dot"></span>Dianalisis oleh: ${esc(labelForSource(analysis.source))} · ${(analysis.durationMs / 1000).toFixed(1)} dtk</div>
               <p style="white-space: pre-line">${esc(analysis.text)}</p>`
            : ''
        }`
      }
    </section>`;
}

/* ------------------------------ aksi ------------------------------ */

async function refreshData() {
  state.items = await listItems();
  state.txs = await listTransactions();
}

function setStatus(kind, text) {
  state.status = { kind, text };
}

appEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  if (action === 'nav') {
    state.tab = btn.dataset.tab;
    state.status = null;
    location.hash = state.tab;
    render();
    return;
  }
  if (action === 'stok-plus' || action === 'stok-minus') {
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    const next = Math.max(0, item.stok + (action === 'stok-plus' ? 1 : -1));
    await saveItem({ ...item, stok: next });
    await refreshData();
    render();
    return;
  }
  if (action === 'item-edit') {
    state.editingId = id;
    state.deleteConfirmId = null;
    render();
    return;
  }
  if (action === 'item-edit-cancel') {
    state.editingId = null;
    render();
    return;
  }
  if (action === 'item-delete') {
    state.deleteConfirmId = id;
    render();
    return;
  }
  if (action === 'item-delete-cancel') {
    state.deleteConfirmId = null;
    render();
    return;
  }
  if (action === 'item-delete-confirm') {
    const item = state.items.find((i) => i.id === id);
    await deleteItem(id);
    state.deleteConfirmId = null;
    setStatus('success', item ? `“${item.nama}” sudah dihapus dari stok.` : 'Barang sudah dihapus.');
    await refreshData();
    render();
    return;
  }
  if (action === 'analysis-run') {
    const saran = restockSuggestions(state.items);
    if (saran.length === 0) return;
    state.aiBusy = true;
    state.status = null;
    render();
    try {
      const out = await analyzeRestock(saran, state.items);
      state.analysis = out;
      setStatus('success', `Analisis selesai — ${labelForSource(out.source)}.`);
    } catch (err) {
      // err.message sudah ramah (ai.js: 429 -> "AI lagi sibuk…"), jadi
      // jangan tambah "Coba lagi" kedua kalinya.
      setStatus('error', `Analisis AI gagal: ${err.message} Kalau tetap gagal, pakai saran restock di atas.`);
    } finally {
      state.aiBusy = false;
      render();
    }
  }
});

appEl.addEventListener('input', (e) => {
  // Total jualan otomatis.
  if (e.target.id === 'jual-jumlah' || e.target.id === 'jual-item') {
    const sel = document.getElementById('jual-item');
    const qty = document.getElementById('jual-jumlah');
    const total = document.getElementById('jual-total');
    if (!sel || !qty || !total) return;
    const item = state.items.find((i) => i.id === sel.value);
    if (item) total.value = String((Number(qty.value) || 0) * item.hargaJual);
  }
  // Tampilkan kolom nama bila "Barang baru" dipilih di form belanja.
  if (e.target.id === 'beli-item') {
    const wrap = document.getElementById('beli-nama-wrap');
    if (wrap) wrap.hidden = e.target.value !== '';
  }
  // Simpan draf catatan agar tidak hilang saat render ulang.
  if (e.target.id === 'catat-text') {
    state.draftNote = e.target.value;
  }
});

appEl.addEventListener('change', (e) => {
  if (e.target.id === 'catat-foto') {
    const file = e.target.files && e.target.files[0];
    if (state.photoPreview) URL.revokeObjectURL(state.photoPreview);
    state.photoPreview = file ? URL.createObjectURL(file) : null;
    // Simpan File-nya di state: render() di bawah membuat ulang DOM dan
    // menghancurkan <input type=file> beserta file yang dipilih.
    state.photoFile = file || null;
    render();
  }
});

appEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  const kind = form.dataset.form;
  const data = new FormData(form);

  if (kind === 'item-add') {
    const item = {
      nama: String(data.get('nama') || '').trim(),
      stok: Number(data.get('stok')),
      hargaBeli: Number(data.get('hargaBeli')),
      hargaJual: Number(data.get('hargaJual')),
    };
    if (!item.nama) return;
    await saveItem(item);
    setStatus('success', `“${item.nama}” masuk ke stok.`);
    await refreshData();
    render();
    return;
  }

  if (kind === 'item-edit') {
    const id = form.dataset.id;
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    await saveItem({
      ...item,
      nama: String(data.get('nama') || '').trim(),
      stok: Number(data.get('stok')),
      hargaBeli: Number(data.get('hargaBeli')),
      hargaJual: Number(data.get('hargaJual')),
    });
    state.editingId = null;
    setStatus('success', 'Barang sudah diperbarui.');
    await refreshData();
    render();
    return;
  }

  if (kind === 'catat-ai') {
    const fileInput = form.querySelector('#catat-foto');
    // Input file hasil render ulang tidak lagi memegang file yang dipilih
    // (lihat handler change di atas) — pakai File yang disimpan di state.
    const file =
      (fileInput && fileInput.files ? fileInput.files[0] : null) || state.photoFile;
    const text = String(data.get('catatan') || '').trim();
    if (!file && !text) {
      setStatus('error', 'Foto nota atau catatan masih kosong. Foto dulu notanya, atau ketik barangnya.');
      render();
      return;
    }
    state.aiBusy = true;
    state.aiProgress = null;
    state.extraction = null;
    state.status = null;
    render();
    try {
      // initializeDeviceModel wajib setelah interaksi user (klik tombol).
      await warmUpDeviceModel((v) => {
        state.aiProgress = v;
        render();
      });
      state.aiProgress = null;
      const out = await extractItems({ imageFile: file, text });
      state.extraction = out;
      setStatus(
        'success',
        out.items.length > 0
          ? `AI menemukan ${out.items.length} barang — ${labelForSource(out.source)}. Periksa dan simpan.`
          : `AI tidak menemukan barang — ${labelForSource(out.source)}. Coba foto yang lebih jelas.`,
      );
    } catch (err) {
      // err.message sudah ramah (ai.js: 429 -> "AI lagi sibuk…").
      setStatus('error', `Proses AI gagal: ${err.message} Kalau tetap gagal, isi barang manual di tab Stok.`);
    } finally {
      state.aiBusy = false;
      render();
    }
    return;
  }

  if (kind === 'extraction-save') {
    const ex = state.extraction;
    if (!ex) return;
    let saved = 0;
    for (let i = 0; i < ex.items.length; i += 1) {
      if (!data.get(`pakai-${i}`)) continue;
      const src = ex.items[i];
      const nama = String(src.nama).trim();
      const jumlah = Math.max(1, Number(data.get(`jumlah-${i}`)) || 1);
      const hargaBeli = Math.max(0, Number(data.get(`beli-${i}`)) || 0);
      const hargaJual = Math.max(0, Number(data.get(`jual-${i}`)) || 0);
      const existing = state.items.find((it) => it.nama.toLowerCase() === nama.toLowerCase());
      if (existing) {
        await saveItem({
          ...existing,
          stok: existing.stok + jumlah,
          hargaBeli: hargaBeli || existing.hargaBeli,
          hargaJual: hargaJual || existing.hargaJual,
        });
      } else {
        await saveItem({ nama, stok: jumlah, hargaBeli, hargaJual });
      }
      saved += 1;
    }
    state.extraction = null;
    state.photoPreview = null;
    state.photoFile = null;
    state.draftNote = '';
    setStatus('success', saved > 0 ? `${saved} barang disimpan ke stok.` : 'Tidak ada barang yang disimpan.');
    await refreshData();
    state.tab = 'stok';
    location.hash = 'stok';
    render();
    return;
  }

  if (kind === 'jual') {
    const item = state.items.find((i) => i.id === String(data.get('itemId')));
    const jumlah = Number(data.get('jumlah'));
    if (!item || !(jumlah > 0)) return;
    if (jumlah > item.stok) {
      setStatus('error', `Stok “${item.nama}” tinggal ${item.stok} — tidak cukup untuk jual ${jumlah}.`);
      render();
      return;
    }
    const total = jumlah * item.hargaJual;
    await addTransaction({
      jenis: 'jual',
      itemId: item.id,
      nama: item.nama,
      jumlah,
      hargaSatuan: item.hargaJual,
      hargaBeli: item.hargaBeli,
      total,
    });
    await saveItem({ ...item, stok: item.stok - jumlah });
    setStatus('success', `Penjualan dicatat: ${item.nama} × ${jumlah} = ${rupiah(total)}.`);
    await refreshData();
    render();
    return;
  }

  if (kind === 'beli') {
    const itemId = String(data.get('itemId') || '');
    const jumlah = Number(data.get('jumlah'));
    const hargaBeli = Number(data.get('hargaBeli'));
    if (!(jumlah > 0) || !(hargaBeli >= 0)) return;
    if (itemId) {
      const item = state.items.find((i) => i.id === itemId);
      if (!item) return;
      const total = jumlah * hargaBeli;
      await addTransaction({
        jenis: 'beli',
        itemId: item.id,
        nama: item.nama,
        jumlah,
        hargaSatuan: hargaBeli,
        hargaBeli,
        total,
      });
      await saveItem({ ...item, stok: item.stok + jumlah, hargaBeli });
      setStatus('success', `Belanja dicatat: ${item.nama} × ${jumlah} = ${rupiah(total)}. Stok bertambah.`);
    } else {
      const nama = String(data.get('namaBaru') || '').trim();
      if (!nama) {
        setStatus('error', 'Nama barang baru masih kosong.');
        render();
        return;
      }
      const total = jumlah * hargaBeli;
      const hargaJual = Math.round(hargaBeli * 1.2);
      const saved = await saveItem({ nama, stok: jumlah, hargaBeli, hargaJual });
      await addTransaction({
        jenis: 'beli',
        itemId: saved.id,
        nama,
        jumlah,
        hargaSatuan: hargaBeli,
        hargaBeli,
        total,
      });
      setStatus('success', `Barang baru “${nama}” masuk stok (${jumlah} pcs). Harga jual disarankan ${rupiah(hargaJual)}.`);
    }
    await refreshData();
    render();
  }
});

/* ------------------------------ init ------------------------------ */

window.addEventListener('hashchange', () => {
  const tab = (location.hash || '#stok').replace('#', '');
  if (TABS.some((t) => t.id === tab) && tab !== state.tab) {
    state.tab = tab;
    render();
  }
});

(async function init() {
  const initErr = getInitError();
  if (initErr) {
    setStatus('error', 'Tidak tersambung ke layanan — periksa internet; data tetap tersimpan di HP ini.');
  }
  // Tampilkan layar muat dulu: refreshData() menunggu auth anonim siap
  // (bisa beberapa detik di internet lambat) — tanpa ini aplikasi
  // tampil kosong / daftar stok kosong padahal data sedang dimuat.
  state.loading = true;
  render();
  // Nama model dari Remote Config (background, tidak memblokir).
  initRemoteConfig();
  // Hitung offset jam server di background (tidak memblokir) supaya
  // tanggal transaksi pertama sudah memakai jam server.
  warmUpServerTime();
  // Cek + pre-download Gemini Nano di background (skill advanced §1);
  // gagal/tidak didukung -> tetap jalan via cloud.
  checkDeviceAvailability((p) => {
    state.deviceAvailability = 'downloading';
    state.deviceProgress = p;
    render();
  }).then((status) => {
    state.deviceAvailability = status;
    state.deviceProgress = null;
    render();
  });
  await refreshData();
  state.loading = false;
  render();
  // Isi total jualan awal bila tab Jualan dirender pertama kali.
  const total = document.getElementById('jual-total');
  const sel = document.getElementById('jual-item');
  if (total && sel) {
    const item = state.items.find((i) => i.id === sel.value);
    if (item) total.value = String(item.hargaJual);
  }
})();
