"""
Zero-dependency local development server for Stepwise.
Mirrors the Cloudflare Worker + D1 multi-user API using Python's built-in
http.server and sqlite3, so you can run and test locally without Node.js.
"""

from __future__ import annotations

import base64
import hmac
import json
import os
import sqlite3
import time
import urllib.parse
import uuid
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

ROOT_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = ROOT_DIR / "public"
MIGRATIONS_DIR = ROOT_DIR / "migrations"
DEFAULT_DB_PATH = ROOT_DIR / ".local" / "dev.db"

VALID_OUTCOMES = {"saved", "active", "offer", "rejected", "ghosted", "withdrawn"}

DEFAULT_STEPS = [
    {"id": "s1", "label": "Applied", "date": "", "note": ""},
    {"id": "s2", "label": "Recruiter Screen", "date": "", "note": ""},
    {"id": "s3", "label": "Tech Screen", "date": "", "note": ""},
    {"id": "s4", "label": "Final Round", "date": "", "note": ""},
    {"id": "s5", "label": "Offer", "date": "", "note": ""},
]


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def make_id(prefix: str = "id") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def clean_str(val: object, max_len: int = 500) -> str:
    if not isinstance(val, str):
        return ""
    return val.strip()[:max_len]


def sanitize_url(val: object) -> str:
    s = clean_str(val, 2000)
    if not s:
        return ""
    parsed = urllib.parse.urlparse(s)
    if parsed.scheme in {"http", "https"} and parsed.netloc:
        return s
    if not parsed.scheme and "." in s and " " not in s:
        return f"https://{s}"
    return ""


def normalize_steps(raw_steps: object) -> list[dict[str, str]]:
    if not isinstance(raw_steps, list) or not raw_steps:
        return [{**s, "id": make_id("step")} for s in DEFAULT_STEPS]

    result: list[dict[str, str]] = []
    for idx, item in enumerate(raw_steps):
        if isinstance(item, str):
            label = clean_str(item, 120)
            if label:
                result.append({"id": make_id(f"s{idx}"), "label": label, "date": "", "note": ""})
        elif isinstance(item, dict):
            label = clean_str(item.get("label"), 120)
            if label:
                result.append(
                    {
                        "id": clean_str(item.get("id"), 64) or make_id(f"s{idx}"),
                        "label": label,
                        "date": clean_str(item.get("date"), 40),
                        "note": clean_str(item.get("note"), 2000),
                    }
                )
    if not result:
        return [{**s, "id": make_id("step")} for s in DEFAULT_STEPS]
    return result


def clamp_step_index(index: object, length: int) -> int:
    try:
        num = int(index)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        num = 0
    return max(0, min(num, max(0, length - 1)))


def serialize_app(row: sqlite3.Row) -> dict:
    try:
        steps = normalize_steps(json.loads(row["steps_json"]))
    except (json.JSONDecodeError, TypeError):
        steps = [{**s} for s in DEFAULT_STEPS]
    outcome = row["outcome"] if row["outcome"] in VALID_OUTCOMES else "active"
    return {
        "id": row["id"],
        "company_name": row["company_name"],
        "job_title": row["job_title"],
        "salary": row["salary"] or "",
        "job_url": row["job_url"] or "",
        "job_source": row["job_source"] or "",
        "location": row["location"] or "",
        "work_mode": row["work_mode"] or "",
        "outcome": outcome,
        "current_step_index": clamp_step_index(row["current_step_index"], len(steps)),
        "steps": steps,
        "notes": row["notes"] or "",
        "starred": bool(row["starred"]),
        "applied_at": row["applied_at"],
        "next_interview_at": row["next_interview_at"] or "",
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def serialize_template(row: sqlite3.Row) -> dict:
    try:
        raw = json.loads(row["steps_json"])
        steps = [clean_str(str(s), 120) for s in raw if clean_str(str(s), 120)] if isinstance(raw, list) else []
    except (json.JSONDecodeError, TypeError):
        steps = []
    return {
        "id": row["id"],
        "name": row["name"],
        "steps": steps,
        "is_default": bool(row["is_default"]),
        "created_at": row["created_at"],
    }


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def validate_jwt_claims(
    token: str,
    team_domain: str,
    policy_aud: str,
    sig_verifier: Callable[[str, str, dict], bool] | None = None,
) -> dict[str, str]:
    parts = token.split(".")
    if len(parts) != 3:
        raise ValueError("Malformed JWT")
    header_b64, payload_b64, sig_b64 = parts
    header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
    payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))

    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise ValueError("Invalid JWT JSON")

    if sig_verifier is not None:
        if not sig_verifier(f"{header_b64}.{payload_b64}", sig_b64, header):
            raise ValueError("Invalid JWT signature")

    now_sec = int(time.time())
    exp = payload.get("exp")
    if not isinstance(exp, (int, float)) or now_sec >= exp:
        raise ValueError("JWT expired")
    nbf = payload.get("nbf")
    if isinstance(nbf, (int, float)) and now_sec < nbf - 30:
        raise ValueError("JWT not yet valid")

    norm_domain = team_domain.rstrip("/")
    if not norm_domain.startswith(("https://", "http://")):
        norm_domain = f"https://{norm_domain}"
    if payload.get("iss") != norm_domain:
        raise ValueError("Invalid JWT issuer")

    aud = payload.get("aud")
    aud_list = aud if isinstance(aud, list) else [aud]
    if policy_aud not in aud_list:
        raise ValueError("Invalid JWT audience")

    user_id = clean_str(
        payload.get("sub") or payload.get("email") or payload.get("common_name") or "",
        200,
    )
    if not user_id:
        raise ValueError("JWT missing subject identity")
    email = clean_str(payload.get("email") or payload.get("common_name") or "", 200)
    return {"id": user_id, "email": email}


def init_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), check_same_thread=False)
    conn.row_factory = sqlite3.Row

    conn.execute(
        """CREATE TABLE IF NOT EXISTS schema_migrations (
             filename TEXT PRIMARY KEY,
             applied_at TEXT NOT NULL
           )"""
    )
    conn.commit()

    # Handle pre-existing local dev.db created before schema_migrations existed
    existing_tables = {
        r["name"]
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()
    }
    applied = {
        r["filename"]
        for r in conn.execute("SELECT filename FROM schema_migrations").fetchall()
    }
    if "applications" in existing_tables and "0001_init.sql" not in applied:
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (filename, applied_at) VALUES (?, ?)",
            ("0001_init.sql", utc_now()),
        )
        conn.commit()
        applied.add("0001_init.sql")

    for mig_file in sorted(MIGRATIONS_DIR.glob("*.sql")):
        if mig_file.name in applied:
            continue
        sql = mig_file.read_text(encoding="utf-8")
        conn.executescript(sql)
        conn.execute(
            "INSERT INTO schema_migrations (filename, applied_at) VALUES (?, ?)",
            (mig_file.name, utc_now()),
        )
        conn.commit()

    return conn


def upsert_user(db_conn: sqlite3.Connection, user: dict[str, str]) -> None:
    now = utc_now()
    db_conn.execute(
        """INSERT INTO users (id, email, created_at, last_seen_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             email = CASE WHEN excluded.email != '' THEN excluded.email ELSE users.email END,
             last_seen_at = excluded.last_seen_at""",
        (user["id"], user.get("email", ""), now, now),
    )
    db_conn.commit()


def create_handler(
    db_conn: sqlite3.Connection,
    app_pin: str = "",
    team_domain: str = "",
    policy_aud: str = "",
    jwt_sig_verifier: Callable[[str, str, dict], bool] | None = None,
):
    class StepwiseHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(PUBLIC_DIR), **kwargs)

        def log_message(self, format: str, *args) -> None:
            if os.environ.get("STEPWISE_QUIET") != "1":
                super().log_message(format, *args)

        def _send_json(self, payload: dict, status: int = 200) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict | None:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                return None
            raw = self.rfile.read(length) if length > 0 else b""
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else None
            except (UnicodeDecodeError, json.JSONDecodeError):
                return None

        def _extract_access_token(self) -> str:
            token = clean_str(self.headers.get("cf-access-jwt-assertion", ""), 8192)
            if token:
                return token
            cookie = self.headers.get("Cookie", "")
            for part in cookie.split(";"):
                k, _, v = part.strip().partition("=")
                if k == "CF_Authorization":
                    return clean_str(v, 8192)
            return ""

        def _authenticate(self) -> tuple[bool, int, dict]:
            if (team_domain and not policy_aud) or (policy_aud and not team_domain):
                return False, 500, {
                    "code": "MISCONFIGURED_ACCESS",
                    "error": "Both TEAM_DOMAIN and POLICY_AUD must be configured together",
                }
            if team_domain and policy_aud:
                token = self._extract_access_token()
                if not token:
                    return False, 403, {
                        "code": "CF_ACCESS_REQUIRED",
                        "error": "Missing Cloudflare Access JWT",
                    }
                try:
                    user = validate_jwt_claims(
                        token, team_domain, policy_aud, jwt_sig_verifier
                    )
                    return True, 200, {"mode": "cf-access", "user": user}
                except ValueError as err:
                    return False, 403, {
                        "code": "CF_ACCESS_INVALID",
                        "error": str(err),
                    }

            if app_pin:
                header_pin = clean_str(self.headers.get("X-App-Pin", ""), 128)
                if not header_pin or not hmac.compare_digest(header_pin, app_pin):
                    return False, 401, {
                        "code": "PIN_REQUIRED",
                        "error": "Unauthorized: valid PIN required",
                    }
                return True, 200, {"mode": "pin", "user": {"id": "pin-owner", "email": ""}}

            return True, 200, {"mode": "open", "user": {"id": "local-default", "email": ""}}

        def do_GET(self) -> None:
            path = urllib.parse.urlparse(self.path).path
            if not path.startswith("/api/"):
                super().do_GET()
                return

            if path == "/api/health":
                if app_pin and not (team_domain and policy_aud):
                    self._send_json(
                        {
                            "ok": True,
                            "backend": "local-sqlite",
                            "authMode": "pin",
                            "pinRequired": True,
                            "user": None,
                        }
                    )
                    return
                ok, status, info = self._authenticate()
                if not ok:
                    self._send_json(info, status)
                    return
                if info["mode"] == "cf-access":
                    upsert_user(db_conn, info["user"])
                self._send_json(
                    {
                        "ok": True,
                        "backend": "local-sqlite",
                        "authMode": info["mode"],
                        "pinRequired": False,
                        "user": info["user"],
                    }
                )
                return

            ok, status, info = self._authenticate()
            if not ok:
                self._send_json(info, status)
                return
            user_id = info["user"]["id"]
            if info["mode"] == "cf-access":
                upsert_user(db_conn, info["user"])

            if path == "/api/applications":
                rows = db_conn.execute(
                    """SELECT * FROM applications
                       WHERE user_id = ?
                       ORDER BY starred DESC, updated_at DESC""",
                    (user_id,),
                ).fetchall()
                self._send_json({"applications": [serialize_app(r) for r in rows]})
                return

            if path == "/api/templates":
                rows = db_conn.execute(
                    """SELECT * FROM pipeline_templates
                       WHERE user_id IS NULL OR user_id = ?
                       ORDER BY is_default DESC, created_at ASC""",
                    (user_id,),
                ).fetchall()
                self._send_json({"templates": [serialize_template(r) for r in rows]})
                return

            if path == "/api/export":
                apps = db_conn.execute(
                    "SELECT * FROM applications WHERE user_id = ? ORDER BY updated_at DESC",
                    (user_id,),
                ).fetchall()
                tpls = db_conn.execute(
                    """SELECT * FROM pipeline_templates
                       WHERE user_id IS NULL OR user_id = ?
                       ORDER BY created_at ASC""",
                    (user_id,),
                ).fetchall()
                self._send_json(
                    {
                        "version": 2,
                        "exported_at": utc_now(),
                        "applications": [serialize_app(r) for r in apps],
                        "templates": [serialize_template(r) for r in tpls],
                    }
                )
                return

            self._send_json({"error": "API route not found"}, 404)

        def do_POST(self) -> None:
            path = urllib.parse.urlparse(self.path).path
            ok, status, info = self._authenticate()
            if path == "/api/auth":
                if ok:
                    self._send_json({"ok": True, "user": info["user"]})
                else:
                    self._send_json(info, status)
                return

            if not ok:
                self._send_json(info, status)
                return
            user_id = info["user"]["id"]
            if info["mode"] == "cf-access":
                upsert_user(db_conn, info["user"])

            body = self._read_json()
            if body is None:
                self._send_json({"error": "Invalid JSON body"}, 400)
                return

            if path == "/api/applications":
                company = clean_str(body.get("company_name"), 160)
                title = clean_str(body.get("job_title"), 180)
                if not company or not title:
                    self._send_json({"error": "company_name and job_title are required"}, 400)
                    return

                now = utc_now()
                steps = normalize_steps(body.get("steps"))
                idx = clamp_step_index(body.get("current_step_index", 0), len(steps))
                outcome = body.get("outcome") if body.get("outcome") in VALID_OUTCOMES else "active"
                applied_at = clean_str(body.get("applied_at"), 40) or now[:10]
                record = (
                    make_id("job"),
                    user_id,
                    company,
                    title,
                    clean_str(body.get("salary"), 120),
                    sanitize_url(body.get("job_url")),
                    clean_str(body.get("job_source"), 80),
                    clean_str(body.get("location"), 120),
                    clean_str(body.get("work_mode"), 40),
                    outcome,
                    idx,
                    json.dumps(steps),
                    clean_str(body.get("notes"), 5000),
                    1 if body.get("starred") else 0,
                    applied_at,
                    clean_str(body.get("next_interview_at"), 40),
                    now,
                    now,
                )
                db_conn.execute(
                    """INSERT INTO applications (
                        id, user_id, company_name, job_title, salary, job_url, job_source,
                        location, work_mode, outcome, current_step_index, steps_json,
                        notes, starred, applied_at, next_interview_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    record,
                )
                db_conn.commit()
                row = db_conn.execute(
                    "SELECT * FROM applications WHERE id = ? AND user_id = ?",
                    (record[0], user_id),
                ).fetchone()
                self._send_json({"application": serialize_app(row)}, 201)
                return

            if path == "/api/templates":
                name = clean_str(body.get("name"), 100)
                raw_steps = body.get("steps")
                steps = (
                    [clean_str(str(s), 120) for s in raw_steps if clean_str(str(s), 120)]
                    if isinstance(raw_steps, list)
                    else []
                )
                if not name or not steps:
                    self._send_json({"error": "name and at least one step are required"}, 400)
                    return

                tpl_id = make_id("tpl")
                now = utc_now()
                db_conn.execute(
                    """INSERT INTO pipeline_templates (id, user_id, name, steps_json, is_default, created_at)
                       VALUES (?, ?, ?, ?, ?, ?)""",
                    (tpl_id, user_id, name, json.dumps(steps), 0, now),
                )
                db_conn.commit()
                row = db_conn.execute(
                    "SELECT * FROM pipeline_templates WHERE id = ? AND user_id = ?",
                    (tpl_id, user_id),
                ).fetchone()
                self._send_json({"template": serialize_template(row)}, 201)
                return

            if path == "/api/import":
                apps = body.get("applications")
                if not isinstance(apps, list):
                    self._send_json({"error": "Invalid backup payload"}, 400)
                    return
                now = utc_now()
                count = 0
                for item in apps:
                    if not isinstance(item, dict):
                        continue
                    company = clean_str(item.get("company_name"), 160)
                    title = clean_str(item.get("job_title"), 180)
                    if not company or not title:
                        continue
                    item_id = clean_str(item.get("id"), 64) or make_id("job")
                    owner_row = db_conn.execute(
                        "SELECT user_id FROM applications WHERE id = ?", (item_id,)
                    ).fetchone()
                    if owner_row and owner_row["user_id"] != user_id:
                        item_id = make_id("job")
                    steps = normalize_steps(item.get("steps"))
                    idx = clamp_step_index(item.get("current_step_index", 0), len(steps))
                    outcome = item.get("outcome") if item.get("outcome") in VALID_OUTCOMES else "active"
                    db_conn.execute(
                        """INSERT OR REPLACE INTO applications (
                            id, user_id, company_name, job_title, salary, job_url, job_source,
                            location, work_mode, outcome, current_step_index, steps_json,
                            notes, starred, applied_at, next_interview_at, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (
                            item_id,
                            user_id,
                            company,
                            title,
                            clean_str(item.get("salary"), 120),
                            sanitize_url(item.get("job_url")),
                            clean_str(item.get("job_source"), 80),
                            clean_str(item.get("location"), 120),
                            clean_str(item.get("work_mode"), 40),
                            outcome,
                            idx,
                            json.dumps(steps),
                            clean_str(item.get("notes"), 5000),
                            1 if item.get("starred") else 0,
                            clean_str(item.get("applied_at"), 40) or now[:10],
                            clean_str(item.get("next_interview_at"), 40),
                            clean_str(item.get("created_at"), 40) or now,
                            clean_str(item.get("updated_at"), 40) or now,
                        ),
                    )
                    count += 1
                db_conn.commit()
                self._send_json({"imported": count})
                return

            self._send_json({"error": "API route not found"}, 404)

        def do_PATCH(self) -> None:
            path = urllib.parse.urlparse(self.path).path
            ok, status, info = self._authenticate()
            if not ok:
                self._send_json(info, status)
                return
            user_id = info["user"]["id"]

            prefix = "/api/applications/"
            if not path.startswith(prefix):
                self._send_json({"error": "API route not found"}, 404)
                return
            app_id = urllib.parse.unquote(path[len(prefix) :])
            existing = db_conn.execute(
                "SELECT * FROM applications WHERE id = ? AND user_id = ?",
                (app_id, user_id),
            ).fetchone()
            if not existing:
                self._send_json({"error": "Application not found"}, 404)
                return

            body = self._read_json()
            if body is None:
                self._send_json({"error": "Invalid JSON body"}, 400)
                return

            current = serialize_app(existing)
            next_steps = normalize_steps(body["steps"]) if "steps" in body else current["steps"]
            next_idx = (
                clamp_step_index(body["current_step_index"], len(next_steps))
                if "current_step_index" in body
                else clamp_step_index(current["current_step_index"], len(next_steps))
            )
            company = clean_str(body["company_name"], 160) if "company_name" in body else current["company_name"]
            title = clean_str(body["job_title"], 180) if "job_title" in body else current["job_title"]
            if not company or not title:
                self._send_json({"error": "company_name and job_title cannot be empty"}, 400)
                return

            outcome = (
                body["outcome"]
                if "outcome" in body and body["outcome"] in VALID_OUTCOMES
                else current["outcome"]
            )
            updated_at = utc_now()
            db_conn.execute(
                """UPDATE applications SET
                    company_name = ?, job_title = ?, salary = ?, job_url = ?, job_source = ?,
                    location = ?, work_mode = ?, outcome = ?, current_step_index = ?, steps_json = ?,
                    notes = ?, starred = ?, applied_at = ?, next_interview_at = ?, updated_at = ?
                   WHERE id = ? AND user_id = ?""",
                (
                    company,
                    title,
                    clean_str(body["salary"], 120) if "salary" in body else current["salary"],
                    sanitize_url(body["job_url"]) if "job_url" in body else current["job_url"],
                    clean_str(body["job_source"], 80) if "job_source" in body else current["job_source"],
                    clean_str(body["location"], 120) if "location" in body else current["location"],
                    clean_str(body["work_mode"], 40) if "work_mode" in body else current["work_mode"],
                    outcome,
                    next_idx,
                    json.dumps(next_steps),
                    clean_str(body["notes"], 5000) if "notes" in body else current["notes"],
                    1 if (body["starred"] if "starred" in body else current["starred"]) else 0,
                    (clean_str(body["applied_at"], 40) or current["applied_at"])
                    if "applied_at" in body
                    else current["applied_at"],
                    clean_str(body["next_interview_at"], 40)
                    if "next_interview_at" in body
                    else current["next_interview_at"],
                    updated_at,
                    app_id,
                    user_id,
                ),
            )
            db_conn.commit()
            row = db_conn.execute(
                "SELECT * FROM applications WHERE id = ? AND user_id = ?",
                (app_id, user_id),
            ).fetchone()
            self._send_json({"application": serialize_app(row)})

        def do_DELETE(self) -> None:
            path = urllib.parse.urlparse(self.path).path
            ok, status, info = self._authenticate()
            if not ok:
                self._send_json(info, status)
                return
            user_id = info["user"]["id"]

            if path.startswith("/api/applications/"):
                app_id = urllib.parse.unquote(path[len("/api/applications/") :])
                cur = db_conn.execute(
                    "DELETE FROM applications WHERE id = ? AND user_id = ?",
                    (app_id, user_id),
                )
                db_conn.commit()
                if cur.rowcount == 0:
                    self._send_json({"error": "Application not found"}, 404)
                    return
                self._send_json({"deleted": True, "id": app_id})
                return

            if path.startswith("/api/templates/"):
                tpl_id = urllib.parse.unquote(path[len("/api/templates/") :])
                cur = db_conn.execute(
                    "DELETE FROM pipeline_templates WHERE id = ? AND user_id = ?",
                    (tpl_id, user_id),
                )
                db_conn.commit()
                if cur.rowcount == 0:
                    self._send_json({"error": "Template not found"}, 404)
                    return
                self._send_json({"deleted": True, "id": tpl_id})
                return

            self._send_json({"error": "API route not found"}, 404)

    return StepwiseHandler


def run_server(host: str = "127.0.0.1", port: int = 8787) -> None:
    db_path = Path(os.environ.get("STEPWISE_DB", str(DEFAULT_DB_PATH)))
    app_pin = os.environ.get("APP_PIN", "").strip()
    team_domain = os.environ.get("TEAM_DOMAIN", "").strip()
    policy_aud = os.environ.get("POLICY_AUD", "").strip()
    conn = init_db(db_path)
    handler = create_handler(
        conn, app_pin=app_pin, team_domain=team_domain, policy_aud=policy_aud
    )
    server = ThreadingHTTPServer((host, port), handler)
    print(f"Stepwise dev server running at http://{host}:{port} (DB: {db_path})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        conn.close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8787"))
    run_server(port=port)
