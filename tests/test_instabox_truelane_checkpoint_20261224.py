from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import instabox_provider as ib  # noqa: E402
import providers as prov  # noqa: E402


def test_api_base_and_cred_ref():
    assert ib.API_BASE == "https://api.instabox.sh"
    assert ib.CRED_REF == "cred://cloud/instabox"


def test_cred_missing_fails_closed():
    client = ib.InstaBoxClient()
    with pytest.raises(prov.ProviderError) as exc:
        client.create_machine(name="x")
    assert getattr(exc.value, "error_code", None) == "instabox_cred_missing"
