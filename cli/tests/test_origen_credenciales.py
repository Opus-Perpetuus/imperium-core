"""La sesión no se pega a una URL de otro origen (#663, #766)."""

from __future__ import annotations

import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

import pytest

from imperium_cli.exits import CliError
from imperium_cli.httpc import request
from imperium_cli.tui.app import Backend

PERFIL = {"url": "https://nucleo.mx", "token": "icli_T"}
SIN_TOKEN = (
    "//host/x.png",
    "https://otro.mx/x",
    "http://nucleo.mx.evil.com/x",
    "https://nucleo.mx@evil.com/x",
)
CON_BARRA = (
    "/\\otro-host/x",
    "\\\\otro-host/x",
    "/\\\\otro-host/x",
)
OTRO_ORIGEN = "La ruta apunta a otro origen: no se manda la sesión"


class _Resp:
    status = 200
    headers: dict[str, str] = {}

    def __init__(self, body: bytes = b"{}"):
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _abrir(seen):
    def urlopen(req, timeout=30, context=None):
        seen.append(req)
        return _Resp()

    return urlopen


def _prohibido(*_args, **_kwargs):
    raise AssertionError("urlopen no debía llamarse")


def test_imagen_no_lleva_bearer_a_otro_origen(monkeypatch):
    from imperium_cli.tui import app as app_mod

    seen = []

    def fake_read(url, timeout=10, max_bytes=0, headers=None):
        seen.append((url, (headers or {}).get("Authorization")))
        return b"x", url

    monkeypatch.setattr(app_mod, "read_source", fake_read)
    backend = app_mod.Backend(PERFIL)
    for src in SIN_TOKEN + CON_BARRA:
        url, headers = backend.image_request(src)
        auth = headers.get("Authorization")
        parts = urlsplit(url)
        if auth:
            assert (parts.scheme, parts.netloc) == ("https", "nucleo.mx"), src
        backend.fetch_bytes(src)

    for url, auth in seen:
        if auth:
            parts = urlsplit(url)
            assert (parts.scheme, parts.netloc) == ("https", "nucleo.mx"), url

    for src in SIN_TOKEN:
        url, headers = backend.image_request(src)
        assert headers.get("Authorization") is None, src
        assert (urlsplit(url).scheme, urlsplit(url).netloc) != ("https", "nucleo.mx") or "evil" in urlsplit(url).netloc

    for src in CON_BARRA:
        url, headers = backend.image_request(src)
        parts = urlsplit(url)
        assert (parts.scheme, parts.netloc) == ("https", "nucleo.mx"), src
        assert "\\" in parts.path
        assert headers.get("Authorization") == "Bearer icli_T"


def test_barras_invertidas_llegan_al_servidor_del_perfil():
    got: dict[str, tuple[str | None, str | None]] = {}

    class H(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            got[self.path] = (self.headers.get("Host"), self.headers.get("Authorization"))
            body = b"ok"
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        backend = Backend({"url": base, "token": "icli_T"})
        assert backend.fetch_bytes("/\\otro-host/x") == b"ok"
        assert backend.fetch_bytes("\\\\otro-host/x") == b"ok"
    finally:
        srv.shutdown()
        srv.server_close()

    host_a, auth_a = got["/\\otro-host/x"]
    host_b, auth_b = got["/\\\\otro-host/x"]
    assert host_a is not None and host_a.startswith("127.0.0.1:")
    assert host_b is not None and host_b.startswith("127.0.0.1:")
    assert "otro-host" not in host_a and "otro-host" not in host_b
    assert auth_a == auth_b == "Bearer icli_T"


def test_request_no_abre_socket_si_la_ruta_es_otro_origen(monkeypatch):
    monkeypatch.setattr(urllib.request, "urlopen", _prohibido)
    for path in ("//otro-host/x", "///otro-host/x"):
        for cred in ({"token": "icli_T"}, {"cookie": "connect.sid=abc"}):
            with pytest.raises(CliError, match=OTRO_ORIGEN):
                request("https://nucleo.mx", "GET", path, **cred)


def test_request_mismo_origen_sigue_mandando_bearer(monkeypatch):
    seen = []
    monkeypatch.setattr(urllib.request, "urlopen", _abrir(seen))
    status, _headers, body = request("https://nucleo.mx", "GET", "/api/auth/", token="icli_T")
    assert status == 200 and body == b"{}"
    assert len(seen) == 1
    assert seen[0].full_url == "https://nucleo.mx/api/auth/"
    assert seen[0].get_header("Authorization") == "Bearer icli_T"

    seen.clear()
    request("https://Nucleo.MX:443", "GET", "/api/auth/", token="icli_T")
    assert seen[0].get_header("Authorization") == "Bearer icli_T"
    assert urlsplit(seen[0].full_url).hostname == "nucleo.mx"

    seen.clear()
    request("https://nucleo.mx", "GET", "//nucleo.mx/api/x", token="icli_T")
    assert seen[0].full_url == "https://nucleo.mx/api/x"
    assert seen[0].get_header("Authorization") == "Bearer icli_T"


def test_request_sin_credencial_no_cambia(monkeypatch):
    seen = []
    monkeypatch.setattr(urllib.request, "urlopen", _abrir(seen))
    request("https://nucleo.mx", "GET", "//otro-host/x")
    request("https://nucleo.mx", "GET", "///otro-host/x")
    assert [req.full_url for req in seen] == [
        "https://otro-host/x",
        "https://nucleo.mx/otro-host/x",
    ]
    assert all(req.get_header("Authorization") is None for req in seen)
    assert all(req.get_header("Cookie") is None for req in seen)


def test_request_otro_puerto_no_manda_la_sesion(monkeypatch):
    monkeypatch.setattr(urllib.request, "urlopen", _prohibido)
    with pytest.raises(CliError, match=OTRO_ORIGEN):
        request("https://nucleo.mx", "GET", "//nucleo.mx:8443/x", token="icli_T")
