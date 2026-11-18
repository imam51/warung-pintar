"""Egress shim (HANYA untuk pengujian lokal di VM ini).

Masalah: Chromium headless di VM ini gagal memakai egress proxy runtime
(`ERR_TUNNEL_CONNECTION_FAILED` untuk SEMUA host). Penyelidikan membuktikan
proxy upstream menerima CONNECT dan TLS bekerja — TAPI hanya bila request
CONNECT membawa header `Proxy-Connection: Keep-Alive` (tanpa header itu,
handshake TLS di dalam tunnel menggantung). Chromium tidak mengirim header
itu, curl/Python dengan header itu berhasil.

Shim ini: menerima CONNECT polos dari Chromium di 127.0.0.1:3129, lalu
meneruskan CONNECT ke upstream (dari env HTTPS_PROXY, termasuk kredensial
yang dibaca saat runtime — password proxy berotasi tiap exec call, jadi
jangan pernah hardcode) DENGAN header `Proxy-Connection: Keep-Alive`,
kemudian merelay byte dua arah.

Pemakaian (bersama with_server.py):
  python3 scripts/egress-shim.py            # listen 127.0.0.1:3129
  # Chromium diarahkan ke proxy http://127.0.0.1:3129 (tanpa auth).

BUKAN bagian dari aplikasi produksi — hanya alat tes. Jangan deploy.
"""
import base64
import os
import select
import socket
import threading
from urllib.parse import urlparse

LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 3129
BUF = 65536


def log(*args):
    print("[egress-shim]", *args, flush=True)


def relay(src, dst):
    try:
        while True:
            r, _, _ = select.select([src], [], [], 120)
            if not r:
                break
            data = src.recv(BUF)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def handle(client, upstream):
    try:
        # Baca request CONNECT dari Chromium (satu request, akhiri di \r\n\r\n).
        buf = b""
        client.settimeout(15)
        while b"\r\n\r\n" not in buf and len(buf) < 8192:
            chunk = client.recv(4096)
            if not chunk:
                return
            buf += chunk
        line = buf.split(b"\r\n", 1)[0].decode("latin-1")
        parts = line.split(" ")
        if len(parts) < 2 or parts[0].upper() != "CONNECT":
            client.sendall(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
            return
        target = parts[1]

        up = socket.create_connection((upstream.hostname, upstream.port), timeout=15)
        req = (
            f"CONNECT {target} HTTP/1.1\r\n"
            f"Host: {target}\r\n"
            "Proxy-Connection: Keep-Alive\r\n"
        )
        if upstream.username:
            cred = base64.b64encode(
                f"{upstream.username}:{upstream.password or ''}".encode()
            ).decode()
            req += f"Proxy-Authorization: Basic {cred}\r\n"
        req += "\r\n"
        up.sendall(req.encode())
        resp = b""
        up.settimeout(15)
        while b"\r\n\r\n" not in resp and len(resp) < 8192:
            chunk = up.recv(4096)
            if not chunk:
                break
            resp += chunk
        if b" 200 " not in resp.split(b"\r\n", 1)[0]:
            log("upstream menolak CONNECT", target, resp[:120])
            client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            up.close()
            return
        client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        client.settimeout(None)
        up.settimeout(None)
        t1 = threading.Thread(target=relay, args=(client, up), daemon=True)
        t2 = threading.Thread(target=relay, args=(up, client), daemon=True)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
    except Exception as e:  # noqa: BLE001 — shim tes, log lalu lanjut
        log("handle error:", repr(e)[:200])
    finally:
        try:
            client.close()
        except OSError:
            pass


def main():
    proxy_url = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    if not proxy_url:
        raise SystemExit("HTTPS_PROXY tidak diset — shim butuh upstream proxy.")
    upstream = urlparse(proxy_url)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((LISTEN_HOST, LISTEN_PORT))
    srv.listen(32)
    log(f"listen {LISTEN_HOST}:{LISTEN_PORT} -> upstream {upstream.hostname}:{upstream.port}")
    while True:
        client, _ = srv.accept()
        threading.Thread(target=handle, args=(client, upstream), daemon=True).start()


if __name__ == "__main__":
    main()
