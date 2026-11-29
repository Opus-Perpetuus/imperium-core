"""Cliente HTTP mínimo (urllib). Un intento; nunca reintenta solo el login."""

from __future__ import annotations

import json
import ssl
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import SplitResult, urljoin, urlsplit

from .exits import CliError, RED, code_for_status

CLIENT_HEADER = "imperium-cli"
DEFAULT_TIMEOUT = 30


def join(base: str, path: str) -> str:
    origin = base.rstrip("/") + "/"
    rel = path if path.startswith("/") else "/" + path
    return urljoin(origin, rel[1:] if False else rel)


def _clave_origen(parts: SplitResult) -> tuple[str, str, int | None, str] | None:
    """scheme, host, puerto y userinfo. Host en minúsculas; el puerto por defecto queda explícito."""
    scheme = (parts.scheme or "").lower()
    try:
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if not scheme or not host:
        return None
    if port is None:
        port = {"https": 443, "http": 80}.get(scheme)
    user = parts.netloc.rsplit("@", 1)[0] if "@" in parts.netloc else ""
    return scheme, host.lower(), port, user


def _red_ajena(path: str, base: SplitResult) -> bool:
    """`//host` y `///host` (WHATWG) cuyo host no es el del perfil.

    urljoin deja `///host/...` en el perfil; un navegador lo manda a ese host.
    """
    i = 0
    while i < len(path) and path[i] == "/":
        i += 1
    if i < 2:
        return False
    authority = path[i:].split("/", 1)[0]
    if not authority:
        return True
    try:
        host = urlsplit(f"//{authority}").hostname
        base_host = base.hostname
    except ValueError:
        return True
    if not host:
        return True
    return host.lower() != (base_host or "").lower()


def request(
    base: str,
    method: str,
    path: str,
    *,
    token: str | None = None,
    cookie: str | None = None,
    body: Any = None,
    timeout: float = DEFAULT_TIMEOUT,
    accept: str = "application/json",
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    url = join(base, path)
    if token or cookie:
        destino, propio = urlsplit(url), urlsplit(base)
        mismo = _clave_origen(destino) == _clave_origen(propio)
        if not mismo or not destino.netloc or _red_ajena(path, propio):
            raise CliError("La ruta apunta a otro origen: no se manda la sesión")
    data = None
    headers = {
        "accept": accept,
        "user-agent": f"{CLIENT_HEADER}/{_ua_version()}",
        "x-imperium-client": CLIENT_HEADER,
    }
    if extra_headers:
        headers.update(extra_headers)
    if token:
        headers["authorization"] = f"Bearer {token}"
    if cookie:
        headers["cookie"] = cookie
    if body is not None:
        raw = json.dumps(body).encode("utf-8")
        data = raw
        headers["content-type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method.upper(), headers=headers)
    context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=context) as res:
            payload = res.read()
            return int(res.status), {k.lower(): v for k, v in res.headers.items()}, payload
    except urllib.error.HTTPError as err:
        payload = err.read() if err.fp else b""
        return int(err.code), {k.lower(): v for k, v in err.headers.items()}, payload
    except urllib.error.URLError as err:
        raise CliError(f"No se pudo conectar con {url}: {err.reason}", RED) from err
    except TimeoutError as err:
        raise CliError(f"Se agotó el tiempo de espera de {url}", RED) from err


def request_json(
    base: str,
    method: str,
    path: str,
    **kwargs: Any,
) -> tuple[int, dict[str, str], Any]:
    status, headers, raw = request(base, method, path, **kwargs)
    parsed: Any = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed = raw.decode("utf-8", errors="replace")
    if status >= 400:
        message = _message_of(parsed) or f"El servidor respondió {status}"
        raise CliError(message, code_for_status(status), status=status)
    return status, headers, parsed


def _message_of(parsed: Any) -> str:
    if isinstance(parsed, dict):
        for key in ("message", "error", "mensaje"):
            value = parsed.get(key)
            if isinstance(value, str) and value.strip():
                return value
    return ""


def cookie_from_headers(headers: dict[str, str]) -> str:
    # urllib expone set-cookie; si hay varias, las unimos.
    value = headers.get("set-cookie") or headers.get("set-cookie2") or ""
    parts = []
    for chunk in value.split(","):
        first = chunk.split(";", 1)[0].strip()
        if "=" in first:
            parts.append(first)
    # Puede partir cookies mal si hay expires=...; nos quedamos con connect.sid si aparece.
    for part in parts:
        if part.lower().startswith("connect.sid="):
            return part
    return parts[0] if parts else ""


def _ua_version() -> str:
    from .version import cli_version

    return cli_version()
