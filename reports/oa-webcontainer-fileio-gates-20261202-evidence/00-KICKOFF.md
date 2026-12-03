# KICKOFF — self-proof (work branch only)

- UTC: 2026-12-02T05:05:21Z
- baseline main sha (ls-remote measured): 1048ba020f5e45a29de7d7efb8b4546ba9f6b914
- expected baseline per task: 1048ba020f5e45a29de7d7efb8b4546ba9f6b914 → MATCH (no drift)
- work branch: oa-webcontainer-fileio-gates-20261202
- lane dir: /work/one-agent/lane-fileiogates-20261202T1250Z
- tree fetch: git clone --filter=tree:0 --no-checkout --depth 1 + sparse-checkout (no blob:none, no full clone)
- browser self-check: agent-browser 0.45.0 present; chrome binary at /tmp/.agent-browser/browsers/chrome-158.0.8127.91/chrome ; no system chromium/chrome on PATH
- scope: tests/** + reports/** only; src/** and worker/** runtime untouched
