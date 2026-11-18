"""Playtest Warung Pintar (skill webapp-testing).

Pola skill: reconnaissance-then-action dengan sync_playwright.
Dijalankan LEWAT scripts/with_server.py (server dikelola otomatis).
Chromium di VM ini butuh shim egress lokal (lihat launch_kwargs) —
jalankan shim sebagai server kedua:

  python3 <skill>/scripts/with_server.py \
    --server "npm run dev" --port 5173 \
    --server "python3 scripts/egress-shim.py" --port 3129 \
    -- ~/workspace/.venv-playwright/bin/python scripts/playtest.py

Yang dicek:
  1. Aplikasi termuat, judul + 4 tab tampil, 0 console error saat muat.
  2. Tab Stok: data contoh tampil; tambah barang manual -> muncul di daftar.
  3. Tab Jualan: catat penjualan -> stok berkurang; ringkasan berubah.
  4. Tab Catat AI: proses catatan teks dengan AI ASLI (Firebase AI Logic)
     -> catat sumber inferensi (ON_DEVICE/IN_CLOUD) atau error persisnya.
  5. Screenshot 1280x720 (stok, catat, ringkasan) + 390x844 (mobile stok).
"""
import json
import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5173"
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "screenshots")
os.makedirs(OUT, exist_ok=True)

console_errors = []
page_errors = []


def launch_kwargs():
    """Chromium headless di VM ini TIDAK BISA memakai egress proxy runtime
    secara langsung (CONNECT Chromium ditolak proxy — terbukti butuh header
    `Proxy-Connection: Keep-Alive` yang Chromium tidak kirim). Solusinya:
    shim lokal scripts/egress-shim.py di 127.0.0.1:3129 (dijalankan sebagai
    server kedua via with_server.py) — Chromium diarahkan ke shim tanpa
    auth, shim yang meneruskan CONNECT ke upstream dengan header yang
    benar. Tanpa shim, request Firestore/AI gagal
    ERR_TUNNEL_CONNECTION_FAILED dan aplikasi jatuh ke mode lokal."""
    return {
        "headless": True,
        "executable_path": os.path.expanduser(
            "~/.cache/ms-playwright/chromium-1193/chrome-linux/chrome"
        ),
        "args": ["--no-sandbox", "--ignore-certificate-errors"],
        "proxy": {
            "server": "http://127.0.0.1:3129",
            "bypass": "localhost,127.0.0.1",
        },
    }


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kwargs())
        page = browser.new_page(viewport={"width": 1280, "height": 720})
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        page.goto(BASE)
        # Jangan pakai networkidle: SDK Firestore terus retry sehingga
        # network tidak pernah benar-benar idle. Tunggu render nyata:
        # h1 + (daftar stok ATAU empty state) — Firestore timeout 8 dtk
        # + seed, jadi beri batas 30 dtk.
        page.wait_for_load_state("load")
        page.wait_for_selector("h1", timeout=15000)
        page.wait_for_selector(".stock-item, .empty", timeout=30000)

        checks = {}

        # 1. Muat awal
        checks["title"] = page.title()
        checks["h1"] = page.locator("h1").inner_text() if page.locator("h1").count() else None
        checks["nav_buttons"] = page.locator(".nav-btn").count()
        checks["stock_items_initial"] = page.locator(".stock-item").count()
        page.screenshot(path=os.path.join(OUT, "01-stok.png"))

        # 2. Tambah barang manual
        page.fill("#add-nama", "Sabun Mandi")
        page.fill("#add-stok", "6")
        page.fill("#add-beli", "4500")
        page.fill("#add-jual", "6000")
        page.locator('form[data-form="item-add"] button[type="submit"]').click()
        page.wait_for_timeout(1200)
        checks["stock_items_after_add"] = page.locator(".stock-item").count()
        checks["sabun_visible"] = page.locator("text=Sabun Mandi").count() > 0

        # 3. Catat penjualan: pilih barang pertama, jual 1
        page.locator('.nav-btn[data-tab="jualan"]').click()
        page.wait_for_timeout(800)
        page.select_option("#jual-item", index=0)
        page.fill("#jual-jumlah", "1")
        page.wait_for_timeout(300)
        checks["jual_total"] = page.locator("#jual-total").input_value()
        page.locator('form[data-form="jual"] button[type="submit"]').click()
        page.wait_for_timeout(1200)
        checks["jual_status"] = page.locator(".status").first.inner_text() if page.locator(".status").count() else None

        # 4. Ringkasan berubah
        page.locator('.nav-btn[data-tab="ringkasan"]').click()
        page.wait_for_timeout(800)
        checks["ringkasan_values"] = [v.inner_text() for v in page.locator(".summary-card .value").all()]
        page.screenshot(path=os.path.join(OUT, "03-ringkasan.png"))

        # 5. AI: proses catatan teks (AI ASLI — catat sumber atau error)
        page.locator('.nav-btn[data-tab="catat"]').click()
        page.wait_for_timeout(800)
        page.fill("#catat-text", "Gula 5 17500\nMinyak 2 38500")
        page.locator('form[data-form="catat-ai"] button[type="submit"]').click()
        # AI bisa lambat (download model / cloud): tunggu sampai 90 dtk
        try:
            page.wait_for_selector(".result-table, .status-error", timeout=90000)
        except Exception as e:
            checks["ai_wait_timeout"] = str(e)
        page.wait_for_timeout(1000)
        ai_source = page.locator(".ai-source").first.inner_text() if page.locator(".ai-source").count() else None
        ai_status = page.locator(".status").first.inner_text() if page.locator(".status").count() else None
        checks["ai_source_label"] = ai_source
        checks["ai_status"] = ai_status
        checks["ai_rows"] = page.locator(".result-table tbody tr").count()
        page.screenshot(path=os.path.join(OUT, "02-catat-ai.png"))

        # 6. Mobile 390x844 — tab Stok
        page.set_viewport_size({"width": 390, "height": 844})
        page.locator('.nav-btn[data-tab="stok"]').click()
        page.wait_for_timeout(800)
        page.screenshot(path=os.path.join(OUT, "04-stok-mobile.png"))

        checks["console_errors"] = console_errors
        checks["page_errors"] = page_errors
        print(json.dumps(checks, indent=2, ensure_ascii=False))
        browser.close()


if __name__ == "__main__":
    main()
