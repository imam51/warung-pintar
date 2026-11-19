"""Retest 14 — restock pindah ke gemini-3.5-flash-lite (switch 19 Nov ~12:05 WIB).

Tujuan: buktikan restock jalan TANPA 429 di flash-lite, dan model yang
benar-benar dipanggil adalah gemini-3.5-flash-lite (bukan 3.8-flash yang
kuotanya habis). Bukti model = URL request AI Logic SDK
(generativelanguage.googleapis.com/.../models/<nama-model>:...).

HANYA restock 1x (jangan bakar kuota): buka Ringkasan, klik
"Minta Analisis AI", tunggu selesai/gagal. Screenshot 14-ringkasan-ai.png.
Hasil ke /tmp/verify14.json.
"""
import json
import os
import time

from playwright.sync_api import sync_playwright

from playtest import launch_kwargs

BASE = "http://localhost:5173"
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(REPO, "screenshots")
RESULT_FILE = "/tmp/verify14.json"

console_log = []
page_errors = []
ai_requests = []  # {url, method, status}
results = {}


def save():
    results["console_log"] = console_log
    results["page_errors"] = page_errors
    results["ai_requests"] = ai_requests
    with open(RESULT_FILE, "w") as f:
        json.dump(results, f, indent=2, ensure_ascii=False)


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kwargs())
        page = browser.new_page(viewport={"width": 1280, "height": 720})
        page.on("console", lambda m: console_log.append(f"[{m.type}] {m.text[:400]}"))
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        def on_request(req):
            url = req.url
            if (
                "generativelanguage" in url
                or "firebasevertexai" in url
                or "aiplatform" in url
                or "firestore.googleapis.com" in url and "items" in url
            ):
                ai_requests.append({"url": url, "method": req.method, "status": None})

        def on_response(resp):
            url = resp.url
            if "generativelanguage" in url or "firebasevertexai" in url or "aiplatform" in url:
                ai_requests.append({"url": url, "method": "RESPONSE", "status": resp.status})

        page.on("request", on_request)
        page.on("response", on_response)

        page.goto(BASE)
        page.wait_for_load_state("load")
        page.wait_for_selector("h1", timeout=15000)
        page.wait_for_selector(".stock-item, .empty", timeout=30000)
        page.wait_for_timeout(3000)
        results["stock_items"] = page.locator(".stock-item").count()
        results["mode_lokal_console"] = any(
            "pakai data lokal" in c or "pakai mode lokal" in c for c in console_log
        )
        save()

        # --- RESTOCK 1x ---
        page.locator('.nav-btn[data-tab="ringkasan"]').click()
        page.wait_for_timeout(800)
        results["low_stock_rows"] = page.locator(".tx-list li").count()
        btn = page.locator('button[data-action="analysis-run"]')
        if btn.count() == 0:
            results["restock_status"] = "TOMBOL TIDAK ADA (tidak ada barang menipis)"
            save()
            print(json.dumps(results, indent=2, ensure_ascii=False))
            browser.close()
            return
        t0 = time.time()
        btn.click()
        try:
            page.wait_for_function(
                """() => document.body.innerText.includes('Analisis selesai')
                    || document.body.innerText.includes('Analisis AI gagal')""",
                timeout=120000,
            )
            results["restock_durasi_dtk"] = round(time.time() - t0, 1)
        except Exception as e:
            results["restock_timeout"] = str(e)[:200]
        save()
        results["restock_status"] = (
            page.locator(".status").first.inner_text()
            if page.locator(".status").count()
            else None
        )
        results["analysis_source"] = (
            page.locator(".ai-source").first.inner_text()
            if page.locator(".ai-source").count()
            else None
        )
        # Teks analisis: paragraf di section Saran restock setelah badge
        try:
            section = page.locator('section[aria-label="Saran restock"]')
            results["analysis_text"] = section.inner_text()[:1500]
        except Exception as e:
            results["analysis_text_error"] = str(e)[:150]
        results["has_429"] = any("429" in c for c in console_log) or any(
            r.get("status") == 429 for r in ai_requests
        )
        results["ai_models_called"] = sorted(
            {
                u.split("/models/")[1].split(":")[0].split("/")[0]
                for r in ai_requests
                for u in [r["url"]]
                if "/models/" in u
            }
        )
        save()
        page.screenshot(path=os.path.join(OUT, "14-ringkasan-ai.png"), full_page=True)
        print(json.dumps(results, indent=2, ensure_ascii=False))
        browser.close()


if __name__ == "__main__":
    main()
