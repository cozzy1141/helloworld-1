#!/usr/bin/env python3
"""Tests for transcript_redact: archive-time secret redaction.

Fake secrets only. Covers plain / JSON-escaped / nested-JSON forms,
chunk-boundary safety, JSON validity, and non-redaction of ordinary
URLs and paths.
"""
import json
import unittest

import transcript_redact as tr

SECRETS = [
    b"FAKEPASS123", b"cbt_FAKECAPABILITY123456", b"cbk_FAKE123456",
    b"cba_FAKE123456", b"cnb_FAKE123456",
    b"ghp_FAKEPAT0123456789abcdefghij",
    b"gho_FAKEPAT0123456789abcdefghij",
    b"github_pat_FAKEPAT0123456789abcdefghij",
    b"FAKEBEARERTOKEN0123456789", b"FAKEAPIKEYVALUE0123456789",
]

LINES = [
    {"text": "clone https://user:FAKEPASS123@code.stickland.top/r.git"},
    {"text": "cap cbt_FAKECAPABILITY123456 cbk_FAKE123456 "
             "cba_FAKE123456 cnb_FAKE123456"},
    {"text": "pat ghp_FAKEPAT0123456789abcdefghij "
             "gho_FAKEPAT0123456789abcdefghij "
             "github_pat_FAKEPAT0123456789abcdefghij"},
    {"headers": {"authorization": "Bearer FAKEBEARERTOKEN0123456789"}},
    {"api_key": "FAKEAPIKEYVALUE0123456789"},
    {"text": 'nested {"url": "https://user:FAKEPASS123@h.example/x", '
             '"api_key": "FAKEAPIKEYVALUE0123456789"} end'},
    {"text": "keep https://code.stickland.top/bridge/repo.git "
             "/home/collin/.local/share/codeg/acp-transcripts/x.jsonl "
             "token_count=42"},
]


def blob():
    return b"\n".join(json.dumps(x).encode() for x in LINES) + b"\n"


class RedactTest(unittest.TestCase):
    def assert_clean(self, out):
        for s in SECRETS:
            self.assertNotIn(s, out)
        lines = out.split(b"\n")
        self.assertEqual(len(lines), len(LINES) + 1)
        for line in lines[:-1]:
            json.loads(line)  # still valid JSON
        self.assertIn(b"https://code.stickland.top/bridge/repo.git", out)
        self.assertIn(b"token_count=42", out)

    def test_whole_blob(self):
        self.assert_clean(tr.redact_bytes(blob())[0])

    def test_stream_line_by_line(self):
        import io
        dst = io.BytesIO()
        written, count = tr.redact_stream(io.BytesIO(blob()), dst)
        self.assertEqual(written, len(dst.getvalue()))
        self.assertGreater(count, 0)
        self.assert_clean(dst.getvalue())

    def test_idempotent(self):
        once = tr.redact_bytes(blob())[0]
        self.assertEqual(tr.redact_bytes(once)[0], once)

    def test_no_newline_tail(self):
        out = tr.redact_bytes(b'{"text": "ghp_FAKEPAT0123456789abcdefghij"}')[0]
        self.assertNotIn(b"ghp_FAKE", out)
        json.loads(out)


if __name__ == "__main__":
    unittest.main()
