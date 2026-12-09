# ms-mount-probe merge lane report 20261210

## Section 1 Gate0 skeleton checkpoint

- hostname: 001f05d4615e
- pwd: /tmp
- remote (explicit): https://github.com/stickland1101/colab-lab.git
- premise main expected: f0d20d6e662ac75fbfe1b98a32580b1ed5adf309
- premise main ls-remote: f0d20d6e662ac75fbfe1b98a32580b1ed5adf309 refs/heads/main
- candidate expected: ec482dd (fix/ms-mount-probe-20261210)
- candidate ls-remote: ec482dd6c94a1d7c6fa4940d400b5755cc6e8e36 refs/heads/fix/ms-mount-probe-20261210
- Gate0 credstage: mkdir -p ~/.config/git; cp /work/credstage/* ~/.config/git/;
  chmod 600 ~/.config/git/credentials
- Gate0 ls-remote HEAD rc=0: f0d20d6e662ac75fbfe1b98a32580b1ed5adf309 HEAD
- merge branch: merge/ms-mount-probe-20261210 from premise f0d20d6
- step6 prerequisite (given): verify df2d8e66 PASS; V3 premise 26F/merged 25F
  symdiff unique premise-only flake same-blob falsified; V4 merge-tree rc0;
  candidate targeted 96/86 green
- plan: M1 merge candidate to premise; M2 bilateral full premise vs merged
  detached+polling, classify script-error vs test-failure, symdiff verbatim;
  M3 fast-forward main (no force); M4 this report in chunks <=40 lines/push
- status at skeleton: IN PROGRESS (M1 pending)
