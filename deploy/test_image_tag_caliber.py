#!/usr/bin/python3
"""Fail-first fixture for the bare 7-char GHCR tag caliber.

docker.yml metadata is type=sha,prefix=,format=short: the published
tag is bare ``89eade4``, never ``sha-89eade4`` (manifest unknown) and
never ``sha-sha-89eade4`` (double-prefix deploy failure).  Every
spelling a session may read -- bare, sha-, sha-sha-, full SHA,
repo:tag -- must normalize to the same bare 7-char tag before judging.
"""
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name, fname):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, fname))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


MOD = load("image_tag_caliber", "image_tag_caliber.py")


class NormalizeTagTest(unittest.TestCase):
    def test_all_spellings_normalize_to_bare_7(self):
        cases = [
            "89eade4",
            "sha-89eade4",
            "sha-sha-89eade4",
            "SHA-89EADE4",
            "  sha-89eade4  ",
            "89eade4cfccca40c0f40f05e067f3683bf4ac586",
            "sha-89eade4cfccca40c0f40f05e067f3683bf4ac586",
            "ghcr.io/stickland1101/bridge-control:89eade4",
            "ghcr.io/stickland1101/bridge-control:sha-89eade4",
            "bridge-control:sha-sha-89eade4",
        ]
        for value in cases:
            self.assertEqual(MOD.normalize_tag(value), "89eade4", value)
            self.assertTrue(MOD.is_bare_tag(MOD.normalize_tag(value)))

    def test_normalize_ref(self):
        self.assertEqual(
            MOD.normalize_ref("ghcr.io/stickland1101/bridge-relay",
                              "sha-sha-9bb1cba"),
            "ghcr.io/stickland1101/bridge-relay:9bb1cba")

    def test_non_sha_tags_rejected_never_guessed(self):
        for value in ["latest", "buildcache", "1.2.3", "v1.2.3",
                      "sha-123", "sha-xyz1234", "", "ghcr.io/x/y",
                      "ghcr.io/x/y@sha256:89eade4"]:
            with self.assertRaises(ValueError, msg=value):
                MOD.normalize_tag(value)

    def test_is_bare_tag(self):
        self.assertTrue(MOD.is_bare_tag("89eade4"))
        for value in ["sha-89eade4", "89eade", "89eade44", "89EADE4", None]:
            self.assertFalse(MOD.is_bare_tag(value), value)


class DockerYmlCaliberTest(unittest.TestCase):
    def _docker_yml(self):
        path = os.path.join(HERE, "..", ".github", "workflows", "docker.yml")
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_docker_yml_states_and_uses_bare_7(self):
        self.assertEqual(MOD.check_docker_yml(self._docker_yml()), [])

    def test_check_rejects_prefixed_claim_and_config(self):
        bad_comment = ("# tags `latest` and `sha-<short sha>`\n"
                       "type=sha,prefix=,format=short\n")
        self.assertTrue(MOD.check_docker_yml(bad_comment))
        bad_config = ("# bare 7-char\n"
                      "type=sha,prefix=sha-,format=short\n")
        self.assertTrue(MOD.check_docker_yml(bad_config))
        missing = "# bare 7-char\n"
        self.assertTrue(MOD.check_docker_yml(missing))


if __name__ == "__main__":
    unittest.main()
