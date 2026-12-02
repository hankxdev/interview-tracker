import base64
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

os.environ["STEPWISE_QUIET"] = "1"

import dev_server  # noqa: E402


def make_test_jwt(payload: dict, kid: str = "test-kid") -> str:
    def b64u(obj: dict) -> str:
        raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

    header = {"alg": "RS256", "kid": kid, "typ": "JWT"}
    return f"{b64u(header)}.{b64u(payload)}.fakesig"


class StepwiseApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "test.db"
        self.conn = dev_server.init_db(self.db_path)
        handler = dev_server.create_handler(self.conn, app_pin="")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.conn.close()
        self.tmpdir.cleanup()

    def request(self, method: str, path: str, body=None, headers=None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req_headers = {"Connection": "close", **(headers or {})}
        if data is not None:
            req_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if path.startswith("/api/") else raw)
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8")
            err.close()
            return err.code, json.loads(raw)

    def test_static_assets_served(self) -> None:
        status, html = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("Stepwise", html)

        status_css, css = self.request("GET", "/styles.css")
        self.assertEqual(status_css, 200)
        self.assertIn("--primary", css)

        status_js, js = self.request("GET", "/app.js")
        self.assertEqual(status_js, 200)
        self.assertIn("openAccessAuthSheet", js)

    def test_seeded_templates_and_custom_template_crud(self) -> None:
        status, data = self.request("GET", "/api/templates")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(data["templates"]), 4)

        status, created = self.request(
            "POST",
            "/api/templates",
            {"name": "AI Lab Loop", "steps": ["Applied", "Research Chat", "Coding", "Paper Talk", "Offer"]},
        )
        self.assertEqual(status, 201)
        tpl_id = created["template"]["id"]
        self.assertEqual(len(created["template"]["steps"]), 5)

        status, deleted = self.request("DELETE", f"/api/templates/{tpl_id}")
        self.assertEqual(status, 200)
        self.assertTrue(deleted["deleted"])

    def test_application_crud_and_infinite_steps(self) -> None:
        status, created = self.request(
            "POST",
            "/api/applications",
            {
                "company_name": "Cloudflare",
                "job_title": "Systems Engineer",
                "salary": "$170k-$200k",
                "job_url": "cloudflare.com/careers",
                "job_source": "Referral",
                "work_mode": "Remote",
                "steps": ["Applied", "Recruiter Screen", "Tech Round 1", "Offer"],
            },
        )
        self.assertEqual(status, 201)
        job = created["application"]
        self.assertEqual(job["job_url"], "https://cloudflare.com/careers")
        self.assertEqual(len(job["steps"]), 4)
        self.assertEqual(job["current_step_index"], 0)

        new_steps = job["steps"] + [
            {"label": "Architecture Deep Dive", "date": "2026-12-10", "note": "With staff eng"},
            {"label": "VP Coffee Chat", "date": "", "note": ""},
        ]
        status, patched = self.request(
            "PATCH",
            f"/api/applications/{job['id']}",
            {"steps": new_steps, "current_step_index": 2, "starred": True},
        )
        self.assertEqual(status, 200)
        updated = patched["application"]
        self.assertEqual(len(updated["steps"]), 6)
        self.assertEqual(updated["current_step_index"], 2)
        self.assertTrue(updated["starred"])
        self.assertEqual(updated["steps"][4]["note"], "With staff eng")

        status, exported = self.request("GET", "/api/export")
        self.assertEqual(status, 200)
        self.assertEqual(len(exported["applications"]), 1)

        status, deleted = self.request("DELETE", f"/api/applications/{job['id']}")
        self.assertEqual(status, 200)

        status, imported = self.request("POST", "/api/import", exported)
        self.assertEqual(status, 200)
        self.assertEqual(imported["imported"], 1)

        status, listed = self.request("GET", "/api/applications")
        self.assertEqual(status, 200)
        self.assertEqual(len(listed["applications"]), 1)


class StepwisePinAuthTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "pin.db"
        self.conn = dev_server.init_db(self.db_path)
        handler = dev_server.create_handler(self.conn, app_pin="secret123")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.conn.close()
        self.tmpdir.cleanup()

    def test_pin_protection(self) -> None:
        url = f"http://127.0.0.1:{self.port}/api/applications"
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(url)
        self.assertEqual(ctx.exception.code, 401)
        ctx.exception.close()

        req = urllib.request.Request(url, headers={"X-App-Pin": "secret123", "Connection": "close"})
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)


class StepwiseCfAccessMultiUserTests(unittest.TestCase):
    TEAM_DOMAIN = "https://myteam.cloudflareaccess.com"
    POLICY_AUD = "aud-tag-123"

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "cf_access.db"
        self.conn = dev_server.init_db(self.db_path)
        handler = dev_server.create_handler(
            self.conn,
            team_domain=self.TEAM_DOMAIN,
            policy_aud=self.POLICY_AUD,
            jwt_sig_verifier=lambda _inp, sig, _hdr: sig == "fakesig",
        )
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.conn.close()
        self.tmpdir.cleanup()

    def req(self, method: str, path: str, body=None, token: str | None = None):
        url = f"http://127.0.0.1:{self.port}{path}"
        headers = {"Connection": "close"}
        if token:
            headers["Cf-Access-Jwt-Assertion"] = token
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        r = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            payload = json.loads(err.read().decode("utf-8"))
            err.close()
            return err.code, payload

    def user_token(self, sub: str, email: str, exp_offset: int = 3600, aud: str | None = None) -> str:
        return make_test_jwt(
            {
                "sub": sub,
                "email": email,
                "iss": self.TEAM_DOMAIN,
                "aud": [aud or self.POLICY_AUD],
                "exp": int(time.time()) + exp_offset,
            }
        )

    def test_rejects_missing_expired_and_wrong_aud_jwt(self) -> None:
        status, body = self.req("GET", "/api/applications")
        self.assertEqual(status, 403)
        self.assertEqual(body["code"], "CF_ACCESS_REQUIRED")

        expired = self.user_token("u1", "alice@example.com", exp_offset=-60)
        status, body = self.req("GET", "/api/applications", token=expired)
        self.assertEqual(status, 403)
        self.assertEqual(body["code"], "CF_ACCESS_INVALID")

        wrong_aud = self.user_token("u1", "alice@example.com", aud="other-aud")
        status, body = self.req("GET", "/api/applications", token=wrong_aud)
        self.assertEqual(status, 403)

    def test_multi_user_isolation(self) -> None:
        alice = self.user_token("sub-alice", "alice@example.com")
        bob = self.user_token("sub-bob", "bob@example.com")

        # Health returns authenticated user identity
        status, health = self.req("GET", "/api/health", token=alice)
        self.assertEqual(status, 200)
        self.assertEqual(health["authMode"], "cf-access")
        self.assertEqual(health["user"]["email"], "alice@example.com")

        # Alice creates a job and a custom template
        status, created_job = self.req(
            "POST",
            "/api/applications",
            {"company_name": "Stripe", "job_title": "Backend Engineer"},
            token=alice,
        )
        self.assertEqual(status, 201)
        alice_job_id = created_job["application"]["id"]

        status, created_tpl = self.req(
            "POST",
            "/api/templates",
            {"name": "Alice Custom", "steps": ["Applied", "Offer"]},
            token=alice,
        )
        self.assertEqual(status, 201)
        alice_tpl_id = created_tpl["template"]["id"]

        # Bob sees 0 applications and cannot see Alice's custom template
        status, bob_apps = self.req("GET", "/api/applications", token=bob)
        self.assertEqual(status, 200)
        self.assertEqual(bob_apps["applications"], [])

        status, bob_tpls = self.req("GET", "/api/templates", token=bob)
        self.assertEqual(status, 200)
        self.assertFalse(any(t["id"] == alice_tpl_id for t in bob_tpls["templates"]))

        # Bob cannot patch or delete Alice's job or template
        status, _ = self.req(
            "PATCH",
            f"/api/applications/{alice_job_id}",
            {"company_name": "Hacked"},
            token=bob,
        )
        self.assertEqual(status, 404)

        status, _ = self.req("DELETE", f"/api/applications/{alice_job_id}", token=bob)
        self.assertEqual(status, 404)

        status, _ = self.req("DELETE", f"/api/templates/{alice_tpl_id}", token=bob)
        self.assertEqual(status, 404)

        # Bob importing a payload with Alice's job ID must not overwrite Alice's record
        status, imp = self.req(
            "POST",
            "/api/import",
            {
                "applications": [
                    {
                        "id": alice_job_id,
                        "company_name": "Bob Corp",
                        "job_title": "Designer",
                    }
                ]
            },
            token=bob,
        )
        self.assertEqual(status, 200)
        self.assertEqual(imp["imported"], 1)

        status, alice_apps = self.req("GET", "/api/applications", token=alice)
        self.assertEqual(len(alice_apps["applications"]), 1)
        self.assertEqual(alice_apps["applications"][0]["company_name"], "Stripe")


if __name__ == "__main__":
    unittest.main()
