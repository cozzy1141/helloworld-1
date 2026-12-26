"""CLI skeleton. Tokens are written to 0600 files, never printed."""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile

from .client import BrokerClient
from .crane import cleanup_docker_config, write_docker_config


def _write_secret_file(path, content):
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".secret-")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(content)
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _mock_demo(out) -> int:
    """Fail-closed: demo exchange is acceptance-only, not in payload (C5)."""
    print("mock-demo unavailable in production payload (C5)", file=sys.stderr)
    return 2


def main(argv=None, transport=None, env=None, out=None, clock=None) -> int:
    env = os.environ if env is None else env
    parser = argparse.ArgumentParser(prog="broker-token")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("mock-demo")
    p = sub.add_parser("mint-registry")
    p.add_argument("--broker-url", required=True)
    p.add_argument("--package", required=True)
    p.add_argument("--actions", default="pull,push")
    p.add_argument("--docker-config-dir",
                   help="write crane config.json (registrytoken) here")
    p.add_argument("--out", help="write raw token to this 0600 file")
    p = sub.add_parser("revoke")
    p.add_argument("--broker-url", required=True)
    p.add_argument("--jti", default="")
    p.add_argument("--session", action="store_true")
    args = parser.parse_args(argv)

    if args.cmd == "mock-demo":
        return _mock_demo(out or sys.stdout)

    capability = env.get("BRIDGE_BUILD_CAPABILITY", "")
    if not capability:
        print("BRIDGE_BUILD_CAPABILITY not set", file=sys.stderr)
        return 2
    client = BrokerClient(args.broker_url, capability, transport=transport,
                          **({"clock": clock} if clock else {}))
    if args.cmd == "mint-registry":
        token = client.mint_registry_token(
            args.package, tuple(args.actions.split(",")))
        if args.docker_config_dir:
            write_docker_config(args.docker_config_dir, "ghcr.io", token)
        if args.out:
            _write_secret_file(args.out, token.token + "\n")
        print(f"scope={token.scope} jti={token.jti} "
              f"expires_at={token.expires_at:.0f} (token not printed)")
        return 0
    if args.cmd == "revoke":
        result = client.revoke(jti=args.jti, session=args.session)
        print(json.dumps(result))
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
