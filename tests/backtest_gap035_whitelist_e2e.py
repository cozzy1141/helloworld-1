#!/usr/bin/env python3
"""GAP-035 end-to-end backtest — token model whitelist on the six single-protocol relays.

Before GAP-035 the six single-protocol relays used
``token.model_limits.split(',').includes(model)`` while chat already used the
shared ``tokenModelAllowsModel`` matcher. This script exercises the four relays
whose request bodies are JSON (embeddings, moderations, rerank, image
generation) against a live Worker and asserts that every relay now:

  * admits the exact catalogue model named in ``model_limits``;
  * denies another known model with ``403 permission_error``;
  * honours a padded list (the old ``"gpt-4o, gpt-4o-mini"`` bug);
  * trims surrounding whitespace on entries;
  * treats an empty configuration as unrestricted;
  * treats ``*`` inside an entry as a literal, not a glob;
  * returns the same message as the chat path.

The two multipart relays (image edits, audio) share the identical call site and
are pinned by ``tests/test_gap035_model_whitelist.mjs``.

usage:
    python3 tests/backtest_gap035_whitelist_e2e.py
    BASE=http://127.0.0.1:8791 python3 tests/backtest_gap035_whitelist_e2e.py
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
import http.cookiejar

BASE = (os.environ.get("BASE") or "http://127.0.0.1:8787").rstrip("/")
ADMIN = (os.environ.get("ADMIN_USER", "admin"), os.environ.get("ADMIN_PASSWORD", "AdminPass123!"))
DEMO = (os.environ.get("DEMO_USER", "demo"), os.environ.get("DEMO_PASSWORD", "DemoPass123"))

PASSED = 0
FAILED = 0
FAILURES = []


def check(name, fn):
    global PASSED, FAILED
    try:
        fn()
        PASSED += 1
        print(f"ok {PASSED + FAILED} - {name}")
    except Exception as e:  # noqa: BLE001 - report every failure, keep going
        FAILED += 1
        FAILURES.append((name, e))
        print(f"not ok {PASSED + FAILED} - {name}\n  {e}")


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def call(self, method, path, body=None, key=None, headers=None):
        h = {"accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["content-type"] = "application/json"
        if key:
            h["authorization"] = f"Bearer {key}"
        h.update(headers or {})
        req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
        try:
            with self.opener.open(req, timeout=60) as r:
                raw = r.read().decode("utf-8", "replace")
                return r.status, raw
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8", "replace")

    def json(self, method, path, body=None, key=None):
        status, raw = self.call(method, path, body, key)
        try:
            return status, json.loads(raw) if raw else None
        except json.JSONDecodeError:
            return status, raw

    def login(self, cred):
        status, data = self.json("POST", "/api/user/login", {"username": cred[0], "password": cred[1]})
        assert status == 200 and data and data.get("success"), f"login {cred[0]} failed: {status} {data}"
        return self

    def create_token(self, name, limits):
        body = {"name": name, "unlimited_quota": True}
        if limits is not None:
            body["model_limits"] = limits
        status, data = self.json("POST", "/api/token/", body)
        assert status == 200 and data and data.get("success"), f"create {name} failed: {status} {data}"
        return data["data"]

    def delete_token(self, tid):
        self.json("DELETE", f"/api/token/{tid}")


# model -> (endpoint, body factory)
RELAYS = {
    "text-embedding-3-small": ("/v1/embeddings", lambda m: {"model": m, "input": "gap035"}),
    "text-moderation-stable": ("/v1/moderations", lambda m: {"model": m, "input": "gap035"}),
    "jina-reranker-v2-base-multilingual": ("/v1/rerank", lambda m: {"model": m, "query": "q", "documents": ["a", "b"]}),
    "dall-e-3": ("/v1/images/generations", lambda m: {"model": m, "prompt": "a cat", "n": 1, "size": "1024x1024"}),
}

mark = str(int(time.time() * 1000))
tokens = []  # (client, id)


def track(client, tok):
    tokens.append((client, tok["id"]))
    return tok


def error_code(data):
    if isinstance(data, dict):
        err = data.get("error")
        if isinstance(err, dict):
            return err.get("type") or err.get("code")
        return err
    return None


def main():
    demo = Client().login(DEMO)
    admin = Client().login(ADMIN)

    # One "all four models, padded" token: proves the whole set is admissible.
    all_models = "gpt-4o, text-embedding-3-small, text-moderation-stable, jina-reranker-v2-base-multilingual, dall-e-3"
    tok_all = track(demo, demo.create_token(f"gap035-all-{mark}", all_models))
    tok_open = track(demo, demo.create_token(f"gap035-open-{mark}", None))
    tok_deny = track(demo, demo.create_token(f"gap035-deny-{mark}", "gpt-4o"))

    # ---------------------------------------------------------------- per relay
    for model, (path, body) in RELAYS.items():
        prefix = model.rsplit("-", 1)[0]
        padded = track(demo, demo.create_token(f"gap035-pad-{mark}-{prefix}", f"gpt-4o, {model}"))
        spaced = track(demo, demo.create_token(f"gap035-ws-{mark}-{prefix}", f"gpt-4o,   {model}   "))
        globbed = track(demo, demo.create_token(f"gap035-glob-{mark}-{prefix}", f"gpt-4o, {prefix}-*"))

        def allowed(key=tok_all["key"]):
            status, data = demo.json("POST", path, body(model), key)
            assert status == 200, f"expected 200, got {status}: {data}"

        def denied(key=tok_deny["key"]):
            status, data = demo.json("POST", path, body(model), key)
            assert status == 403, f"expected 403, got {status}: {data}"
            assert error_code(data) == "permission_error", f"error type: {error_code(data)}"
            assert data["error"]["message"] == "model not allowed for this token", data

        check(f"{path}: exact model in a padded list is allowed", allowed)
        check(f"{path}: another known model is denied with 403 permission_error", denied)
        check(f"{path}: padded second entry is allowed (old split() bug)", lambda: allowed(padded["key"]))
        check(f"{path}: whitespace around the entry is trimmed", lambda: allowed(spaced["key"]))
        check(f"{path}: empty configuration is unrestricted", lambda: allowed(tok_open["key"]))
        check(f"{path}: '*' in an entry is literal, not a glob", lambda: denied(globbed["key"]))

        def unknown_order():
            status, data = demo.json("POST", path, body(model.replace(model, "not-a-real-model")), tok_deny["key"])
            assert status == 400, f"expected 400 from the pricing check, got {status}: {data}"
            assert error_code(data) != "permission_error", "unknown models must fail before the whitelist"

        check(f"{path}: unknown models still fail at the catalogue check", unknown_order)

    # ------------------------------------------------------------------ global
    def no_key():
        status, data = demo.json("POST", RELAYS["text-embedding-3-small"][0],
                                 RELAYS["text-embedding-3-small"][1]("text-embedding-3-small"))
        assert status == 401, f"expected 401, got {status}"
        # No Authorization header at all is reported as invalid_request_error,
        # while a syntactically present but unknown key is authentication_error.
        assert error_code(data) in ("authentication_error", "invalid_request_error"), error_code(data)

    def bad_key():
        status, data = demo.json("POST", RELAYS["text-embedding-3-small"][0],
                                 RELAYS["text-embedding-3-small"][1]("text-embedding-3-small"), "sk-" + "0" * 48)
        assert status == 401, f"expected 401, got {status}"
        assert error_code(data) == "authentication_error", error_code(data)

    check("anonymous relay request is rejected with authentication_error", no_key)
    check("unknown API key is rejected with authentication_error", bad_key)

    tok_off = track(demo, demo.create_token(f"gap035-off-{mark}", all_models))
    demo.json("PUT", "/api/token/?status_only=1", {"id": tok_off["id"], "status": 2})

    def disabled():
        status, data = demo.json("POST", RELAYS["dall-e-3"][0], RELAYS["dall-e-3"][1]("dall-e-3"), tok_off["key"])
        assert status == 401, f"expected 401, got {status}: {data}"

    check("a disabled token cannot use an otherwise-allowed model", disabled)

    tok_exp = track(demo, demo.create_token(f"gap035-exp-{mark}", all_models))
    demo.json("PUT", "/api/token/", {
        "id": tok_exp["id"], "name": tok_exp["name"], "unlimited_quota": True,
        "model_limits": all_models, "expired_time": 1_000_000_000, "status": 1,
    })

    def expired():
        status, data = demo.json("POST", RELAYS["dall-e-3"][0], RELAYS["dall-e-3"][1]("dall-e-3"), tok_exp["key"])
        assert status == 401, f"expected 401, got {status}: {data}"

    check("an expired token cannot use an otherwise-allowed model", expired)

    def static_wiring():
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "src", "index.js"), encoding="utf-8") as f:
            src = f.read()
        assert "model_limits.split(" not in src, "a bare split() still exists in index.js"
        for handler in ("handleEmbeddings", "handleModerations", "handleRerank",
                        "handleImageEdits", "handleImages", "handleAudio"):
            start = src.index(f"async function {handler}(")
            body = src[start:start + 12000]
            assert "tokenModelAllowsModel(token.model_limits, model)" in body, f"{handler} not wired"

    check("index.js wires all six single-protocol handlers to the matcher", static_wiring)

    # ---------------------------------------------------------------- cleanup
    for client, tid in tokens:
        try:
            client.delete_token(tid)
        except Exception:  # noqa: BLE001 - cleanup is best effort
            pass

    print(f"\n{PASSED}/{PASSED + FAILED} passed")
    if FAILED:
        for name, e in FAILURES:
            print(f"\n{name}\n{e}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
