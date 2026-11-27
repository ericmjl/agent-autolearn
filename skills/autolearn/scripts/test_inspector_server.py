# /// script
# dependencies = ["pytest", "python-slugify"]
# ///
import http.client
import json
import threading
from http.server import ThreadingHTTPServer

import pytest

import inspector_server as UI
import registry as R
from pathlib import Path


def persona(tmp_path: Path) -> Path:
    p = tmp_path / "default"
    p.mkdir()
    return p


def call(method, path, pdir, body=b"", headers=None):
    return UI.handle_request(method, path, body, pdir, headers=headers)


POST = {"X-CSRF-Token": UI.CSRF_TOKEN}


def decode(resp):
    status, ctype, payload = resp
    return status, json.loads(payload.decode("utf-8")) if ctype.startswith("application/json") else payload.decode("utf-8")


def make_memory(pdir: Path, text: str) -> dict:
    return R.MemoryRegistry(pdir).add(text)


def test_overview(tmp_path):
    p = persona(tmp_path)
    reg = R.MemoryRegistry(p)
    reg.add("a memory")
    status, body = decode(call("GET", "/api/overview", p))
    assert status == 200
    assert body["total"] == 1
    assert "tiers" in body


def test_memories_list_and_detail(tmp_path):
    p = persona(tmp_path)
    rec = make_memory(p, "use uv not pip3")
    status, rows = decode(call("GET", "/api/memories", p))
    assert status == 200 and len(rows) == 1
    status, detail = decode(call("GET", f"/api/memory/{rec['id']}", p))
    assert status == 200 and detail["id"] == rec["id"]
    assert "curve" in detail


def test_index_html_served(tmp_path):
    p = persona(tmp_path)
    status, body = decode(call("GET", "/", p))
    assert status == 200 and "<html" in body.lower()


# --- CSRF / Origin (C9) -----------------------------------------------------

def test_post_without_csrf_rejected_and_no_mutation(tmp_path):
    p = persona(tmp_path)
    rec = make_memory(p, "strengthen me")
    before = len(R.MemoryRegistry(p).get(rec["id"])["reinforcements"])
    status, body = decode(call("POST", f"/api/memory/{rec['id']}/strengthen", p))
    assert status == 403 and body == {"error": "csrf"}
    after = len(R.MemoryRegistry(p).get(rec["id"])["reinforcements"])
    assert after == before


def test_post_with_wrong_csrf_rejected(tmp_path):
    p = persona(tmp_path)
    rec = make_memory(p, "strengthen me")
    status, body = decode(call(
        "POST", f"/api/memory/{rec['id']}/strengthen", p,
        headers={"X-CSRF-Token": "wrong-token"},
    ))
    assert status == 403 and body == {"error": "csrf"}


def test_post_with_evil_origin_rejected(tmp_path):
    p = persona(tmp_path)
    rec = make_memory(p, "strengthen me")
    status, body = decode(call(
        "POST", f"/api/memory/{rec['id']}/strengthen", p,
        headers={"X-CSRF-Token": UI.CSRF_TOKEN, "Origin": "http://evil.example"},
    ))
    assert status == 403 and body == {"error": "origin"}


def test_post_with_loopback_origin_allowed(tmp_path):
    p = persona(tmp_path)
    rec = make_memory(p, "strengthen me")
    status, body = decode(call(
        "POST", f"/api/memory/{rec['id']}/strengthen", p,
        headers={"X-CSRF-Token": UI.CSRF_TOKEN, "Origin": "http://127.0.0.1:4321"},
    ))
    assert status == 200 and body["ok"] is True


def test_index_embeds_csrf_token(tmp_path):
    p = persona(tmp_path)
    status, body = decode(call("GET", "/", p))
    assert status == 200
    assert UI.CSRF_TOKEN in body
    assert "__CSRF_TOKEN__" not in body


def test_security_headers_defined():
    # serve() sends these on every response, including 403/404.
    assert "no-store" in UI.SECURITY_HEADERS["Cache-Control"]
    assert UI.SECURITY_HEADERS["X-Content-Type-Options"] == "nosniff"
    assert UI.SECURITY_HEADERS["Referrer-Policy"] == "no-referrer"
    csp = UI.SECURITY_HEADERS["Content-Security-Policy"]
    assert "default-src 'none'" in csp
    assert "base-uri 'none'" in csp
    assert "form-action 'none'" in csp


def test_route_table_404(tmp_path):
    status, _, _ = UI.handle_request("GET", "/api/nope", b"", tmp_path)
    assert status == 404


# --- Escaping (C9) ----------------------------------------------------------

def test_activity_returns_raw_json_but_template_escapes(tmp_path):
    p = persona(tmp_path)
    payload = "<img src=x onerror=alert(1)>"
    (p / "observations.jsonl").write_text(
        json.dumps({"type": payload, "timestamp": payload}) + "\n",
        encoding="utf-8",
    )
    status, body = decode(call("GET", "/api/activity", p))
    # The API is data, not HTML: it returns the raw value for the JS layer.
    assert status == 200 and body[0]["type"] == payload

    page = UI.INDEX_HTML.replace("__CSRF_TOKEN__", UI.CSRF_TOKEN)
    # Template-level regression guard: every store-derived field is escaped.
    assert "esc(e.type" in page
    assert "esc(e.timestamp" in page
    assert "esc(k)" in page
    assert "esc(v.state" in page
    assert "esc(r.type" in page
    assert "esc(r.last_reinforced" in page
    assert "esc(r.created_at" in page
    assert "esc(String(n))" in page
    assert '<img src=x' not in page


def test_skill_key_escaped_in_template():
    page = UI.INDEX_HTML.replace("__CSRF_TOKEN__", UI.CSRF_TOKEN)
    # The skills table renders Object.entries keys through esc(k).
    assert "${esc(k)}" in page
    assert "${k}" not in page


# --- Existing POST routes (now with the CSRF header) -----------------------

def test_strengthen_post(tmp_path):
    p = persona(tmp_path)
    rec = make_memory(p, "strengthen me")
    before = len(R.MemoryRegistry(p).get(rec["id"])["reinforcements"])
    status, body = decode(call("POST", f"/api/memory/{rec['id']}/strengthen", p, headers=POST))
    assert status == 200 and body["ok"] is True
    after = len(R.MemoryRegistry(p).get(rec["id"])["reinforcements"])
    assert after >= before


def test_candidate_dismiss(tmp_path):
    p = persona(tmp_path)
    cands = [{"id": "c1", "topic_sig": "x", "tokens": ["x"], "status": "pending"}]
    (p / "candidates.jsonl").write_text("\n".join(json.dumps(c) for c in cands), encoding="utf-8")
    status, body = decode(call("POST", "/api/candidate/c1/dismiss", p, headers=POST))
    assert status == 200 and body["ok"] is True
    rows = [json.loads(l) for l in (p / "candidates.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    assert rows[0]["status"] == "dismissed"


def test_candidate_dismiss_without_csrf_no_mutation(tmp_path):
    p = persona(tmp_path)
    cands = [{"id": "c1", "topic_sig": "x", "tokens": ["x"], "status": "pending"}]
    (p / "candidates.jsonl").write_text("\n".join(json.dumps(c) for c in cands), encoding="utf-8")
    status, body = decode(call("POST", "/api/candidate/c1/dismiss", p))
    assert status == 403
    rows = [json.loads(l) for l in (p / "candidates.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    assert rows[0]["status"] == "pending"


def test_procedures_endpoint(tmp_path):
    p = persona(tmp_path)
    verdicts = {"my-skill": {"skill": "my-skill", "verdict": "fail", "method": "declared",
                             "fail_count": 2, "evidence": "boom", "checked_at": "2026-07-16 10:00"}}
    (p / "verdicts.json").write_text(json.dumps(verdicts), encoding="utf-8")
    status, body = decode(call("GET", "/api/procedures", p))
    assert status == 200 and body["my-skill"]["verdict"] == "fail"


def test_shortcuts_endpoint(tmp_path):
    p = persona(tmp_path)
    cands = [{"kind": "help-chain", "golden_command": "foo run", "cost_tokens": 5000}]
    (p / "shortcuts.json").write_text(json.dumps(cands), encoding="utf-8")
    status, body = decode(call("GET", "/api/shortcuts", p))
    assert status == 200 and len(body) == 1 and body[0]["golden_command"] == "foo run"


def test_overview_failing_procedures_count(tmp_path):
    p = persona(tmp_path)
    verdicts = {
        "a": {"verdict": "fail"}, "b": {"verdict": "pass"}, "c": {"verdict": "fail"},
    }
    (p / "verdicts.json").write_text(json.dumps(verdicts), encoding="utf-8")
    status, body = decode(call("GET", "/api/overview", p))
    assert status == 200 and body["failing_procedures"] == 2


def test_procedures_endpoint_safe_when_absent(tmp_path):
    p = persona(tmp_path)
    status, body = decode(call("GET", "/api/procedures", p))
    assert status == 200 and body == {}
    status, body = decode(call("GET", "/api/shortcuts", p))
    assert status == 200 and body == []


# --- live server on an ephemeral port (C9) ---------------------------------

@pytest.fixture()
def live(tmp_path):
    p = persona(tmp_path)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), UI.make_handler(p))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield p, httpd.server_address[1]
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def _req(port, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read()
    finally:
        conn.close()


def test_live_get_index_headers_and_token(live):
    _, port = live
    status, headers, body = _req(port, "GET", "/")
    assert status == 200
    assert "default-src 'none'" in headers["content-security-policy"]
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["cache-control"] == "no-store"
    assert headers["referrer-policy"] == "no-referrer"
    assert UI.CSRF_TOKEN.encode() in body


def test_live_post_without_token_403(live):
    p, port = live
    rec = make_memory(p, "strengthen me")
    status, headers, body = _req(
        port, "POST", f"/api/memory/{rec['id']}/strengthen", body=b""
    )
    assert status == 403 and json.loads(body) == {"error": "csrf"}
    # Security headers are sent on the 403 too.
    assert headers["x-content-type-options"] == "nosniff"
    assert len(R.MemoryRegistry(p).get(rec["id"])["reinforcements"]) == 0


def test_live_post_wrong_token_403(live):
    p, port = live
    rec = make_memory(p, "strengthen me")
    status, _, body = _req(
        port, "POST", f"/api/memory/{rec['id']}/strengthen",
        headers={"X-CSRF-Token": "nope"},
    )
    assert status == 403 and json.loads(body) == {"error": "csrf"}


def test_live_post_evil_origin_403(live):
    p, port = live
    rec = make_memory(p, "strengthen me")
    status, _, body = _req(
        port, "POST", f"/api/memory/{rec['id']}/strengthen",
        headers={"X-CSRF-Token": UI.CSRF_TOKEN, "Origin": "http://evil.example"},
    )
    assert status == 403 and json.loads(body) == {"error": "origin"}


def test_live_post_with_token_ok(live):
    p, port = live
    rec = make_memory(p, "strengthen me")
    status, _, body = _req(
        port, "POST", f"/api/memory/{rec['id']}/strengthen",
        headers={"X-CSRF-Token": UI.CSRF_TOKEN, "Origin": "http://127.0.0.1:1"},
    )
    assert status == 200 and json.loads(body)["ok"] is True


def test_live_bad_host_403(live):
    _, port = live
    status, _, body = _req(port, "GET", "/", headers={"Host": "evil.example"})
    assert status == 403 and json.loads(body) == {"error": "bad host"}
