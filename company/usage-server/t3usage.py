#!/usr/bin/env python3
"""T3 Code 公司版用量统计服务。

只用 Python 标准库。客户端用激活码换设备令牌，之后按天上报 token 用量；
管理后台在 /admin/，用 T3USAGE_ADMIN_PASSWORD 登录。

对话接力：同事把对话加密后分块传上来，只有后台里标为「接收接力」的设备能取走并解开；
服务器只保管密文，30 天后自动删除。这部分需要 cryptography 库和 T3USAGE_RELAY_SIGNING_KEY。

命令行：
  python3 t3usage.py serve
  python3 t3usage.py add 张三 [--note 运营部] [--max-devices 3]
  python3 t3usage.py list
  python3 t3usage.py disable <人员ID> | enable <人员ID>
  python3 t3usage.py backup            # 备份数据库到 data/backups，保留 30 天
  python3 t3usage.py relay-keygen      # 生成接力签名密钥（私钥放 .env，公钥写进客户端）
"""

from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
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

# 对话接力：密文存放目录、签名私钥（base64 的 32 字节 Ed25519 种子）和各项上限
RELAY_DIR = Path(os.environ.get("T3USAGE_RELAY_DIR", str(DB_PATH.parent / "relay")))
RELAY_SIGNING_KEY = os.environ.get("T3USAGE_RELAY_SIGNING_KEY", "")
RELAY_KEEP_DAYS = 30
RELAY_MAX_PACKAGE_BYTES = 110 * 1024 * 1024
RELAY_MAX_CHUNK_BYTES = 4 * 1024 * 1024 + 64
RELAY_MAX_CHUNKS = 512  # 0.1.1701 起每块 64–256 KB，之前每块 4 MB
RELAY_MAX_HEADER_CHARS = 200_000
RELAY_TOTAL_BYTES = int(os.environ.get("T3USAGE_RELAY_TOTAL_BYTES", str(3 * 1024**3)))
RELAY_MIN_FREE_BYTES = int(os.environ.get("T3USAGE_RELAY_MIN_FREE_BYTES", str(2 * 1024**3)))
RELAY_UPLOAD_TTL_SECONDS = 24 * 3600
RELAY_ID_RE = re.compile(r"^[0-9a-f]{32}$")
RELAY_NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")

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
CREATE TABLE IF NOT EXISTS relay_packages (
  id TEXT PRIMARY KEY,
  sender_device_id INTEGER NOT NULL REFERENCES devices(id),
  sealed_header TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS relay_package_keys (
  package_id TEXT NOT NULL REFERENCES relay_packages(id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL REFERENCES devices(id),
  wrapped_key TEXT NOT NULL,
  restored_at TEXT,
  PRIMARY KEY (package_id, device_id)
);
"""

# 老数据库的 devices 表没有这几列
DEVICE_RELAY_COLUMNS = {
    "relay_receiver": "INTEGER NOT NULL DEFAULT 0",
    "relay_public_key": "TEXT",
}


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
        existing = {row["name"] for row in conn.execute("PRAGMA table_info(devices)")}
        for name, definition in DEVICE_RELAY_COLUMNS.items():
            if name not in existing:
                conn.execute(f"ALTER TABLE devices ADD COLUMN {name} {definition}")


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


# ---------------------------------------------------------------- 对话接力


def b64decode(value: object, limit: int) -> bytes:
    if not isinstance(value, str) or not value or len(value) > limit:
        raise ApiError(400, "bad_request", "数据格式不对")
    try:
        return base64.b64decode(value, validate=True)
    except ValueError:
        raise ApiError(400, "bad_request", "数据格式不对")


def relay_signer():
    """签名用的私钥；没配置或缺库时整个接力功能停用，不影响用量统计。"""
    if not RELAY_SIGNING_KEY:
        raise ApiError(503, "relay_off", "服务器还没有开启对话接力")
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    except ImportError:
        raise ApiError(503, "relay_off", "服务器缺少 cryptography 库，不能用对话接力")
    return Ed25519PrivateKey.from_private_bytes(base64.b64decode(RELAY_SIGNING_KEY))


def relay_keygen() -> tuple[str, str]:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    key = Ed25519PrivateKey.generate()
    private = key.private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return base64.b64encode(private).decode(), base64.b64encode(public).decode()


def relay_signed(kind: str, query: dict[str, list[str]], data: dict) -> dict:
    """带签名的回答。传输是明文 HTTP，客户端用内置公钥核对，防止有人中途换掉接收人的公钥。"""
    nonce = (query.get("nonce") or [""])[0]
    if not RELAY_NONCE_RE.match(nonce):
        raise ApiError(400, "bad_request", "缺少 nonce")
    payload = json.dumps(
        {"kind": kind, "nonce": nonce, "issuedAt": int(time.time()), "data": data}, ensure_ascii=False
    )
    signature = relay_signer().sign(payload.encode("utf-8"))
    return {"ok": True, "payload": payload, "signature": base64.b64encode(signature).decode()}


def relay_fingerprint(public_key: str | None) -> str | None:
    if not public_key:
        return None
    digest = hashlib.sha256(base64.b64decode(public_key)).hexdigest()[:16].upper()
    return "-".join(digest[i : i + 4] for i in range(0, 16, 4))


def relay_me(auth_header: str | None, query: dict[str, list[str]]) -> dict:
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        waiting = conn.execute(
            "SELECT COUNT(*) FROM relay_packages p JOIN relay_package_keys k ON k.package_id = p.id"
            " WHERE k.device_id = ? AND p.ready = 1 AND p.expires_at > ? AND k.restored_at IS NULL",
            (device["id"], int(time.time())),
        ).fetchone()[0]
        receiver = bool(device["relay_receiver"])
        return relay_signed(
            "me",
            query,
            {
                "receiver": receiver,
                "publicKey": device["relay_public_key"] if receiver else None,
                "waiting": waiting if receiver else 0,
                "maxPackageBytes": RELAY_MAX_PACKAGE_BYTES,
                "keepDays": RELAY_KEEP_DAYS,
            },
        )


def relay_register_key(auth_header: str | None, body: dict) -> dict:
    public_key = clean_text(body.get("publicKey"), 64)
    if len(b64decode(public_key, 64)) != 32:
        raise ApiError(400, "bad_request", "公钥格式不对")
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        if not device["relay_receiver"]:
            raise ApiError(403, "not_receiver", "这台电脑没有开启「接收接力」")
        # 只认第一次登记的公钥；要换，得在后台把「接收接力」关掉再打开
        conn.execute(
            "UPDATE devices SET relay_public_key = ? WHERE id = ? AND relay_public_key IS NULL",
            (public_key, device["id"]),
        )
        stored = conn.execute("SELECT relay_public_key FROM devices WHERE id = ?", (device["id"],)).fetchone()[0]
    if stored != public_key:
        raise ApiError(409, "key_mismatch", "这台电脑的接力密钥变了，请在后台把它的「接收接力」关掉再打开")
    return {"ok": True}


RELAY_RECEIVERS_SQL = (
    "SELECT d.id, d.device_name, d.relay_public_key, p.name AS person_name"
    " FROM devices d JOIN people p ON p.id = d.person_id"
    " WHERE d.relay_receiver = 1 AND d.relay_public_key IS NOT NULL AND d.revoked = 0 AND p.disabled = 0"
)


def relay_receivers(auth_header: str | None, query: dict[str, list[str]]) -> dict:
    with connect() as conn:
        authenticate_device(conn, auth_header)
        rows = conn.execute(RELAY_RECEIVERS_SQL + " ORDER BY d.id").fetchall()
    return relay_signed(
        "receivers",
        query,
        {
            "receivers": [
                {
                    "deviceId": row["id"],
                    "name": row["person_name"],
                    "deviceName": row["device_name"],
                    "publicKey": row["relay_public_key"],
                }
                for row in rows
            ]
        },
    )


def relay_package_dir(package_id: str) -> Path:
    if not RELAY_ID_RE.match(package_id):
        raise ApiError(404, "not_found", "没有这个接力包")
    return RELAY_DIR / package_id


def relay_remove(conn: sqlite3.Connection, package_id: str) -> None:
    conn.execute("DELETE FROM relay_packages WHERE id = ?", (package_id,))
    shutil.rmtree(relay_package_dir(package_id), ignore_errors=True)


def relay_cleanup() -> None:
    """删掉过期的包、一天内没传完的包，以及数据库里已经没有的目录。"""
    now = int(time.time())
    with connect() as conn:
        for row in conn.execute("SELECT id FROM relay_packages WHERE expires_at <= ?", (now,)).fetchall():
            relay_remove(conn, row["id"])
        known = {row["id"] for row in conn.execute("SELECT id FROM relay_packages")}
    if RELAY_DIR.is_dir():
        for entry in RELAY_DIR.iterdir():
            if RELAY_ID_RE.match(entry.name) and entry.name not in known:
                shutil.rmtree(entry, ignore_errors=True)


def relay_create(auth_header: str | None, body: dict) -> dict:
    package_id = clean_text(body.get("id"), 64)
    sealed_header = body.get("sealedHeader")
    keys = body.get("keys")
    size = clean_int(body.get("sizeBytes"))
    chunks = clean_int(body.get("chunkCount"))
    if not RELAY_ID_RE.match(package_id) or not isinstance(keys, list) or not keys or len(keys) > 20:
        raise ApiError(400, "bad_request", "数据格式不对")
    b64decode(sealed_header, RELAY_MAX_HEADER_CHARS)
    if size <= 0 or not 1 <= chunks <= RELAY_MAX_CHUNKS:
        raise ApiError(400, "bad_request", "数据格式不对")
    if size > RELAY_MAX_PACKAGE_BYTES:
        raise ApiError(413, "too_large", f"接力包超过 {RELAY_MAX_PACKAGE_BYTES // 1024 // 1024} MB")
    relay_signer()
    relay_cleanup()
    RELAY_DIR.mkdir(parents=True, exist_ok=True)
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        allowed = {row["id"] for row in conn.execute(RELAY_RECEIVERS_SQL)}
        wrapped = []
        for entry in keys:
            if not isinstance(entry, dict) or entry.get("deviceId") not in allowed:
                raise ApiError(409, "receivers_changed", "接收人变了，请重新发送")
            wrapped_key = clean_text(entry.get("wrappedKey"), 1000)
            b64decode(wrapped_key, 1000)
            wrapped.append((package_id, entry["deviceId"], wrapped_key))
        # 占名额和写入放在同一个写事务里，两个人同时发也不会一起越过总量
        conn.execute("BEGIN IMMEDIATE")
        used = conn.execute("SELECT COALESCE(SUM(size_bytes), 0) FROM relay_packages").fetchone()[0]
        if used + size > RELAY_TOTAL_BYTES or shutil.disk_usage(RELAY_DIR).free - size < RELAY_MIN_FREE_BYTES:
            raise ApiError(507, "storage_full", "服务器的接力空间满了，请联系管理员清理")
        try:
            conn.execute(
                "INSERT INTO relay_packages (id, sender_device_id, sealed_header, size_bytes, chunk_count,"
                " created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    package_id,
                    device["id"],
                    sealed_header,
                    size,
                    chunks,
                    now_iso(),
                    int(time.time()) + RELAY_UPLOAD_TTL_SECONDS,
                ),
            )
            conn.executemany(
                "INSERT INTO relay_package_keys (package_id, device_id, wrapped_key) VALUES (?, ?, ?)", wrapped
            )
        except sqlite3.IntegrityError:
            raise ApiError(409, "exists", "这个接力包已经存在")
        relay_package_dir(package_id).mkdir(parents=True, exist_ok=True)
    return {"ok": True}


def relay_own_upload(conn: sqlite3.Connection, auth_header: str | None, package_id: str) -> sqlite3.Row:
    device = authenticate_device(conn, auth_header)
    row = conn.execute(
        "SELECT * FROM relay_packages WHERE id = ? AND sender_device_id = ? AND ready = 0",
        (package_id, device["id"]),
    ).fetchone()
    if row is None:
        raise ApiError(404, "not_found", "没有这个接力包")
    return row


def relay_put_chunk(auth_header: str | None, package_id: str, index: int, data: bytes) -> dict:
    with connect() as conn:
        package = relay_own_upload(conn, auth_header, package_id)
    if index >= package["chunk_count"]:
        raise ApiError(400, "bad_request", "分块序号不对")
    folder = relay_package_dir(package_id)
    others = sum(f.stat().st_size for f in folder.glob("*.bin") if f.name != f"{index}.bin")
    if others + len(data) > package["size_bytes"]:
        raise ApiError(413, "too_large", "内容超过登记的大小")
    temp = folder / f"{index}.{secrets.token_hex(4)}.part"
    try:
        temp.write_bytes(data)
        os.replace(temp, folder / f"{index}.bin")
    finally:
        temp.unlink(missing_ok=True)
    return {"ok": True}


def relay_complete(auth_header: str | None, package_id: str) -> dict:
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        # 网络差时客户端可能没收到上一次的答复，会再问一次
        done = conn.execute(
            "SELECT expires_at FROM relay_packages WHERE id = ? AND sender_device_id = ? AND ready = 1",
            (package_id, device["id"]),
        ).fetchone()
        if done is not None:
            return {"ok": True, "expiresAt": done["expires_at"]}
        package = relay_own_upload(conn, auth_header, package_id)
        folder = relay_package_dir(package_id)
        sizes = [
            (folder / f"{i}.bin").stat().st_size if (folder / f"{i}.bin").is_file() else 0
            for i in range(package["chunk_count"])
        ]
        if 0 in sizes or sum(sizes) != package["size_bytes"]:
            raise ApiError(409, "incomplete", "接力包没有传完整")
        expires_at = int(time.time()) + RELAY_KEEP_DAYS * 86400
        conn.execute("UPDATE relay_packages SET ready = 1, expires_at = ? WHERE id = ?", (expires_at, package_id))
    return {"ok": True, "expiresAt": expires_at}


def relay_abort(auth_header: str | None, package_id: str) -> dict:
    with connect() as conn:
        relay_own_upload(conn, auth_header, package_id)
        relay_remove(conn, package_id)
    return {"ok": True}


def relay_inbox(auth_header: str | None, query: dict[str, list[str]]) -> dict:
    with connect() as conn:
        device = authenticate_device(conn, auth_header)
        rows = conn.execute(
            "SELECT p.*, k.wrapped_key, k.restored_at, d.device_name, s.name AS person_name"
            " FROM relay_packages p JOIN relay_package_keys k ON k.package_id = p.id"
            " JOIN devices d ON d.id = p.sender_device_id JOIN people s ON s.id = d.person_id"
            " WHERE k.device_id = ? AND p.ready = 1 AND p.expires_at > ? ORDER BY p.created_at DESC, p.id",
            (device["id"], int(time.time())),
        ).fetchall()
    return relay_signed(
        "inbox",
        query,
        {
            "packages": [
                {
                    "id": row["id"],
                    "sender": row["person_name"],
                    "senderDevice": row["device_name"],
                    "createdAt": row["created_at"],
                    "expiresAt": row["expires_at"],
                    "sizeBytes": row["size_bytes"],
                    "chunkCount": row["chunk_count"],
                    "sealedHeader": row["sealed_header"],
                    "wrappedKey": row["wrapped_key"],
                    "restoredAt": row["restored_at"],
                }
                for row in rows
            ]
        },
    )


def relay_received(conn: sqlite3.Connection, auth_header: str | None, package_id: str) -> sqlite3.Row:
    """只有这个包写明的接收设备能取。"""
    device = authenticate_device(conn, auth_header)
    row = conn.execute(
        "SELECT p.*, k.device_id FROM relay_packages p JOIN relay_package_keys k ON k.package_id = p.id"
        " WHERE p.id = ? AND k.device_id = ? AND p.ready = 1 AND p.expires_at > ?",
        (package_id, device["id"], int(time.time())),
    ).fetchone()
    if row is None:
        raise ApiError(404, "not_found", "没有这个接力包，可能已过期或被删除")
    return row


def relay_get_chunk(auth_header: str | None, package_id: str, index: int) -> bytes:
    with connect() as conn:
        relay_received(conn, auth_header, package_id)
    path = relay_package_dir(package_id) / f"{index}.bin"
    if not path.is_file():
        raise ApiError(404, "not_found", "接力包缺少一块内容")
    return path.read_bytes()


def relay_mark_restored(auth_header: str | None, package_id: str) -> dict:
    with connect() as conn:
        row = relay_received(conn, auth_header, package_id)
        conn.execute(
            "UPDATE relay_package_keys SET restored_at = ? WHERE package_id = ? AND device_id = ?",
            (now_iso(), package_id, row["device_id"]),
        )
    return {"ok": True}


def relay_delete(auth_header: str | None, package_id: str) -> dict:
    with connect() as conn:
        relay_received(conn, auth_header, package_id)
        relay_remove(conn, package_id)
    return {"ok": True}


def relay_received_bytes(package_id: str) -> int:
    total = 0
    for file in relay_package_dir(package_id).glob("*.bin"):
        try:
            total += file.stat().st_size
        except FileNotFoundError:
            pass
    return total


def relay_admin_list() -> dict:
    with connect() as conn:
        rows = conn.execute(
            "SELECT p.id, p.size_bytes, p.ready, p.created_at, p.expires_at, s.name AS person_name, d.device_name,"
            " (SELECT MAX(k.restored_at) FROM relay_package_keys k WHERE k.package_id = p.id) AS restored_at"
            " FROM relay_packages p JOIN devices d ON d.id = p.sender_device_id JOIN people s ON s.id = d.person_id"
            " ORDER BY p.created_at DESC"
        ).fetchall()
    return {
        "enabled": bool(RELAY_SIGNING_KEY),
        "usedBytes": sum(row["size_bytes"] for row in rows),
        "totalBytes": RELAY_TOTAL_BYTES,
        "packages": [
            {**dict(row), "received_bytes": row["size_bytes"] if row["ready"] else relay_received_bytes(row["id"])}
            for row in rows
        ],
    }


def relay_admin_delete(package_id: str) -> dict:
    with connect() as conn:
        if conn.execute("SELECT 1 FROM relay_packages WHERE id = ?", (package_id,)).fetchone() is None:
            raise ApiError(404, "not_found", "没有这个接力包")
        relay_remove(conn, package_id)
    return {"ok": True}


def set_relay_receiver(device_id: int, receiver: bool) -> dict:
    # 关掉时清掉公钥，再打开就能重新登记
    with connect() as conn:
        cur = conn.execute(
            "UPDATE devices SET relay_receiver = ?, relay_public_key = CASE WHEN ? = 1 THEN relay_public_key END"
            " WHERE id = ?",
            (1 if receiver else 0, 1 if receiver else 0, device_id),
        )
        if cur.rowcount == 0:
            raise ApiError(404, "not_found", "找不到这台设备")
    return {"ok": True}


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
                "SELECT id, person_id, device_uid, device_name, os, app_version, revoked, activated_at, last_seen_at,"
                " relay_receiver, relay_public_key FROM devices ORDER BY id"
            )
        ]
    for device in devices:
        device["relay_fingerprint"] = relay_fingerprint(device.pop("relay_public_key"))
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

RELAY_CHUNK_RE = re.compile(r"^/api/v1/relay/packages/([0-9a-f]{32})/chunks/(\d{1,3})$")
RELAY_ACTION_RE = re.compile(r"^/api/v1/relay/packages/([0-9a-f]{32})/(complete|abort|restored|delete)$")
RELAY_ACTIONS = {
    "complete": relay_complete,
    "abort": relay_abort,
    "restored": relay_mark_restored,
    "delete": relay_delete,
}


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

    def read_chunk(self) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= RELAY_MAX_CHUNK_BYTES:
            # 没读的正文不能留给同一连接上的下一个请求
            self.close_connection = True
            raise ApiError(413, "too_large", "分块大小不对")
        data = self.rfile.read(length)
        if len(data) != length:
            raise ApiError(400, "bad_request", "分块没有传完")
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
            elif url.path == "/api/v1/relay/me":
                self.send_json(200, relay_me(self.headers.get("Authorization"), query))
            elif url.path == "/api/v1/relay/receivers":
                self.send_json(200, relay_receivers(self.headers.get("Authorization"), query))
            elif url.path == "/api/v1/relay/inbox":
                self.send_json(200, relay_inbox(self.headers.get("Authorization"), query))
            elif chunk := RELAY_CHUNK_RE.match(url.path):
                body = relay_get_chunk(self.headers.get("Authorization"), chunk.group(1), int(chunk.group(2)))
                self.send_body(200, body, "application/octet-stream")
            elif url.path == "/admin/api/me":
                self.send_json(200, {"ok": True, "loggedIn": session_valid(self.session_cookie())})
            elif url.path == "/admin/api/summary":
                self.require_admin()
                self.send_json(200, summary(query))
            elif url.path == "/admin/api/people":
                self.require_admin()
                self.send_json(200, list_people())
            elif url.path == "/admin/api/relay":
                self.require_admin()
                self.send_json(200, relay_admin_list())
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
            if chunk := RELAY_CHUNK_RE.match(url.path):
                auth = self.headers.get("Authorization")
                self.send_json(200, relay_put_chunk(auth, chunk.group(1), int(chunk.group(2)), self.read_chunk()))
                return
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
            elif url.path == "/api/v1/relay/key":
                self.send_json(200, relay_register_key(self.headers.get("Authorization"), body))
            elif url.path == "/api/v1/relay/packages":
                self.send_json(200, relay_create(self.headers.get("Authorization"), body))
            elif action := RELAY_ACTION_RE.match(url.path):
                handler = RELAY_ACTIONS[action.group(2)]
                self.send_json(200, handler(self.headers.get("Authorization"), action.group(1)))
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
        match = re.fullmatch(r"/admin/api/devices/(\d+)/(relay-on|relay-off)", path)
        if match:
            self.send_json(200, set_relay_receiver(int(match.group(1)), match.group(2) == "relay-on"))
            return
        match = re.fullmatch(r"/admin/api/relay/([0-9a-f]{32})/delete", path)
        if match:
            self.send_json(200, relay_admin_delete(match.group(1)))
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


def relay_cleanup_loop() -> None:
    while True:
        try:
            relay_cleanup()
        except Exception as exc:  # pragma: no cover
            print(f"清理接力包失败：{exc!r}", file=sys.stderr)
        time.sleep(3600)


def serve() -> None:
    init_db()
    threading.Thread(target=relay_cleanup_loop, daemon=True).start()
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
    sub.add_parser("relay-keygen", help="生成接力签名密钥")
    for name in ("disable", "enable"):
        cmd = sub.add_parser(name, help=f"{'停用' if name == 'disable' else '启用'}某人的激活码")
        cmd.add_argument("person_id", type=int)
    args = parser.parse_args(argv)

    if args.cmd == "serve":
        serve()
        return 0
    if args.cmd == "relay-keygen":
        private, public = relay_keygen()
        print(f"私钥（写进 .env）：T3USAGE_RELAY_SIGNING_KEY={private}")
        print(f"公钥（写进客户端 relayCrypto.ts）：{public}")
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
