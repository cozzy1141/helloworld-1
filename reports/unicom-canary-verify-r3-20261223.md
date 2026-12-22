# Lane report: unicom canary verify r3 (2026-12-23)

- Lane: `fix/unicom-canary-verify-r3-20261223`
- Marker: `UNICOM-CANARY-VERIFY-R3-DONE`
- Repo: `colab-lab` (only this `fix/` branch pushed; never `main`/`beta`)
- Isolated checkout: `/work/colab-unicomr3` (cloned through the credential broker)
- Session temp: `/tmp/unicom-r3-30d35d0a`
- Base: `7fd7cee` (`main` at lane start)
- Real target `unicom-win` / resident `:8150` / routing shadow `:8127`:
  **UNKNOWN / not reachable from this lease**. No PASS is claimed.

## Gate0 (positive checks, before any write)

```text
$ hostname
07b3821ddae3
$ ls -ld /work
drwxr-xr-x 14 root root 4096 Dec 22 22:08 /work
$ git -C /work/colab-lab rev-parse --show-toplevel
/work/colab-lab
$ git -C /work/colab-lab remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (push)
$ git -C /work/colab-lab config --get-regexp 'url\..*\.insteadof'
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ df -h /work | tail -1
overlay  108G  1.9G  106G   2% /
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git /work/colab-unicomr3
Cloning into '/work/colab-unicomr3'...
CLONE_RC=0
```

`/work` exists, `/work/colab-lab` is a real git checkout, origin is rewritten to
the `code.stickland.top` broker, and free disk is 106 GiB (>= 20 GiB).
**GATE0-OK.** The 12-hex hostname is only a hint, not sandbox proof; the positive
checks above are the evidence used.

## Status

WIP checkpoint. Findings and smoke sections are being filled in; see the final
commit of this branch for the complete report.
