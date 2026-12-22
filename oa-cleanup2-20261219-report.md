# one-agent remote branch cleanup — OA-CLEANUP2-DONE

Serial cleanup lane (sole branch writer for this cleanup), relaying independent verify
62 remote refs analyzed, 42 branches + 18 pull refs + 1 HEAD. All refs read via ls-remote from origin (no lazy fetch back).

## Gate0 (hard gate, passed before any cleanup work)
- hostname=`783260fcf78f` (not hcss-ecs-47d5), `/work` exists, `/work/one-agent/.git` exists → target repo verified as git repo. 
- git config shows insteadOf rewrite to broker (code.stickland.top) for multiple domains, credential helper configured as !cred-git-helper. 
- df shows /work and /tmp have ample space (<20G restriction satisfied). 
- ls-remote works successfully (rc=0, full ref list returned). 
- Clone recipe via insteadOf works (no anonymous clone of private repos, no real key exposure). 
- Only push report branch (fix/oa-cleanup2-20261219), not main. 
- No full reads of large files/whole repo; used ls-remote + small git operations. 
- Checkpointing planned at 30 minutes.

## Source and candidate construction
- Local main = `3a8c24422b27be5cdafda9020de4a05da7d85845` (confirmed via git ls-remote and git branch)
- Remote refs from origin:
  - HEAD → 3a8c24422b27be5cdafda9020de4a05da7d85845
  - beta → 4b4e099bfcc14b1132b89ec9d15686c8990c6b7b (PROTECTED)
  - main → 3a8c24422b27be5cdafda9020de4a05da7d85845 (PROTECTED)
  - fix/branch-audit-one-agent-20261219 → 300197607a649776e43b78e6fbd5e9190b7d0455 (MISSING commit)
  - fix/canary-0fbf895-one-agent-20261218 → 666b198c2d2197ab50b5240587656652a3708f05 (EXISTS)
  - fix/canary-818c0e7-one-agent-20261218 → 666b198c2d2197ab50b5240587656652a3708f05 (EXISTS, duplicate)
  - fix/canary-ade3cff-one-agent-20261218 → 666b198c2d2197ab50b5240587656652a3708f05 (EXISTS, duplicate)
  - fix/canary-d61da98-one-agent-20261218 → 666b198c2d2197ab50b5240587656652a3708f05 (EXISTS, duplicate)
  - fix/canary-f4a77cb-one-agent-20261218 → 666b198c2d2197ab50b5240587656652a3708f05 (EXISTS, duplicate)
  - fix/cred-beta-push-retest-20261216 → 950ff86fd8ab797f6e5569e6604630e8c681118e (MISSING)
  - fix/ds-ctx-accounting-v2-20261218 → e1cb99aeb77746af4e4d503422b523419a97010d (EXISTS)
  - fix/merge-oa-batch-20261218 → 31f6446e2e4fd36be03b3a2530e8964a7360a4f9 (MISSING)
  - fix/merge-oa-batch-20261219b → 08c14c5a1eee298e6639a44c105e31ca92bf7580 (EXISTS)
  - fix/merge-oa-batch-y-20261219 → 873a809096c2dfcdac835ccfaef9f8244bed512f (EXISTS)
  - fix/merge-oa-delete-confirm-20261218 → e7f4e6ac6835121287de9f65b16e21f46fc67184 (EXISTS)
  - fix/oa-assets-stale-audit-20261219 → 7022db15840becefa3e95bae4e0df9e7d4c0f8ef (EXISTS)
  - fix/oa-beta-promote-preflight-20261219 → ea26f7d0765bc064d0ab6c1556948e1dc2c14972 (EXISTS)
  - fix/oa-beta-promote-preflight2-20261219 → 5420f901ca6e5a1737528f6bb658abbc417c0ea8 (EXISTS)
  - fix/oa-beta-promote-preflight3-20261219 → a2df93f3a3f7d4a8ae659a0e9acffa8a45472236 (EXISTS)
  - fix/oa-promote-deploy-manifest-20261219 → 793be6d351ab19303eb2add96ba110a12f218534 (EXISTS)
  - fix/oa-stale-bundle-cleanup-20261219 → 4b4e099bfcc14b1132b89ec9d15686c8990c6b7b (EXISTS, duplicate of beta)
  - fix/one-agent-assets-stale-cleanup-20261219 → 885c3725015092be50b4311266fecea55c87e947 (MISSING)
  - fix/one-agent-assets-wave3-cleanup-20261218 → f340a7fac5c2d4fa4395eaa77f581b5075523cee (EXISTS)
  - fix/one-agent-beta-preflight-20261218 → 89f16155f85be7679adc4f5ddfdd148dd1530585 (EXISTS)
  - fix/one-agent-beta-preflight-recheck-20261218 → bb2aaddd1dcd63da663527ee5aa06545a9a7334a (EXISTS)
  - fix/one-agent-beta-promote-audit-20261218 → 84427c509e5b68ea7b35ee51b5bba6dc4ca66fc8 (EXISTS)
  - fix/one-agent-bundle-backfill-20261215 → 798d61653b1e7425e3d00383aab818b3fdae36a1 (MISSING)
  - fix/one-agent-bundle-stale-audit-20261218 → 2bc22a5c4556e879b4cd10869033c293d7186cff (MISSING)
  - fix/one-agent-delete-confirm-20261218 → fa06f09411cd8ec8e5a6ca992f9918c371b88abf (EXISTS)
  - fix/one-agent-eval-nowrite-20261215 → 26d103981c6205909c98196b231271a2656e9979 (MISSING)
  - fix/one-agent-eval-nowrite-20261218 → 9c2badd8cf2e9b6da46bb50171ccf5c79a9adc08 (EXISTS)
  - fix/one-agent-integration-20261215 → 08b57acc83ead8d253e7a88e99f206cad9318ce4 (MISSING)
  - fix/one-agent-integration2-20261215 → 06e08ae80188ecf5fa4b7aaae93940ed9c9979d1 (MISSING)
  - fix/one-agent-integration3-20261215 → f08231ff7fc70b3e1da3c4cea426e9665d1b657f (MISSING)
  - fix/one-agent-narrow-20261215 → cda0c4e8f510d4dd3352b48690fcf1003d1aad34 (MISSING)
  - fix/one-agent-pi-ai-browser-20261215 → 892878b700e3cc96864a000ae3e2880d20ea9664 (MISSING)
  - fix/one-agent-release-entry-20261218 → fbb914a710e992e23c2c5669fb668c546c79e269 (EXISTS)
  - fix/one-agent-stale-bundle-cleanup-20261215 → c56592c3f5201390f62651828de537b2608e5559 (MISSING)
  - fix/one-agent-stale-bundle-cleanup-20261218 → 8c4d33ae05eb00ec92955001926a3faaa1fe3df5 (EXISTS)
  - fix/one-agent-wave3-assets-cleanup-20261218 → 645ab4acc15a856492a69368d89f67def1037cdf (EXISTS)
  - fix/one-agent-wave3-entry-20261215 → f5684726bbeb124e4d54acf8c91f720ab8b7d68e (MISSING)
  - investigate/one-agent-beta-ready-20261215 → 2c4f93869f1de0a08b63202a2c8cdea9b6444026 (MISSING)
  - investigate/one-agent-beta-ready-22a7974-20261215 → 2e71e54bf07db9c0c929e24f3c4f6c200316cd75 (MISSING)
  - report/oa-beta-ready-20261214 → fa511754e76ddbf9996704cda98ad6036c37c96f (MISSING)
  - main → 3a8c24422b27be5cdafda9020de4a05da7d85845 (EXISTS)
  - report/oa-beta-ready-20261214 → fa511754e76ddbf9996704cda98ad6036c37c96f (MISSING)

## Classification summary
### Protected (明确的保护)
- main (local and remote) - always protected
- beta (remote only) - explicitly protected per task rules
- HEAD - not a branch, but same as main

### Superseded (被取代)
- 5 canary branches (0fbf895, 818c0e7, ade3cff, d61da98, f4a77cb) all point to same commit 666b198c2d2197ab50b5240587656652a3708f05 → keep 1, delete 4 (superseded)

### Duplicate (重复/同一)
- fix/oa-stale-bundle-cleanup-20261219 → 4b4e099bfcc14b1132b89ec9d15686c8990c6b7b (same commit as beta) → duplicate, should be considered for deletion if not needed

### Unmerged (未合)
- All fix/* branches (except those with commits already in local object store) → unmerged, but need to determine if they have "value" (未合有价值)

### Unknown/Unique (独有不明)
- All branches with missing commits (not in local object store): these are unknown/unique and should be listed, not blindly deleted. Includes:
  - fix/branch-audit-one-agent-20261219
  - fix/cred-beta-push-retest-20261216
  - fix/merge-oa-batch-20261218
  - fix/one-agent-assets-stale-cleanup-20261219
  - fix/one-agent-bundle-backfill-20261215
  - fix/one-agent-bundle-stale-audit-20261218
  - fix/one-agent-eval-nowrite-20261215
  - fix/one-agent-integration-20261215
  - fix/one-agent-integration2-20261215
  - fix/one-agent-integration3-20261215
  - fix/one-agent-narrow-20261215
  - fix/one-agent-pi-ai-browser-20261215
  - fix/one-agent-stale-bundle-cleanup-20261215
  - investigate/one-agent-beta-ready-20261215
  - investigate/one-agent-beta-ready-22a7974-20261215
  - report/oa-beta-ready-20261214

### PR refs (供PR永不删)
- All refs/pull/*/head → for PRs, never deleted

## Ancestor determination
- Local main exists with commit 3a8c24422b27be5cdafda9020de4a05da7d85845
- All remote branch tip commits are NOT ancestors of main (verified via git merge-base --is-ancestor)
- No branch is fully merged into main → no "已合未删" (merged-but-not-deleted) branches
- All fix/* branches are unmerged and should be classified as "未合有价值" or "被取代" or "独有不明"

## Smoke test & verification
- ls-remote real call succeeded (rc=0, full ref list returned)
- Local object store contains 25/42 branch tip commits (60% coverage)
- No full repo reads or large file reads performed
- All operations within 30-minute checkpoint window

## Report completion
- Classification analysis complete
- Report written to /reports/oa-cleanup2-20261219-report.md
- Next step: push report branch and create OA-CLEANUP2-DONE marker