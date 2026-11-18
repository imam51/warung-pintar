"""Screenshot pasca-perbaikan (dengan shim egress).

Menjalankan: via with_server.py dengan 2 server (dev + shim), sama
seperti playtest. Menghasilkan screenshots/01..04 yang baru.
"""
import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5173/"
OUT = os.path.expanduser("~/workspace/buildhybridai/warung-pintar/screenshots")

with sync_playwright() as p:
    browser = p.chromium.launch(
        headless=True,
        executable_path=os.path.expanduser(
            "~/.cache/ms-playwright/chromium-1193/chrome-linux/chrome"
        ),
        args=["--no-sandbox", "--ignore-certificate-errors"],
        proxy={"server": "http://127.0.0.1:3129", "bypass": "localhost,127.0.0.1"},
    )
    page = browser.new_page(viewport={"width": 1280, "height": 720})
    page.goto(BASE)
    page.wait_for_load_state("load")
    page.wait_for_selector("h1", timeout=15000)
    page.wait_for_selector(".stock-item, .empty", timeout=30000)
    page.wait_for_timeout(1000)
    page.screenshot(path=f"{OUT}/01-stok.png")

    # Catat AI: isi catatan + proses (akan gagal dengan pesan jujur —
    # layanan AI proyek belum di-provision; screenshot menunjukkan
    # keadaan sebenarnya).
    page.click("text=Catat AI")
    page.fill("#note-text", "Gula 5 17500\nMinyak 2 38500")
    page.click("text=Proses dengan AI")
    page.wait_for_selector(".status-error", timeout=60000)
    page.wait_for_timeout(500)
    page.screenshot(path=f"{OUT}/02-catat-ai.png")

    # Jualan: catat 1 penjualan, lalu ringkasan.
    page.click("text=Jualan")
    page.wait_for_selector(".sale-form select[name='item']", timeout=10000)
    page.select_option(".sale-form select[name='item']", index=0)
    page.click("text=Catat Penjualan")
    page.wait_for_selector(".status-success", timeout=10000)
    page.click("text=Ringkasan")
    page.wait_for_selector(".summary-grid .card", timeout=10000)
    page.wait_for_timeout(500)
    page.screenshot(path=f"{OUT}/03-ringkasan.png")
    browser.close()

    # Mobile
    browser = p.chromium.launch(
        headless=True,
        executable_path=os.path.expanduser(
            "~/.cache/ms-playwright/chromium-1193/chrome-linux/chrome"
        ),
        args=["--no-sandbox", "--ignore-certificate-errors"],
        proxy={"server": "http://127.0.0.1:3129", "bypass": "localhost,127.0.0.1"},
    )
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(BASE)
    page.wait_for_load_state("load")
    page.wait_for_selector("h1", timeout=15000)
    page.wait_for_selector(".stock-item, .empty", timeout=30000)
    page.wait_for_timeout(1000)
    page.screenshot(path=f"{OUT}/04-stok-mobile.png")
    browser.close()
    print("screenshots OK")
