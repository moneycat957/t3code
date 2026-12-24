"""对话接力接口的测试：python3 -m unittest test_relay（需要 cryptography）。"""

import base64
import http.client
import json
import os
import secrets
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
os.environ["T3USAGE_DB"] = str(Path(ROOT.name) / "usage.db")
os.environ["T3USAGE_ADMIN_PASSWORD"] = "test-password"
sys.path.insert(0, str(Path(__file__).resolve().parent))

import t3usage  # noqa: E402

PRIVATE, PUBLIC = t3usage.relay_keygen()
t3usage.RELAY_SIGNING_KEY = PRIVATE
t3usage.RELAY_MIN_FREE_BYTES = 0
b64 = lambda raw: base64.b64encode(raw).decode()  # noqa: E731


class RelayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        t3usage.init_db()
        t3usage.init_db()  # 第二次启动不能因为列已存在而失败
        t3usage.Handler.log_message = lambda *args: None
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), t3usage.Handler)
        cls.server.daemon_threads = True
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.sender = cls.activate("甲")
        cls.receiver = cls.activate("乙")
        cls.outsider = cls.activate("丙")
        status, _, headers = cls.request("POST", "/admin/api/login", {"password": "test-password"})
        assert status == 200
        cls.cookie = headers["Set-Cookie"].split(";")[0]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    @classmethod
    def request(cls, method, path, body=None, token=None, cookie=None):
        conn = http.client.HTTPConnection("127.0.0.1", cls.server.server_port, timeout=10)
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if cookie:
            headers["Cookie"] = cookie
        if isinstance(body, dict):
            body, headers["Content-Type"] = json.dumps(body).encode(), "application/json"
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        raw = response.read()
        conn.close()
        is_json = "json" in response.headers["Content-Type"]
        return response.status, json.loads(raw) if is_json else raw, response.headers

    @classmethod
    def activate(cls, name):
        person = t3usage.create_person(name)
        result = t3usage.activate({"code": person["code"], "deviceId": f"device-{name}", "deviceName": f"{name}的电脑"})
        with t3usage.connect() as conn:
            row = conn.execute("SELECT id FROM devices WHERE device_uid = ?", (f"device-{name}",)).fetchone()
        return {"token": result["deviceToken"], "id": row["id"]}

    def signed(self, path, token):
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

        nonce = secrets.token_urlsafe(18)
        status, body, _ = self.request("GET", f"{path}?nonce={nonce}", token=token)
        self.assertEqual(status, 200, body)
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(PUBLIC))
        key.verify(base64.b64decode(body["signature"]), body["payload"].encode())
        payload = json.loads(body["payload"])
        self.assertEqual(payload["nonce"], nonce)
        return payload["data"]

    def make_receiver(self):
        status, _, _ = self.request("POST", f"/admin/api/devices/{self.receiver['id']}/relay-on", {}, cookie=self.cookie)
        self.assertEqual(status, 200)
        key = b64(b"k" * 32)
        status, body, _ = self.request("POST", "/api/v1/relay/key", {"publicKey": key}, token=self.receiver["token"])
        self.assertEqual(status, 200, body)
        return key

    def create(self, chunks, **extra):
        package_id = secrets.token_hex(16)
        body = {
            "id": package_id,
            "sealedHeader": b64(b"header"),
            "keys": [{"deviceId": self.receiver["id"], "wrappedKey": b64(b"wrapped")}],
            "sizeBytes": sum(map(len, chunks)),
            "chunkCount": len(chunks),
            **extra,
        }
        status, result, _ = self.request("POST", "/api/v1/relay/packages", body, token=self.sender["token"])
        return package_id, status, result

    def test_flow(self):
        self.assertEqual(self.signed("/api/v1/relay/receivers", self.sender["token"])["receivers"], [])
        status, _, _ = self.request("POST", "/api/v1/relay/key", {"publicKey": b64(b"x" * 32)}, token=self.outsider["token"])
        self.assertEqual(status, 403)
        key = self.make_receiver()
        # 已经登记过的公钥不能被换掉
        status, body, _ = self.request("POST", "/api/v1/relay/key", {"publicKey": b64(b"z" * 32)}, token=self.receiver["token"])
        self.assertEqual((status, body["error"]), (409, "key_mismatch"))
        receivers = self.signed("/api/v1/relay/receivers", self.sender["token"])["receivers"]
        self.assertEqual([(r["name"], r["publicKey"]) for r in receivers], [("乙", key)])

        chunks = [secrets.token_bytes(4 * 1024 * 1024 + 28), b"tail"]
        package_id, status, result = self.create(chunks)
        self.assertEqual(status, 200, result)
        base = f"/api/v1/relay/packages/{package_id}"
        # 别人不能往里写；没传完不能标为完成，也不会出现在收件箱
        self.assertEqual(self.request("POST", f"{base}/chunks/0", chunks[0], token=self.outsider["token"])[0], 404)
        self.assertEqual(self.request("POST", f"{base}/chunks/0", chunks[0], token=self.sender["token"])[0], 200)
        self.assertEqual(self.request("POST", f"{base}/complete", {}, token=self.sender["token"])[0], 409)
        self.assertEqual(self.signed("/api/v1/relay/inbox", self.receiver["token"])["packages"], [])
        self.assertEqual(self.request("POST", f"{base}/chunks/2", b"x", token=self.sender["token"])[0], 400)
        self.assertEqual(self.request("POST", f"{base}/chunks/1", b"too long", token=self.sender["token"])[0], 413)
        self.assertEqual(self.request("POST", f"{base}/chunks/1", chunks[1], token=self.sender["token"])[0], 200)
        self.assertEqual(self.request("POST", f"{base}/complete", {}, token=self.sender["token"])[0], 200)
        # 完成后发送人不能再改
        self.assertEqual(self.request("POST", f"{base}/chunks/1", chunks[1], token=self.sender["token"])[0], 404)

        inbox = self.signed("/api/v1/relay/inbox", self.receiver["token"])["packages"]
        self.assertEqual([(p["id"], p["sender"], p["wrappedKey"]) for p in inbox], [(package_id, "甲", b64(b"wrapped"))])
        self.assertEqual(self.signed("/api/v1/relay/me", self.receiver["token"])["waiting"], 1)
        # 只有写明的接收人能下载
        for other in (self.sender, self.outsider):
            self.assertEqual(self.signed("/api/v1/relay/inbox", other["token"])["packages"], [])
            self.assertEqual(self.request("GET", f"{base}/chunks/0", token=other["token"])[0], 404)
            self.assertEqual(self.request("POST", f"{base}/delete", {}, token=other["token"])[0], 404)
        self.assertEqual(self.request("GET", f"{base}/chunks/0")[0], 401)
        got = [self.request("GET", f"{base}/chunks/{i}", token=self.receiver["token"])[1] for i in range(2)]
        self.assertEqual(got, chunks)
        self.assertEqual(self.request("POST", f"{base}/restored", {}, token=self.receiver["token"])[0], 200)
        self.assertEqual(self.signed("/api/v1/relay/me", self.receiver["token"])["waiting"], 0)

        listing = self.request("GET", "/admin/api/relay", cookie=self.cookie)[1]
        self.assertEqual([p["id"] for p in listing["packages"]], [package_id])
        self.assertEqual(self.request("GET", "/admin/api/relay")[0], 401)
        self.assertEqual(self.request("POST", f"{base}/delete", {}, token=self.receiver["token"])[0], 200)
        self.assertFalse((t3usage.RELAY_DIR / package_id).exists())

        # 过期的包连同文件一起删掉
        package_id, status, _ = self.create([b"abc"])
        with t3usage.connect() as conn:
            conn.execute("UPDATE relay_packages SET expires_at = ? WHERE id = ?", (int(time.time()) - 1, package_id))
        orphan = t3usage.RELAY_DIR / ("0" * 32)
        orphan.mkdir()
        t3usage.relay_cleanup()
        self.assertFalse((t3usage.RELAY_DIR / package_id).exists())
        self.assertFalse(orphan.exists())
        self.assertEqual(t3usage.relay_admin_list()["packages"], [])

        # 空间上限和取消上传
        t3usage.RELAY_TOTAL_BYTES = 5
        self.assertEqual(self.create([b"123456"])[1], 507)
        t3usage.RELAY_TOTAL_BYTES = 10**9
        package_id, _, _ = self.create([b"123"])
        self.assertEqual(self.request("POST", f"/api/v1/relay/packages/{package_id}/abort", {}, token=self.sender["token"])[0], 200)

        # 取消接收后不再是接收人，重新打开可以登记新公钥
        self.request("POST", f"/admin/api/devices/{self.receiver['id']}/relay-off", {}, cookie=self.cookie)
        self.assertEqual(self.signed("/api/v1/relay/receivers", self.sender["token"])["receivers"], [])
        self.assertEqual(self.create([b"123"])[1], 409)

    def test_small_blocks(self):
        """0.1.1701 起的小块：分块数、重复完成、后台看到的进度。"""
        self.make_receiver()
        token = self.sender["token"]
        package, status, result = self.create([b"x" * 10] * 440)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.create([b"x"], chunkCount=t3usage.RELAY_MAX_CHUNKS + 1)[1], 400)
        base = f"/api/v1/relay/packages/{package}"
        for index in range(0, 440, 2):
            self.assertEqual(self.request("POST", f"{base}/chunks/{index}", b"x" * 10, token=token)[0], 200)

        def listed():
            rows = self.request("GET", "/admin/api/relay", cookie=self.cookie)[1]["packages"]
            return next(row for row in rows if row["id"] == package)

        self.assertEqual(listed()["received_bytes"], 2200)
        self.assertEqual(self.request("POST", f"{base}/complete", {}, token=token)[0], 409)
        for index in range(1, 440, 2):
            self.request("POST", f"{base}/chunks/{index}", b"x" * 10, token=token)
        self.assertEqual(self.request("POST", f"{base}/complete", {}, token=token)[0], 200)
        self.assertEqual(self.request("POST", f"{base}/complete", {}, token=token)[0], 200)
        self.assertEqual(self.request("POST", f"{base}/complete", {}, token=self.outsider["token"])[0], 404)
        self.assertEqual(listed()["received_bytes"], 4400)

    def test_signing_key_missing(self):
        t3usage.RELAY_SIGNING_KEY = ""
        try:
            status, body, _ = self.request("GET", f"/api/v1/relay/me?nonce={'n' * 20}", token=self.sender["token"])
            self.assertEqual((status, body["error"]), (503, "relay_off"))
            self.assertEqual(self.request("GET", "/api/v1/status", token=self.sender["token"])[0], 200)
        finally:
            t3usage.RELAY_SIGNING_KEY = PRIVATE


if __name__ == "__main__":
    unittest.main()
