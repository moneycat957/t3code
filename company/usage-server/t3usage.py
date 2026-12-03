#!/usr/bin/env python3
"""T3 Code 公司版用量统计服务。

只用 Python 标准库。客户端用激活码换设备令牌，之后按天上报 token 用量；
管理后台在 /admin/，用 T3USAGE_ADMIN_PASSWORD 登录。

命令行：
  python3 t3usage.py serve
  python3 t3usage.py add 张三 [--note 运营部] [--max-devices 3]
  python3 t3usage.py list
  python3 t3usage.py disable <人员ID> | enable <人员ID>
  python3 t3usage.py backup            # 备份数据库到 data/backups，保留 30 天
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]

HERE = Path(__file__).resolve().parent
STATIC_DIR = HERE / "static"

BIND = os.environ.get("T3USAGE_BIND", "127.0.0.1")
PORT = int(os.environ.get("T3USAGE_PORT", "8790"))
DB_PATH = Path(os.environ.get("T3USAGE_DB", str(HERE / "data" / "usage.db")))
ADMIN_PASSWORD = os.environ.get("T3USAGE_ADMIN_PASSWORD", "")
TZ_NAME = os.environ.get("T3USAGE_TZ", "Asia/Shanghai")
# 反向代理时用于 Cookie 的路径前缀，例如 /t3usage
PUBLIC_PREFIX = os.environ.get("T3USAGE_PUBLIC_PREFIX", "/t3usage").rstrip("/")

MAX_BODY_BYTES = 512 * 1024
MAX_DAYS_PER_REPORT = 1000
MAX_TOKEN_VALUE = 10**14
SESSION_TTL_SECONDS = 7 * 24 * 3600
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TOKEN_FIELDS = (
    "inputTokens",
    "cachedInputTokens",
    "cacheCreationTokens",
    "outputTokens",
    "reasoningTokens",
)
TOKEN_COLUMNS = (
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_tokens",
    "output_tokens",
    "reasoning_tokens",
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL UNIQUE,
  max_devices INTEGER NOT NULL DEFAULT 3,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id),
  device_uid TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  revoked INTEGER NOT NULL DEFAULT 0,
  activated_at TEXT NOT NULL,
  last_seen_at TEXT,
  UNIQUE (person_id, device_uid)
);
CREATE TABLE IF NOT EXISTS usage_daily (
  device_id INTEGER NOT NULL REFERENCES devices(id),
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, day, provider, model)
);
CREATE INDEX IF NOT EXISTS usage_daily_day ON usage_daily(day);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
"""


# ---------------------------------------------------------------- 基础工具


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def local_today() -> dt.date:
    if ZoneInfo is not None:
        try:
            return dt.datetime.now(ZoneInfo(TZ_NAME)).date()
        except Exception:
            pass
    return dt.date.today()


def sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def normalize_code(raw: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", raw.upper())


def new_code() -> str:
    body = "".join(secrets.choice(CODE_ALPHABET) for _ in range(12))
    return f"T3-{body[0:4]}-{body[4:8]}-{body[8:12]}"


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db() -> None:
    with connect() as conn:
        conn.executescript(SCHEMA)


def clean_text(value: object, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def clean_int(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    number = int(value)
    if number < 0:
        return 0
    return min(number, MAX_TOKEN_VALUE)


def parse_day(value: str | None, fallback: dt.date) -> dt.date:
    if value and DAY_RE.match(value):
        try:
            return dt.date.fromisoformat(value)
        except ValueError:
            pass
    return fallback


class RateLimiter:
    """按 IP 计数失败次数，窗口内超过上限就拒绝。"""

    def __init__(self, limit: int, window_seconds: int) -> None:
        self.limit = limit
        self.window = window_seconds
        self.hits: dict[str, list[float]] = {}
        self.lock = threading.Lock()

    def blocked(self, key: str) -> bool:
        with self.lock:
            cutoff = time.time() - self.window
            hits = [t for t in self.hits.get(key, []) if t > cutoff]
            self.hits[key] = hits
            return len(hits) >= self.limit

    def fail(self, key: str) -> None:
        with self.lock:
            self.hits.setdefault(key, []).append(time.time())


LOGIN_LIMIT = RateLimiter(limit=10, window_seconds=15 * 60)
ACTIVATE_LIMIT = RateLimiter(limit=20, window_seconds=60 * 60)


# ---------------------------------------------------------------- 业务逻辑


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def create_person(name: str, note: str = "", max_devices: int = 3) -> dict:
    name = name.strip()
    if not name:
        raise ApiError(400, "bad_request", "姓名不能为空")
    max_devices = max(1, min(int(max_devices), 20))
    with connect() as conn:
        for _ in range(10):
            code = new_code()
            try:
                cur = conn.execute(
                    "INSERT INTO people (name, note, code, max_devices, created_at) VALUES (?, ?, ?, ?, ?)",
                    (name[:60], note.strip()[:200], code, max_devices, now_iso()),
                )
                return {"id": cur.lastrowid, "name": name, "code": code, "maxDevices": max_devices}
            except sqlite3.IntegrityError:
                continue
    raise ApiError(500, "internal", "生成激活码失败，请重试")


def find_person_by_code(conn: sqlite3.Connection, raw_code: str) -> sqlite3.Row | None:
    wanted = normalize_code(raw_code)
    if len(wanted) < 8:
        return None
    for row in conn.execute("SELECT * FROM people"):
        if hmac.compare_digest(normalize_code(row["code"]), wanted):
            return row
    return None


def activate(body: dict) -> dict:
    code = clean_text(body.get("code"), 64)
    device_uid = clean_text(body.get("deviceId"), 64)
    if not code or not device_uid:
        raise ApiError(400, "bad_request", "缺少激活码或设备标识")
    with connect() as conn:
        person = find_person_by_code(conn, code)
        if person is None:
            raise ApiError(404, "invalid_code", "激活码无效，请检查后重试")
        if person["disabled"]:
            raise ApiError(403, "code_disabled", "这个激活码已被停用，请联系管理员")
        existing = conn.execute(
            "SELECT * FROM devices WHERE person_id = ? AND device_uid = ?",
            (person["id"], device_uid),
        ).fetchone()
        active_others = conn.execute(
            "SELECT COUNT(*) FROM devices WHERE person_id = ? AND revoked = 0 AND device_uid != ?",
            (person["id"], device_uid),
        ).fetchone()[0]
        if active_others >= person["max_devices"]:
            raise ApiError(
                403,
                "device_limit",
                f"这个激活码已在 {active_others} 台设备上使用，达到上限，请联系管理员",
            )
        token = secrets.token_urlsafe(32)
        fields = (
            sha256(token),
            clean_text(body.get("deviceName"), 120),
            clean_text(body.get("os"), 60),
            clean_text(body.get("appVersion"), 40),
            now_iso(),
        )
        if existing is None:
            conn.execute(
                "INSERT INTO devices (person_id, device_uid, token_hash, device_name, os, app_version, activated_at, last_seen_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (person["id"], device_uid, *fields, now_iso()),
            )
        else:
            conn.execute(
                "UPDATE devices SET token_hash = ?, device_name = COALESCE(NULLIF(?, ''), device_name),"
                " os = COALESCE(NULLIF(?, ''), os), app_version = COALESCE(NULLIF(?, ''), app_version),"
                " activated_at = ?, last_seen_at = ?, revoked = 0 WHERE id = ?",
                (*fields, now_iso(), existing["id"]),
            )
    return {"ok": True, "deviceToken": token, "person": {"name": person["name"]}}


def authenticate_device(conn: sqlite3.Connection, auth_header: str | None) -> sqlite3.Row:
    if not auth_header or not auth_header.startswith("Bearer "):
        raise ApiError(401, "unauthorized", "缺少设备令牌")
    token = auth_header[len("Bearer ") :].strip()
    row = conn.execute(
        "SELECT d.*, p.name AS person_name, p.disabled AS person_disabled"
        " FROM devices d JOIN people p ON p.id = d.person_id WHERE d.token_hash = ?",
        (sha256(token),),
    ).fetchone()
    if row is None or row["revoked"]:
        raise ApiError(401, "revoked", "设备未激活或已被移除，请重新激活")
    if row["person_disabled"]:
        raise ApiError(401, "revoked", "激活码已被停用，请联系管理员")
    return row


def report_usage(auth_header: str | None, body: dict) -> dict:
    days = body.get("days")
    if not isinstance(days, list) or len(days) > MAX_DAYS_PER_REPORT:
        raise ApiError(400, "bad_request", "days 格式不对")
    rows = []
    for entry in days:
        if not isinstance(entry, dict):
            continue
        day = clean_text(entry.get("date"), 10)
        if not DAY_RE.match(day):
            continue
        provider = clean_text(entry.get("provider"), 80) or "unknown"
        model = clean_text(entry.get("model"), 160) or "unknown"
        values = [clean_int(entry.get(field)) for field in TOKEN_FIELDS]
        rows.append((day, provider, model, clean_int(entry.get("turns")), *values))
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        stamp = now_iso()
        conn.executemany(
            "INSERT INTO usage_daily (device_id, day, provider, model, turns, input_tokens, cached_input_tokens,"
            " cache_creation_tokens, output_tokens, reasoning_tokens, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (device_id, day, provider, model) DO UPDATE SET"
            " turns = excluded.turns, input_tokens = excluded.input_tokens,"
            " cached_input_tokens = excluded.cached_input_tokens,"
            " cache_creation_tokens = excluded.cache_creation_tokens,"
            " output_tokens = excluded.output_tokens, reasoning_tokens = excluded.reasoning_tokens,"
            " updated_at = excluded.updated_at",
            [(device["id"], *row, stamp) for row in rows],
        )
        conn.execute(
            "UPDATE devices SET last_seen_at = ?, app_version = COALESCE(NULLIF(?, ''), app_version) WHERE id = ?",
            (stamp, clean_text(body.get("appVersion"), 40), device["id"]),
        )
    return {"ok": True, "accepted": len(rows), "person": {"name": device["person_name"]}}


def device_status(auth_header: str | None) -> dict:
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        conn.execute("UPDATE devices SET last_seen_at = ? WHERE id = ?", (now_iso(), device["id"]))
    return {"ok": True, "person": {"name": device["person_name"]}}


# ---------------------------------------------------------------- 管理后台


def create_session() -> str:
    token = secrets.token_urlsafe(32)
    with connect() as conn:
        conn.execute("DELETE FROM admin_sessions WHERE expires_at < ?", (int(time.time()),))
        conn.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?, ?)",
            (sha256(token), int(time.time()) + SESSION_TTL_SECONDS),
        )
    return token


def session_valid(token: str | None) -> bool:
    if not token:
        return False
    with connect() as conn:
        row = conn.execute(
            "SELECT expires_at FROM admin_sessions WHERE token_hash = ?", (sha256(token),)
        ).fetchone()
    return row is not None and row["expires_at"] > time.time()


def delete_session(token: str | None) -> None:
    if token:
        with connect() as conn:
            conn.execute("DELETE FROM admin_sessions WHERE token_hash = ?", (sha256(token),))


def date_range(query: dict[str, list[str]]) -> tuple[str, str]:
    today = local_today()
    end = parse_day((query.get("to") or [None])[0], today)
    start = parse_day((query.get("from") or [None])[0], end - dt.timedelta(days=6))
    if start > end:
        start, end = end, start
    if (end - start).days > 400:
        start = end - dt.timedelta(days=400)
    return start.isoformat(), end.isoformat()


def summary(query: dict[str, list[str]]) -> dict:
    start, end = date_range(query)
    sums = ", ".join(f"SUM(u.{col}) AS {col}" for col in TOKEN_COLUMNS)
    with connect() as conn:
        people = conn.execute(
            f"SELECT p.id, p.name, p.note, p.disabled, SUM(u.turns) AS turns, {sums},"
            " MAX(d.last_seen_at) AS last_seen_at"
            " FROM people p LEFT JOIN devices d ON d.person_id = p.id"
            " LEFT JOIN usage_daily u ON u.device_id = d.id AND u.day BETWEEN ? AND ?"
            " GROUP BY p.id ORDER BY COALESCE(SUM(u.input_tokens) + SUM(u.output_tokens), 0) DESC, p.id",
            (start, end),
        ).fetchall()
        daily = conn.execute(
            f"SELECT u.day, p.id AS person_id, SUM(u.turns) AS turns, {sums}"
            " FROM usage_daily u JOIN devices d ON d.id = u.device_id JOIN people p ON p.id = d.person_id"
            " WHERE u.day BETWEEN ? AND ? GROUP BY u.day, p.id ORDER BY u.day",
            (start, end),
        ).fetchall()
        models = conn.execute(
            f"SELECT u.provider, u.model, SUM(u.turns) AS turns, {sums}"
            " FROM usage_daily u WHERE u.day BETWEEN ? AND ?"
            " GROUP BY u.provider, u.model ORDER BY SUM(u.input_tokens) + SUM(u.output_tokens) DESC",
            (start, end),
        ).fetchall()

    def row_dict(row: sqlite3.Row) -> dict:
        data = dict(row)
        for key in ("turns", *TOKEN_COLUMNS):
            data[key] = data.get(key) or 0
        return data

    return {
        "from": start,
        "to": end,
        "today": local_today().isoformat(),
        "people": [row_dict(r) for r in people],
        "daily": [row_dict(r) for r in daily],
        "models": [row_dict(r) for r in models],
    }


def list_people() -> dict:
    with connect() as conn:
        people = [dict(r) for r in conn.execute("SELECT * FROM people ORDER BY id")]
        devices = [
            dict(r)
            for r in conn.execute(
                "SELECT id, person_id, device_uid, device_name, os, app_version, revoked, activated_at, last_seen_at"
                " FROM devices ORDER BY id"
            )
        ]
    for person in people:
        person["devices"] = [d for d in devices if d["person_id"] == person["id"]]
    return {"people": people}


def set_person_disabled(person_id: int, disabled: bool) -> dict:
    with connect() as conn:
        cur = conn.execute("UPDATE people SET disabled = ? WHERE id = ?", (1 if disabled else 0, person_id))
        if cur.rowcount == 0:
            raise ApiError(404, "not_found", "找不到这个人")
    return {"ok": True}


def update_person(person_id: int, body: dict) -> dict:
    with connect() as conn:
        person = conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
        if person is None:
            raise ApiError(404, "not_found", "找不到这个人")
        name = clean_text(body.get("name"), 60) or person["name"]
        note = clean_text(body.get("note"), 200) if "note" in body else person["note"]
        max_devices = body.get("maxDevices", person["max_devices"])
        try:
            max_devices = max(1, min(int(max_devices), 20))
        except (TypeError, ValueError):
            max_devices = person["max_devices"]
        conn.execute(
            "UPDATE people SET name = ?, note = ?, max_devices = ? WHERE id = ?",
            (name, note, max_devices, person_id),
        )
    return {"ok": True}


def regenerate_code(person_id: int) -> dict:
    with connect() as conn:
        for _ in range(10):
            code = new_code()
            try:
                cur = conn.execute("UPDATE people SET code = ? WHERE id = ?", (code, person_id))
            except sqlite3.IntegrityError:
                continue
            if cur.rowcount == 0:
                raise ApiError(404, "not_found", "找不到这个人")
            return {"ok": True, "code": code}
    raise ApiError(500, "internal", "生成激活码失败，请重试")


def set_device_revoked(device_id: int, revoked: bool) -> dict:
    with connect() as conn:
        cur = conn.execute("UPDATE devices SET revoked = ? WHERE id = ?", (1 if revoked else 0, device_id))
        if cur.rowcount == 0:
            raise ApiError(404, "not_found", "找不到这台设备")
    return {"ok": True}


def export_csv(query: dict[str, list[str]]) -> str:
    start, end = date_range(query)
    with connect() as conn:
        rows = conn.execute(
            "SELECT u.day, p.name, p.note, d.device_name, u.provider, u.model, u.turns,"
            " u.input_tokens, u.cached_input_tokens, u.cache_creation_tokens, u.output_tokens, u.reasoning_tokens"
            " FROM usage_daily u JOIN devices d ON d.id = u.device_id JOIN people p ON p.id = d.person_id"
            " WHERE u.day BETWEEN ? AND ? ORDER BY u.day, p.name, u.provider, u.model",
            (start, end),
        ).fetchall()
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(
        ["日期", "姓名", "备注", "设备", "提供方", "模型", "轮次", "输入token(含缓存)", "缓存命中", "缓存写入", "输出token", "其中推理"]
    )
    for row in rows:
        writer.writerow(list(row))
    return "﻿" + buffer.getvalue()


# ---------------------------------------------------------------- HTTP


class Handler(BaseHTTPRequestHandler):
    server_version = "t3usage/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # noqa: D401
        sys.stderr.write("%s %s\n" % (self.client_ip(), fmt % args))

    def client_ip(self) -> str:
        return self.headers.get("X-Real-IP") or self.client_address[0]

    # ---- 响应工具
    def send_body(self, status: int, body: bytes, content_type: str, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status: int, payload: dict, extra: dict | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_body(status, body, "application/json; charset=utf-8", extra)

    def send_error_json(self, err: ApiError) -> None:
        self.send_json(err.status, {"ok": False, "error": err.code, "message": err.message})

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY_BYTES:
            raise ApiError(413, "too_large", "请求太大")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            raise ApiError(415, "bad_request", "需要 JSON")
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "bad_request", "JSON 格式不对")
        if not isinstance(data, dict):
            raise ApiError(400, "bad_request", "JSON 格式不对")
        return data

    def session_cookie(self) -> str | None:
        for part in (self.headers.get("Cookie") or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == "t3usage_session":
                return value
        return None

    def require_admin(self) -> None:
        if not session_valid(self.session_cookie()):
            raise ApiError(401, "login_required", "请先登录")

    def serve_static(self, name: str, content_type: str) -> None:
        path = STATIC_DIR / name
        body = path.read_bytes()
        self.send_body(
            200,
            body,
            content_type,
            {
                "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
                "Referrer-Policy": "no-referrer",
                "X-Frame-Options": "DENY",
            },
        )

    # ---- 路由
    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        try:
            if url.path in ("/", "/healthz"):
                self.send_body(200, b"ok\n", "text/plain; charset=utf-8")
            elif url.path == "/admin":
                self.send_body(302, b"", "text/plain", {"Location": "admin/"})
            elif url.path == "/admin/":
                self.serve_static("admin.html", "text/html; charset=utf-8")
            elif url.path == "/admin/app.js":
                self.serve_static("admin.js", "text/javascript; charset=utf-8")
            elif url.path == "/admin/app.css":
                self.serve_static("admin.css", "text/css; charset=utf-8")
            elif url.path == "/api/v1/status":
                self.send_json(200, device_status(self.headers.get("Authorization")))
            elif url.path == "/admin/api/me":
                self.send_json(200, {"ok": True, "loggedIn": session_valid(self.session_cookie())})
            elif url.path == "/admin/api/summary":
                self.require_admin()
                self.send_json(200, summary(query))
            elif url.path == "/admin/api/people":
                self.require_admin()
                self.send_json(200, list_people())
            elif url.path == "/admin/api/export.csv":
                self.require_admin()
                start, end = date_range(query)
                body = export_csv(query).encode("utf-8")
                self.send_body(
                    200,
                    body,
                    "text/csv; charset=utf-8",
                    {"Content-Disposition": f'attachment; filename="t3-usage-{start}-{end}.csv"'},
                )
            else:
                raise ApiError(404, "not_found", "没有这个地址")
        except ApiError as err:
            self.send_error_json(err)
        except Exception as exc:  # pragma: no cover
            self.log_message("error %r", exc)
            self.send_error_json(ApiError(500, "internal", "服务器出错"))

    def do_POST(self) -> None:
        url = urlsplit(self.path)
        ip = self.client_ip()
        try:
            body = self.read_json()
            if url.path == "/api/v1/activate":
                if ACTIVATE_LIMIT.blocked(ip):
                    raise ApiError(429, "rate_limited", "尝试次数太多，请一小时后再试")
                try:
                    self.send_json(200, activate(body))
                except ApiError as err:
                    if err.code == "invalid_code":
                        ACTIVATE_LIMIT.fail(ip)
                    raise
            elif url.path == "/api/v1/usage":
                self.send_json(200, report_usage(self.headers.get("Authorization"), body))
            elif url.path == "/admin/api/login":
                if LOGIN_LIMIT.blocked(ip):
                    raise ApiError(429, "rate_limited", "尝试次数太多，请 15 分钟后再试")
                password = clean_text(body.get("password"), 200)
                if not ADMIN_PASSWORD or not hmac.compare_digest(password, ADMIN_PASSWORD):
                    LOGIN_LIMIT.fail(ip)
                    raise ApiError(401, "bad_password", "密码不对")
                token = create_session()
                cookie = (
                    f"t3usage_session={token}; Path={PUBLIC_PREFIX}/admin; HttpOnly; SameSite=Strict;"
                    f" Max-Age={SESSION_TTL_SECONDS}"
                )
                self.send_json(200, {"ok": True}, {"Set-Cookie": cookie})
            elif url.path == "/admin/api/logout":
                delete_session(self.session_cookie())
                cookie = f"t3usage_session=; Path={PUBLIC_PREFIX}/admin; HttpOnly; SameSite=Strict; Max-Age=0"
                self.send_json(200, {"ok": True}, {"Set-Cookie": cookie})
            else:
                self.require_admin()
                self.handle_admin_post(url.path, body)
        except ApiError as err:
            self.send_error_json(err)
        except Exception as exc:  # pragma: no cover
            self.log_message("error %r", exc)
            self.send_error_json(ApiError(500, "internal", "服务器出错"))

    def handle_admin_post(self, path: str, body: dict) -> None:
        if path == "/admin/api/people":
            max_devices = body.get("maxDevices", 3)
            try:
                max_devices = int(max_devices)
            except (TypeError, ValueError):
                max_devices = 3
            person = create_person(clean_text(body.get("name"), 60), clean_text(body.get("note"), 200), max_devices)
            self.send_json(200, {"ok": True, "person": person})
            return
        match = re.fullmatch(r"/admin/api/people/(\d+)/(disable|enable|update|regenerate-code)", path)
        if match:
            person_id = int(match.group(1))
            action = match.group(2)
            if action == "disable":
                self.send_json(200, set_person_disabled(person_id, True))
            elif action == "enable":
                self.send_json(200, set_person_disabled(person_id, False))
            elif action == "update":
                self.send_json(200, update_person(person_id, body))
            else:
                self.send_json(200, regenerate_code(person_id))
            return
        match = re.fullmatch(r"/admin/api/devices/(\d+)/(revoke|restore)", path)
        if match:
            self.send_json(200, set_device_revoked(int(match.group(1)), match.group(2) == "revoke"))
            return
        raise ApiError(404, "not_found", "没有这个地址")


def backup(keep_days: int = 30) -> Path:
    backup_dir = DB_PATH.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    target = backup_dir / f"usage-{local_today().strftime('%Y%m%d')}.db"
    with connect() as source, sqlite3.connect(target) as dest:
        source.backup(dest)
    cutoff = time.time() - keep_days * 86400
    for old in backup_dir.glob("usage-*.db"):
        if old.stat().st_mtime < cutoff:
            old.unlink()
    return target


def serve() -> None:
    init_db()
    if not ADMIN_PASSWORD:
        print("警告：没有设置 T3USAGE_ADMIN_PASSWORD，管理后台无法登录", file=sys.stderr)
    httpd = ThreadingHTTPServer((BIND, PORT), Handler)
    httpd.daemon_threads = True
    print(f"t3usage listening on http://{BIND}:{PORT}  db={DB_PATH}", flush=True)
    httpd.serve_forever()


# ---------------------------------------------------------------- 命令行


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="T3 Code 公司版用量统计服务")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="启动 HTTP 服务")
    add = sub.add_parser("add", help="新增一个人并生成激活码")
    add.add_argument("name")
    add.add_argument("--note", default="")
    add.add_argument("--max-devices", type=int, default=3)
    sub.add_parser("list", help="列出所有人和激活码")
    sub.add_parser("backup", help="备份数据库")
    for name in ("disable", "enable"):
        cmd = sub.add_parser(name, help=f"{'停用' if name == 'disable' else '启用'}某人的激活码")
        cmd.add_argument("person_id", type=int)
    args = parser.parse_args(argv)

    if args.cmd == "serve":
        serve()
        return 0
    init_db()
    if args.cmd == "add":
        person = create_person(args.name, args.note, args.max_devices)
        print(f"已创建：{person['name']}（ID {person['id']}）激活码：{person['code']}")
    elif args.cmd == "list":
        for person in list_people()["people"]:
            state = "停用" if person["disabled"] else "正常"
            active = sum(1 for d in person["devices"] if not d["revoked"])
            print(
                f"{person['id']:>3}  {person['name']:<10} {person['code']}  {state}"
                f"  设备 {active}/{person['max_devices']}  {person['note']}"
            )
    elif args.cmd == "backup":
        print(f"已备份到 {backup()}")
    elif args.cmd in ("disable", "enable"):
        set_person_disabled(args.person_id, args.cmd == "disable")
        print("已" + ("停用" if args.cmd == "disable" else "启用"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
