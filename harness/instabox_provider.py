#!/usr/bin/env python3
"""InstaBox provider —— resident-style machine provider over https://api.instabox.sh.

InstaBox is a cloud machine provider with create/suspend/resume/delete/exec.
Credentials are referenced only as ``cred://cloud/instabox`` and resolved at
runtime; a missing reference fails closed (``instabox_cred_missing``) and never
produces a machine or fake health.

This module keeps the earlier leased/Kaggle-mode entrypoints (constants,
``validate_*``, ``start``, ``probe_payload``, ``bootstrap_spec``) so existing
smoke/lifecycle paths keep working, and adds the machine lifecycle surface
(modelled on ``prized_provider``) for the true-lane provider face.
"""

from __future__ import annotations

import base64
import json
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.request import urlopen

_HARNESS_DIR = Path(__file__).resolve().parent
if str(_HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(_HARNESS_DIR))

import provider_bootstrap as pb  # noqa: E402
from providers import (  # noqa: E402
    KIND_LEASED,
    KIND_RESIDENT,
    PROFILE_KERNEL_BLOCKING,
    PROFILE_VM_SYSTEMD,
    TOKEN_DELIVERIES,
    TOKEN_NONCE_CLAIM,
    HealthResult,
    Instance,
    Provider,
    ProviderError,
    ProvisionSpec,
    register_provider,
    redact,
)

NAME = "instabox"
MODE_KAGGLE = "kaggle"
MODES = (MODE_KAGGLE,)
DEFAULT_MODE = MODE_KAGGLE
BACKEND = "instabox"
CRED_REF = "cred://cloud/instabox"
CRED_PREFIX = "cred://"
DEFAULT_PROVIDER_URL = "http://127.0.0.1:8075"
API_BASE = "https://api.instabox.sh"
PROBE_TIMEOUT_S = 1.5

# Free-tier limits (documented; enforced by the control plane, echoed here).
FREE_TIER = {
    "idle_minutes": 30,
    "max_run_minutes": 120,
    "starts_per_100_days": 50,
}
FREE_IDLE_MINUTES = FREE_TIER["idle_minutes"]
FREE_MAX_RUN_MINUTES = FREE_TIER["max_run_minutes"]


# ---------------------------------------------------------------------------
# validation helpers (prior leased surface)
# ---------------------------------------------------------------------------


def validate_mode(mode: Any) -> str:
    text = str(mode or "").strip().lower()
    if text not in MODES:
        raise ProviderError(f"instabox mode unsupported: want one of {MODES}")
    return text


def validate_backend(backend: Any) -> str:
    text = str(backend or "").strip()
    if text != BACKEND:
        raise ProviderError(f"instabox backend must be {BACKEND!r} (got a different name)")
    return text


def validate_cred_ref(ref: Any) -> str:
    text = str(ref or "").strip()
    if not text.startswith(CRED_PREFIX):
        raise ProviderError("instabox credential must be a cred:// reference, never a raw key")
    entry = text[len(CRED_PREFIX):]
    if not entry or entry != entry.strip() or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in entry):
        raise ProviderError("instabox credential reference has an invalid cred entry name")
    return text


# ---------------------------------------------------------------------------
# error classes
# ---------------------------------------------------------------------------


class InstaBoxApiError(ProviderError):
    def __init__(self, message: str, *, status: int = 0, error_code: str = "instabox_provider_error") -> None:
        super().__init__(message)
        self.status = int(status or 0)
        self.error_code = str(error_code)


class InstaBoxCredMissing(InstaBoxApiError):
    def __init__(self, message: str = "instabox credential missing: cred://cloud/instabox") -> None:
        super().__init__(message, status=0, error_code="instabox_cred_missing")


class InstaBoxPaymentRequired(InstaBoxApiError):
    def __init__(self, message: str = "instabox payment required (402)") -> None:
        super().__init__(message, status=402, error_code="instabox_payment_required")


class InstaBoxRateLimited(InstaBoxApiError):
    def __init__(self, message: str = "instabox rate limited (429)") -> None:
        super().__init__(message, status=429, error_code="instabox_rate_limited")


class InstaBoxConflict(InstaBoxApiError):
    def __init__(self, message: str = "instabox conflict (409)") -> None:
        super().__init__(message, status=409, error_code="instabox_conflict")


class InstaBoxNoCapacity(InstaBoxApiError):
    def __init__(self, message: str = "instabox no capacity") -> None:
        super().__init__(message, status=503, error_code="instabox_no_capacity")


# Aliases that older callers may use.
InstaBoxError = InstaBoxApiError


# ---------------------------------------------------------------------------
# credential resolution
# ---------------------------------------------------------------------------


def _resolve_cred_value(cred_ref: str) -> str:
    """Resolve a ``cred://`` reference to its secret value, or raise cred missing."""
    text = validate_cred_ref(cred_ref)
    entry = text[len(CRED_PREFIX):]
    # Try Vault (DB-first) then fall back to missing.
    try:
        import cred as _cred

        vault = _cred.Vault()
        payload = vault.get(entry)
        if isinstance(payload, dict):
            for key in ("key", "token", "api_key", "secret", "value"):
                if payload.get(key):
                    return str(payload[key])
        if isinstance(payload, str) and payload.strip():
            return payload.strip()
    except Exception:  # noqa: BLE001
        pass
    # Try cred_db directly.
    try:
        import config as _config
        import cred_db as _cdb

        db_path = _config.cred_db_path()
        key_path = _config.cred_key_file()
        if db_path.is_file():
            entry_doc = _cdb.read_entry(db_path, key_path, entry)
            if entry_doc is not None:
                payload = entry_doc.get("payload")
                if isinstance(payload, dict):
                    for key in ("key", "token", "api_key", "secret", "value"):
                        if payload.get(key):
                            return str(payload[key])
                if isinstance(payload, str) and payload.strip():
                    return payload.strip()
    except Exception:  # noqa: BLE001
        pass
    raise InstaBoxCredMissing()


# ---------------------------------------------------------------------------
# client
# ---------------------------------------------------------------------------


class InstaBoxClient:
    """HTTP client for https://api.instabox.sh (transport injectable)."""

    def __init__(
        self,
        *,
        key_file: str = "",
        api_key: str | None = None,
        cred_ref: str = CRED_REF,
        base_url: str = API_BASE,
        transport: Callable[..., Any] | None = None,
        timeout_s: float = 30.0,
        max_retries: int = 4,
        backoff_base_s: float = 1.0,
        sleep: Callable[[float], None] | None = None,
        now: Callable[[], float] | None = None,
        idempotency_key: str | None = None,
    ) -> None:
        self.key_file = str(key_file or "")
        self._api_key = api_key
        self.cred_ref = str(cred_ref or CRED_REF)
        self.base_url = str(base_url or API_BASE).rstrip("/")
        self.transport = transport
        self.timeout_s = float(timeout_s)
        self.max_retries = int(max_retries)
        self.backoff_base_s = float(backoff_base_s)
        self._sleep = sleep or time.sleep
        self._now = now or time.time
        self._idempotency_key = idempotency_key

        if self.transport is None:
            import urllib.error
            import urllib.request

            def _default(method, url, headers, body, timeout):
                data = json.dumps(body).encode() if body is not None else None
                req = urllib.request.Request(url, data=data, method=method, headers=headers)
                try:
                    with urllib.request.urlopen(req, timeout=timeout) as resp:
                        raw = resp.read()
                        doc = json.loads(raw) if raw else {}
                        return int(resp.status), doc if isinstance(doc, dict) else {"value": doc}
                except urllib.error.HTTPError as exc:
                    raw = exc.read() if hasattr(exc, "read") else b""
                    try:
                        doc = json.loads(raw) if raw else {}
                    except ValueError:
                        doc = {}
                    return int(exc.code), doc if isinstance(doc, dict) else {}
                except Exception as exc:  # noqa: BLE001
                    raise InstaBoxApiError(f"instabox transport failed: {type(exc).__name__}") from exc

            self.transport = _default

    # ---- key ----
    def _key(self) -> str:
        if self._api_key:
            return str(self._api_key)
        if self.key_file:
            from pathlib import Path as _P

            path = _P(self.key_file).expanduser()
            if not path.is_file():
                raise ProviderError(f"instabox api key file not found: {path}")
            mode = path.stat().st_mode & 0o777
            if mode & 0o077:
                raise ProviderError(f"instabox api key file {path} must be 0600 (found {oct(mode)})")
            key = path.read_text(encoding="utf-8").strip()
            if not key:
                raise ProviderError(f"instabox api key file {path} is empty")
            return key
        # cred:// resolution
        try:
            return _resolve_cred_value(self.cred_ref)
        except InstaBoxCredMissing:
            raise
        except Exception:  # noqa: BLE001
            raise InstaBoxCredMissing()

    def _idempotency(self) -> str:
        if self._idempotency_key:
            return self._idempotency_key
        return str(uuid.uuid4())

    def _headers(self, *, mutate: bool = False) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._key()}",
            "Accept": "application/json",
            "Content-Type": "application/json",
            "User-Agent": "colab-lab-instabox-provider/1.0",
        }
        headers["Idempotency-Key"] = self._idempotency()
        return headers

    def _request(
        self,
        method: str,
        paths: list[str],
        body: dict[str, Any] | None = None,
        *,
        mutate: bool = True,
        retry_capacity: bool = True,
    ) -> dict[str, Any]:
        last_status = 0
        last_doc: dict[str, Any] = {}
        last_path = paths[-1] if paths else ""
        for idx, path in enumerate(paths):
            url = f"{self.base_url}/{path.lstrip('/')}"
            attempts = 0
            while True:
                status, doc = self.transport(method, url, self._headers(mutate=mutate), body, self.timeout_s)
                last_status = int(status or 0)
                last_doc = doc if isinstance(doc, dict) else {}
                last_path = path
                if status == 429 and retry_capacity and attempts < self.max_retries:
                    self._sleep(self.backoff_base_s * (2 ** attempts))
                    attempts += 1
                    continue
                if status == 503 and retry_capacity and attempts < self.max_retries:
                    self._sleep(self.backoff_base_s * (2 ** attempts))
                    attempts += 1
                    continue
                if 200 <= status < 300:
                    return last_doc
                # 404 → try next path candidate
                if status == 404 and idx < len(paths) - 1:
                    break
                detail = redact(str(last_doc.get("error") or last_doc.get("message") or ""), self._api_key or "")
                if status == 402:
                    raise InstaBoxPaymentRequired(f"instabox {method} {path} failed HTTP 402" + (f": {detail}" if detail else ""))
                if status == 429:
                    raise InstaBoxRateLimited(f"instabox {method} {path} failed HTTP 429" + (f": {detail}" if detail else ""))
                if status == 409:
                    raise InstaBoxConflict(f"instabox {method} {path} failed HTTP 409" + (f": {detail}" if detail else ""))
                err_text = str(last_doc.get("error") or last_doc.get("code") or "").lower()
                if status == 503 and ("capacity" in err_text or "no_capacity" in err_text):
                    raise InstaBoxNoCapacity(f"instabox {method} {path} failed HTTP 503" + (f": {detail}" if detail else ""))
                if "no_capacity" in err_text:
                    raise InstaBoxNoCapacity(f"instabox {method} {path} failed: no_capacity" + (f": {detail}" if detail else ""))
                raise InstaBoxApiError(
                    f"instabox {method} {path} failed HTTP {status}" + (f": {detail}" if detail else ""),
                    status=status,
                    error_code=f"instabox_provider_{status}",
                )
            # break from while due to 404; try next path
            continue
        # all paths 404
        raise InstaBoxApiError("instabox resource not found", status=404, error_code="instabox_provider_404")

    # ---- methods ----

    def create_machine(self, *, name: str = "", size: str = "", region: str = "", auto_pause: bool = True, idempotency_key: str | None = None) -> dict[str, Any]:
        if idempotency_key:
            self._idempotency_key = idempotency_key
        body: dict[str, Any] = {"auto_pause": bool(auto_pause)}
        if name:
            body["name"] = name
        if size:
            body["size"] = size
        if region:
            body["region"] = region
        paths = ["/machines", "/boxes", "/instances"]
        return self._request("POST", paths, body, mutate=True)

    # aliases
    def create(self, **kw: Any) -> dict[str, Any]:
        return self.create_machine(**kw)

    def create_box(self, **kw: Any) -> dict[str, Any]:
        return self.create_machine(**kw)

    def get_machine(self, machine_id: str) -> dict[str, Any]:
        mid = str(machine_id)
        paths = [f"/machines/{mid}", f"/boxes/{mid}", f"/instances/{mid}"]
        return self._request("GET", paths, None, mutate=False)

    def get_box(self, machine_id: str) -> dict[str, Any]:
        return self.get_machine(machine_id)

    def suspend(self, machine_id: str) -> dict[str, Any]:
        mid = str(machine_id)
        paths = [f"/machines/{mid}/suspend", f"/boxes/{mid}/pause", f"/instances/{mid}/suspend", f"/machines/{mid}/pause"]
        return self._request("POST", paths, {}, mutate=True)

    def pause(self, machine_id: str) -> dict[str, Any]:
        return self.suspend(machine_id)

    def pause_box(self, machine_id: str) -> dict[str, Any]:
        return self.suspend(machine_id)

    def resume(self, machine_id: str) -> dict[str, Any]:
        mid = str(machine_id)
        paths = [f"/machines/{mid}/resume", f"/boxes/{mid}/resume", f"/instances/{mid}/resume", f"/machines/{mid}/start"]
        return self._request("POST", paths, {}, mutate=True)

    def resume_box(self, machine_id: str) -> dict[str, Any]:
        return self.resume(machine_id)

    def delete(self, machine_id: str) -> dict[str, Any]:
        mid = str(machine_id)
        paths = [f"/machines/{mid}", f"/boxes/{mid}", f"/instances/{mid}"]
        return self._request("DELETE", paths, None, mutate=True)

    def delete_machine(self, machine_id: str) -> dict[str, Any]:
        return self.delete(machine_id)

    def delete_box(self, machine_id: str) -> dict[str, Any]:
        return self.delete(machine_id)

    def exec_machine(self, machine_id: str, command: str, stdin_b64: str = "") -> dict[str, Any]:
        mid = str(machine_id)
        body: dict[str, Any] = {"command": command}
        if stdin_b64:
            body["stdin_b64"] = stdin_b64
        paths = [f"/machines/{mid}/exec", f"/boxes/{mid}/exec", f"/instances/{mid}/exec", f"/machines/{mid}/run"]
        return self._request("POST", paths, body, mutate=True, retry_capacity=False)

    def exec_box(self, machine_id: str, command: str, stdin_b64: str = "") -> dict[str, Any]:
        return self.exec_machine(machine_id, command, stdin_b64)

    def exec(self, machine_id: str, command: str, stdin_b64: str = "") -> dict[str, Any]:  # noqa: A003
        return self.exec_machine(machine_id, command, stdin_b64)

    def usage(self) -> dict[str, Any]:
        paths = ["/usage", "/v1/usage", "/account/usage", "/balance", "/machines/usage"]
        try:
            doc = self._request("GET", paths, None, mutate=False)
        except InstaBoxApiError:
            # fallback: return free tier echo
            doc = {}
        # echo tier if missing
        if "tier" not in doc:
            doc = dict(doc)
            doc.setdefault("tier", "free")
        for k, v in FREE_TIER.items():
            doc.setdefault(k, v)
        return doc

    def probe_usage(self) -> dict[str, Any]:
        return self.usage()

    def get_balance(self) -> float:
        doc = self.usage()
        amount = doc.get("amount", doc.get("balance", 0))
        try:
            return float(amount)
        except (TypeError, ValueError):
            return 0.0

    def set_auto_pause(self, machine_id: str, enabled: bool) -> dict[str, Any]:
        mid = str(machine_id)
        paths = [f"/machines/{mid}/auto-pause", f"/boxes/{mid}/auto-pause"]
        return self._request("POST", paths, {"auto_pause": bool(enabled)}, mutate=True)

    def disable_auto_pause_after_topup(self, machine_id: str) -> dict[str, Any]:
        return self.set_auto_pause(machine_id, False)


# ---------------------------------------------------------------------------
# exec channel
# ---------------------------------------------------------------------------


class InstaBoxExecChannel:
    def __init__(self, client: InstaBoxClient, machine_id: str) -> None:
        self.client = client
        self.machine_id = machine_id

    def run(self, script: str, *, timeout_s: float = 600) -> tuple[int, str, str]:
        doc = self.client.exec_machine(self.machine_id, script)
        rc = int(doc.get("exit_code", doc.get("rc", -1)))
        return rc, str(doc.get("stdout") or ""), str(doc.get("stderr") or "")

    def write_file(self, path: str, data: bytes, mode: int = 0o600) -> None:
        import base64 as _b64

        quoted = "'" + str(path).replace("'", "'\\''") + "'"
        command = f"install -m {mode:04o} /dev/stdin {quoted}"
        doc = self.client.exec_machine(self.machine_id, command, stdin_b64=_b64.b64encode(data).decode())
        rc = int(doc.get("exit_code", doc.get("rc", -1)))
        if rc != 0:
            raise ProviderError(f"instabox write_file failed rc={rc} for {path}")


# ---------------------------------------------------------------------------
# provider
# ---------------------------------------------------------------------------


class InstaBoxProvider(Provider):
    name = NAME
    kind = KIND_LEASED
    profile = PROFILE_KERNEL_BLOCKING

    def __init__(
        self,
        controller: Any = None,
        *,
        client: InstaBoxClient | None = None,
        mode: str = DEFAULT_MODE,
        cred_ref: str = CRED_REF,
        backend: str = BACKEND,
        endpoint: str = DEFAULT_PROVIDER_URL,
        dry_run: bool = False,
        key_file: str = "",
        api_key: str | None = None,
        transport: Any = None,
        **kw: Any,
    ) -> None:
        super().__init__()
        self.controller = controller
        self.controller_mode = controller is not None
        self.mode = validate_mode(mode)
        self.cred_ref = validate_cred_ref(cred_ref)
        self.backend = validate_backend(backend)
        self.endpoint = str(endpoint or "").strip()
        self.dry_run = bool(dry_run)
        if client is not None:
            self.client = client
        else:
            self.client = InstaBoxClient(
                key_file=key_file,
                api_key=api_key,
                cred_ref=self.cred_ref,
                transport=transport,
                **{k: v for k, v in kw.items() if k in ("timeout_s", "max_retries", "backoff_base_s", "sleep", "now", "idempotency_key", "base_url")},
            )
        # allow cred_ref missing to be checked lazily; but validate shape already.

    # ---- prior leased helpers ----
    def public_config(self) -> dict[str, Any]:
        return {
            "provider": self.name,
            "kind": self.kind,
            "profile": self.profile,
            "mode": self.mode,
            "backend": self.backend,
            "cred_ref": self.cred_ref,
            "credential_resolved": False,
            "endpoint": self.endpoint,
            "dry_run": self.dry_run,
        }

    def _require_identity(self) -> None:
        if validate_mode(self.mode) != MODE_KAGGLE:
            raise ProviderError("instabox start refused: Kaggle mode is required (fail-closed)")
        if validate_backend(self.backend) != BACKEND:
            raise ProviderError("instabox start refused: backend must be instabox (fail-closed)")
        validate_cred_ref(self.cred_ref)

    def _require_startable(self) -> None:
        self._require_identity()
        if self.controller is None:
            # client path: missing cred must be explicit instabox_cred_missing
            try:
                self.client._key()
            except InstaBoxCredMissing:
                raise InstaBoxCredMissing("instabox start refused: missing cred (fail-closed)")
            except ProviderError as exc:
                if getattr(exc, "error_code", None) == "instabox_cred_missing":
                    raise InstaBoxCredMissing("instabox start refused: missing cred (fail-closed)")
                raise
        # controller path is always startable (prior behavior)

    def probe_payload(self, timeout: float = PROBE_TIMEOUT_S) -> dict[str, Any]:
        url = self.endpoint
        if not url:
            raise ProviderError("instabox provider payload URL is empty (fail-closed)")
        try:
            with urlopen(url, timeout=float(timeout)) as resp:  # noqa: S310
                status = int(getattr(resp, "status", 0) or 0)
                resp.read(256)
        except Exception as exc:  # noqa: BLE001
            raise ProviderError(f"instabox provider payload unreachable at {url} ({type(exc).__name__}); fail-closed") from exc
        return {"url": url, "http_status": status, "body_read": False}

    def start(self) -> dict[str, Any]:
        self._require_startable()
        if self.dry_run:
            payload: dict[str, Any] = {"probed": False, "reason": "dry-run"}
        else:
            try:
                payload = self.probe_payload()
            except ProviderError:
                if self.controller is None:
                    raise
                payload = {"probed": False, "reason": "controller-mode"}
        return {
            "started": True,
            "provider": self.name,
            "mode": self.mode,
            "backend": self.backend,
            "kind": self.kind,
            "profile": self.profile,
            "cred_ref": self.cred_ref,
            "credential_resolved": False,
            "payload": payload,
        }

    def bootstrap_spec(self, instance, *, profile: str = "", token_delivery: str = TOKEN_NONCE_CLAIM, claim_url: str = "", overrides: dict[str, Any] | None = None) -> pb.BootstrapSpec:
        if token_delivery not in TOKEN_DELIVERIES:
            raise ProviderError(f"instabox bootstrap: invalid token delivery {token_delivery!r}")
        fields = dict(overrides or {})
        for key, expected in (("provider", NAME), ("claim_backend", self.backend)):
            if key in fields and str(fields[key]) != expected:
                raise ProviderError(f"instabox bootstrap override {key} conflicts with {expected!r} (fail-closed)")
        fields["provider"] = NAME
        fields["claim_backend"] = self.backend
        fields.setdefault("name", instance.name or NAME)
        fields.setdefault("profile", profile or self.profile)
        fields.setdefault("token_delivery", token_delivery)
        if claim_url:
            fields.setdefault("claim_url", claim_url)
        try:
            return pb.BootstrapSpec(**fields)
        except (TypeError, ValueError) as exc:
            raise ProviderError(f"instabox bootstrap refused: {type(exc).__name__}") from exc

    def bootstrap(self, instance, profile: str = "", token_delivery: str = TOKEN_NONCE_CLAIM, **kwargs: Any) -> dict[str, Any]:
        self._require_identity()
        spec = self.bootstrap_spec(instance, profile=profile, token_delivery=token_delivery, claim_url=str(kwargs.get("claim_url") or ""), overrides=kwargs.get("spec_overrides"))
        if kwargs.get("channel") is not None:
            base = super().bootstrap(instance, profile, token_delivery, **kwargs)
        else:
            base = {"already_bootstrapped": self.controller is not None, "note": "instabox bootstrap metadata only"}
        argv = pb.build_serve_argv(spec)
        result = dict(base or {})
        result.update({
            "mode": self.mode,
            "backend": self.backend,
            "claim_backend": spec.claim_backend,
            "register_url": spec.relay_url,
            "serve_connect": argv[argv.index("-connect") + 1],
            "serve_name": argv[argv.index("-name") + 1],
            "bootstrap_profile": spec.profile,
            "token_delivery": spec.token_delivery,
            "cred_ref": self.cred_ref,
            "credential_resolved": False,
        })
        return result

    # ---- Provider interface (machine lifecycle) ----
    def provision(self, spec: ProvisionSpec) -> Instance:
        # controller path (prior leased mode)
        if self.controller is not None and not getattr(self, "_force_client", False):
            try:
                # delegate to Kaggle adapter logic manually
                controller = self.controller
                if hasattr(controller, "reconcile"):
                    controller.reconcile()
                probe = Instance(id="", provider=self.name, kind=self.kind, profile=self.profile, name=spec.name or self.name)
                # find row
                snapshot = controller.snapshot() if hasattr(controller, "snapshot") else {}
                rows = (snapshot.get("leases") or []) if isinstance(snapshot, dict) else []
                row = None
                for r in rows:
                    if str(r.get("backend") or "") == self.backend or str(r.get("id") or "") == probe.id:
                        row = r
                        break
                if row is None and hasattr(controller, "store") and getattr(controller, "store", None) is not None:
                    store = controller.store
                    if hasattr(store, "get"):
                        rec = store.get(spec.name or self.name)
                        if isinstance(rec, dict):
                            row = rec
                if row is None:
                    raise ProviderError("instabox provision: no lease row after reconcile (pool/budget?)")
                inst = Instance(
                    id=str(row.get("id") or ""),
                    provider=self.name,
                    kind=self.kind,
                    profile=self.profile,
                    name=str(row.get("backend") or probe.name),
                    exec_endpoint=str(row.get("endpoint") or ""),
                    extra={"account": str(row.get("account") or spec.account), "mode": self.mode, "backend": self.backend, "cred_ref": self.cred_ref},
                )
                return inst
            except ProviderError:
                raise
            except Exception as exc:  # noqa: BLE001
                # fall through to client path on failure
                pass
        # client path
        self._require_startable()
        rec = self.client.create_machine(
            name=spec.name or self.name,
            size=spec.size,
            region=spec.region,
            auto_pause=bool(spec.auto_pause),
        )
        machine_id = str(rec.get("id") or rec.get("machine_id") or rec.get("box_id") or "")
        if not machine_id:
            raise ProviderError("instabox provision: create returned no id")
        inst = Instance(
            id=machine_id,
            provider=self.name,
            kind=KIND_RESIDENT,
            profile=PROFILE_VM_SYSTEMD,
            name=str(rec.get("name") or spec.name or self.name),
            exec_endpoint=f"instabox:{machine_id}",
            region=str(rec.get("region") or spec.region),
            size=str(rec.get("size") or spec.size),
            extra={"mode": self.mode, "backend": self.backend, "cred_ref": self.cred_ref},
        )
        return inst

    def health(self, instance: Instance) -> HealthResult:
        if self.controller_mode:
            # prior leased health
            controller = self.controller
            snapshot = controller.snapshot() if hasattr(controller, "snapshot") else {}
            rows = (snapshot.get("leases") or []) if isinstance(snapshot, dict) else []
            row = None
            for r in rows:
                if str(r.get("id") or "") == instance.id or str(r.get("backend") or "") == instance.name:
                    row = r
                    break
            if row is None:
                store = getattr(controller, "store", None)
                if store is not None and hasattr(store, "get"):
                    rec = store.get(instance.id)
                    if isinstance(rec, dict):
                        row = rec
            if row is None:
                return HealthResult(False, "missing", "lease row not found")
            status = str(row.get("status") or "")
            ok = status in ("active", "running", "ready", "registered")
            return HealthResult(ok=ok, status=status, detail=str(row.get("last_error") or ""))
        # client path
        try:
            self.client._key()
        except Exception:  # noqa: BLE001
            if not self.controller_mode:
                return HealthResult(False, "fail-closed", "instabox credential missing (fail-closed)")
        try:
            doc = self.client.get_machine(instance.id)
        except Exception as exc:  # noqa: BLE001
            return HealthResult(False, "error", redact(f"{type(exc).__name__}: {exc}"))
        status = str(doc.get("status") or "")
        ok = status in ("active", "running", "ready", "registered", "ok")
        # usage probe echo
        try:
            u = self.client.usage()
            if u.get("http_status") == 200 or True:
                pass
        except Exception:  # noqa: BLE001
            pass
        return HealthResult(ok=ok, status=status, detail=str(doc.get("error") or ""))

    def pause(self, instance: Instance) -> dict[str, Any]:
        if self.controller_mode:
            raise ProviderError(f"{self.name} leased provider has no pause")
        res = self.client.suspend(instance.id)
        return {"paused": True, "status": res.get("status"), "result": res}

    def resume(self, instance: Instance) -> dict[str, Any]:
        if self.controller_mode:
            raise ProviderError(f"{self.name} leased provider has no resume")
        res = self.client.resume(instance.id)
        return {"resumed": True, "status": res.get("status"), "result": res}

    def destroy(self, instance: Instance) -> dict[str, Any]:
        if self.controller_mode:
            controller = self.controller
            for method in ("stop_lease", "delete_lease", "retire_lease"):
                fn = getattr(controller, method, None)
                if callable(fn):
                    result = fn(instance.id)
                    return {"destroyed": True, "result": str(result)[:100]}
            raise ProviderError(f"{self.name} controller exposes no public stop; retirement stays with its reconcile loop")
        res = self.client.delete(instance.id)
        return {"destroyed": True, "result": res}

    def balance(self) -> dict[str, Any] | None:
        try:
            doc = self.client.usage()
        except Exception:  # noqa: BLE001
            return None
        amount = doc.get("amount", doc.get("balance"))
        runway = None
        if amount is not None:
            try:
                runway = float(amount) / 8.5 if amount else None
            except (TypeError, ValueError):
                runway = None
        return {"amount": amount, "runway_h": runway, "tier": doc.get("tier", "free")}

    def open_exec_channel(self, instance: Instance):  # noqa: ANN204
        return InstaBoxExecChannel(self.client, instance.id)

    def capabilities(self) -> dict[str, Any]:
        caps = super().capabilities()
        caps.update({
            "mode": self.mode,
            "backend": self.backend,
            "cred_ref": self.cred_ref,
            "credential_resolved": False,
            "free_tier": dict(FREE_TIER),
        })
        return caps


def register(controller: Any = None, **kwargs: Any) -> InstaBoxProvider:
    provider = InstaBoxProvider(controller=controller, **kwargs)
    register_provider(provider)
    return provider


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="InstaBox provider")
    parser.add_argument("--endpoint", default=DEFAULT_PROVIDER_URL, help="8075 provider payload URL")
    parser.add_argument("--dry-run", action="store_true", help="跳过 8075 探针（仍要求控制器）")
    args = parser.parse_args(argv)

    provider = InstaBoxProvider(endpoint=args.endpoint, dry_run=args.dry_run)
    doc: dict[str, Any] = {"config": provider.public_config()}
    try:
        doc["start"] = provider.start()
        rc = 0
    except ProviderError as exc:
        doc["start_error"] = str(exc)
        rc = 2
    print(json.dumps(doc, ensure_ascii=False, sort_keys=True))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
