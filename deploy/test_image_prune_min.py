#!/usr/bin/python3
"""Fail-first fixture for image-prune-min (stdlib unittest).

7 versions of a registry-qualified repo -> keep live+prev (2), other 5 are
candidates with their exited/created/dead containers; bridge.keep=true and
running images/containers are never deleted; dry-run is the default and
reclaimed_bytes is reported.
"""
import importlib.util
import json
import os
import shutil
import stat
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = "ghcr.io/stickland1101/bridge-control"


def load(name, fname):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, fname))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


MOD = load("image_retention_min", "image-retention.py")


def images():
    # v7 live (newest) .. v1 oldest; sizes 700..100
    out = []
    for v in range(7, 0, -1):
        out.append({"id": "sha256:v%d" % v, "repo": REPO,
                    "tags": ["%s:sha-v%d" % (REPO, v)],
                    "created_at": "2026-12-%02dT00:00:00Z" % (10 + v),
                    "size_bytes": v * 100})
    out.append({"id": "sha256:keepold", "repo": REPO,
                "tags": ["%s:sha-keep" % REPO],
                "created_at": "2026-12-01T00:00:00Z", "size_bytes": 9999,
                "labels": {"bridge.keep": "true"}})
    return out


CONTAINERS = [
    {"id": "c-exited-v5", "image_id": "sha256:v5", "state": "exited"},
    {"id": "c-created-v4", "image_id": "sha256:v4", "state": "created"},
    {"id": "c-dead-v3", "image_id": "sha256:v3", "state": "dead"},
    {"id": "c-running-v7", "image_id": "sha256:v7", "state": "running"},
    {"id": "c-exited-keep", "image_id": "sha256:keepold", "state": "exited",
     "labels": {"bridge.keep": "true"}},
    {"id": "c-paused-v2", "image_id": "sha256:v2", "state": "paused"},
]


class ImagePruneMinTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="image-prune-min-")
        self.old_env = {k: os.environ.get(k) for k in (
            MOD.ENV_DISABLED, MOD.ENV_PREFIX, MOD.ENV_KEEP, "PATH")}
        for k in (MOD.ENV_DISABLED, MOD.ENV_PREFIX, MOD.ENV_KEEP):
            os.environ.pop(k, None)

    def tearDown(self):
        for k, v in self.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_dry_run_seven_versions_keep_live_plus_one(self):
        doc = {"schema": "bridge-image-inventory/v1",
               "running_images": ["sha256:v7"],
               "images": images(), "containers": CONTAINERS}
        inv = os.path.join(self.tmp, "inventory.json")
        with open(inv, "w", encoding="utf-8") as fh:
            json.dump(doc, fh)
        lines = []
        rc = MOD.main(["--inventory", inv], out=lines.append)
        text = "\n".join(lines)
        self.assertEqual(rc, 0, text)
        self.assertIn("keep-live image=sha256:v7", text)
        self.assertIn("keep-rollback image=sha256:v6", text)
        self.assertIn("keep-label image=sha256:keepold", text)
        for v in (5, 4, 3, 1):
            self.assertIn("would-delete image=sha256:v%d" % v, text)
        # paused container protects v2 (non-dead state, fail-safe)
        self.assertIn("keep-container image=sha256:v2", text)
        self.assertNotIn("would-delete image=sha256:v2", text)
        self.assertNotIn("would-delete image=sha256:v7", text)
        self.assertNotIn("would-delete image=sha256:v6", text)
        self.assertNotIn("would-delete image=sha256:keepold", text)
        for cid in ("c-exited-v5", "c-created-v4", "c-dead-v3"):
            self.assertIn("would-delete-container container=%s" % cid, text)
        self.assertNotIn("would-delete-container container=c-running-v7", text)
        self.assertNotIn("would-delete-container container=c-exited-keep", text)
        self.assertNotIn("would-delete-container container=c-paused-v2", text)
        # candidates v5,v4,v3,v1 sizes 500+400+300+100 (v2 paused-protected)
        self.assertIn("mode=dry-run", text)
        self.assertIn("candidates=4", text)
        self.assertIn("container_candidates=3", text)
        self.assertIn("kept_label=1", text)
        self.assertIn("reclaimed_bytes=1300", text)
        self.assertIn("deleted=0", text)
        self.assertIn("keep_rollbacks=1", text)

    def test_apply_fake_docker_containers_before_images(self):
        bindir = os.path.join(self.tmp, "bin")
        os.makedirs(bindir)
        log = os.path.join(self.tmp, "docker.log")
        recs = []
        for v in range(7, 0, -1):
            recs.append({"Id": "sha256:v%d" % v,
                         "RepoTags": ["%s:sha-v%d" % (REPO, v)],
                         "Created": "2026-12-%02dT00:00:00Z" % (10 + v),
                         "Size": v * 100, "Config": {"Labels": {}}})
        recs.append({"Id": "sha256:keepold",
                     "RepoTags": ["%s:sha-keep" % REPO],
                     "Created": "2026-12-01T00:00:00Z", "Size": 9999,
                     "Config": {"Labels": {"bridge.keep": "true"}}})
        # stopped containers per candidate image; c-keepc carries keep label
        stopped = {"sha256:v5": [("c-exited-v5", "exited", "")],
                   "sha256:v4": [("c-created-v4", "created", "")],
                   "sha256:v3": [("c-dead-v3", "dead", ""),
                                 ("c-keepc", "exited", "true")]}
        fake = os.path.join(bindir, "docker")
        script = """#!/usr/bin/python3
import json, sys
log, recs, stopped = %r, %r, %r
args = sys.argv[1:]
with open(log, "a") as fh:
    fh.write(" ".join(args) + "\\n")
if args[:3] == ["image", "ls", "-q"]:
    print("\\n".join(r["Id"] for r in recs))
elif args[:2] == ["image", "inspect"]:
    print(json.dumps([r for r in recs if r["Id"] in args[2:]]))
elif args[:2] == ["ps", "-q"]:
    print("c-running-v7")
elif args[:2] == ["inspect", "--format"] and "c-running-v7" in args:
    print("sha256:v7")
elif args[:2] == ["ps", "-aq"]:
    anc = [a.split("=", 1)[1] for a in args if a.startswith("ancestor=")][0]
    st = [a.split("=", 1)[1] for a in args if a.startswith("status=")][0]
    for cid, status, keep in stopped.get(anc, []):
        if status == st:
            print(cid)
elif args[:2] == ["inspect", "--format"]:
    by_cid = {c[0]: (img, c) for img, cs in stopped.items() for c in cs}
    for cid in args[3:]:
        img, c = by_cid[cid]
        print(cid, img, c[1], c[2])
elif args[:1] == ["rm"] or args[:2] == ["image", "rm"]:
    pass
else:
    print("unexpected " + repr(args), file=sys.stderr); sys.exit(2)
""" % (log, recs, stopped)
        with open(fake, "w", encoding="utf-8") as fh:
            fh.write(script)
        os.chmod(fake, os.stat(fake).st_mode | stat.S_IXUSR)
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        lines = []
        rc = MOD.main(["--apply"], out=lines.append)
        text = "\n".join(lines)
        self.assertEqual(rc, 0, text)
        with open(log, encoding="utf-8") as fh:
            calls = fh.read().splitlines()
        rm_calls = [c for c in calls if c.startswith("rm ")
                    or c.startswith("image rm ")]
        # each candidate's stopped containers removed before its image
        self.assertLess(rm_calls.index("rm c-exited-v5"),
                        rm_calls.index("image rm sha256:v5"))
        self.assertLess(rm_calls.index("rm c-created-v4"),
                        rm_calls.index("image rm sha256:v4"))
        self.assertLess(rm_calls.index("rm c-dead-v3"),
                        rm_calls.index("image rm sha256:v3"))
        for v in (5, 4, 3, 2, 1):
            self.assertIn("image rm sha256:v%d" % v, rm_calls)
        for protected in ("image rm sha256:v7", "image rm sha256:v6",
                          "image rm sha256:keepold", "rm c-keepc",
                          "rm c-running-v7"):
            self.assertNotIn(protected, rm_calls)
        self.assertIn("deleted=5", text)
        self.assertIn("reclaimed_bytes=1500", text)
        self.assertIn("containers_removed=3", text)

    def test_deploy_cleanup_keep_one_not_clamped_to_two(self):
        cleanup = load("deploy_cleanup_min", "deploy-cleanup.py")
        doc = {"running_images": ["sha256:v7"], "images": images(),
               "containers": CONTAINERS}
        inv = os.path.join(self.tmp, "inventory.json")
        with open(inv, "w", encoding="utf-8") as fh:
            json.dump(doc, fh)
        args = types.SimpleNamespace(status="PASS", keep_rollbacks="1",
                                     inventory=inv, repo_prefix="bridge-")
        lines = []
        res = cleanup._cleanup_images(args, False, lines.append)
        self.assertEqual(res["kept_rollbacks"], 1, res)
        self.assertEqual(res["candidates"], 4, res)
        self.assertEqual(res["reclaimed_bytes"], 1300, res)

    def test_plan_json_adapter_frozen_interface(self):
        doc = {"schema": "bridge-image-prune-inventory/v1", "dry_run": True,
               "running_images": ["sha256:v7"], "live_images": ["sha256:v7"],
               "images": [{"id": "sha256:v%d" % v, "repo": REPO,
                           "created_ts": v * 100, "unique_bytes": 100}
                          for v in range(1, 8)],
               "containers": [
                   {"id": "c-v5", "image_id": "sha256:v5", "state": "exited"},
                   {"id": "c-keep", "image_id": "sha256:v6", "state": "exited"}]}
        plan = MOD.plan_json(doc)
        self.assertEqual(plan["schema"], "bridge-image-prune-plan/v1")
        self.assertEqual(plan["keep"], ["sha256:v6", "sha256:v7"])
        self.assertEqual(plan["candidates"],
                         ["sha256:v%d" % v for v in range(1, 6)])
        self.assertEqual(plan["reclaimed_bytes"], 500)
        self.assertEqual(plan["unknown_size_candidates"], [])
        self.assertEqual(plan["deleted"], 0)
        self.assertEqual(plan["keep_rollbacks"], 1)
        self.assertEqual(plan["decisions"]["sha256:v7"], "keep-live")
        kinds = [(a["kind"], a["id"]) for a in plan["actions"]]
        self.assertLess(kinds.index(("container", "c-v5")),
                        kinds.index(("image", "sha256:v5")))
        self.assertNotIn(("container", "c-keep"), kinds)
        # unknown live -> zero candidates; missing size -> unknown list
        doc2 = dict(doc, running_images=[], live_images=[])
        self.assertEqual(MOD.plan_json(doc2)["candidates"], [])
        doc3 = json.loads(json.dumps(doc))
        del doc3["images"][0]["unique_bytes"]
        plan3 = MOD.plan_json(doc3)
        self.assertEqual(plan3["unknown_size_candidates"], ["sha256:v1"])
        self.assertEqual(plan3["reclaimed_bytes"], 400)

    def test_policy_keep_rollbacks_one(self):
        with open(os.path.join(HERE, "disk-retention-policy.json"),
                  encoding="utf-8") as fh:
            policy = json.load(fh)
        self.assertEqual(policy["docker"]["keep_rollbacks"], 1)
        self.assertEqual(
            policy["protection"]["rollback_images"]["keep_rollbacks"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
