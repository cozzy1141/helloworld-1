# Kaggle queue patience — serial merge & deploy (2026-12-05)

Lane: kaggle-queue-patience-merge-20261205
Explicit remote only: https://github.com/stickland1101/colab-lab.git
Serial guard: MUST NOT push main before SNT-4 merge lane 3404 lands on main.
Hard deadline: 2026-12-06 08:00 CST (budget reset). No Kaggle kernel may be started tonight (budget 20/20).
Do not touch merge/snt4-20261205 or lane 3404 work. Do not change floor.include_leased_pools gate.

## Gate0

- pending fill-in after skeleton push

## Skeleton checkpoint

- feat base: feat/kaggle-queue-patience-20261205 @ c3bd48c1c4053eeb6f80c69077cfc191f2ba650e
- merge-base(feat, main@f5260ef) = f5260efbd1903f04b270558c1686f1f46291bfc4
- current main at skeleton time: f5260efbd1903f04b270558c1686f1f46291bfc4
- merge/snt4-20261205 at skeleton time: 43b315eed0203fb9813f85951494569386a5e419 (not in main)

## Status

- SNT-4 landed head: PENDING
- New main head: PENDING
- Bilateral reconciliation: PENDING
- Directed tests: PENDING
- GH Actions run: PENDING
- Image rev: PENDING
- Controller pid / params readback: PENDING
- register semantics file:line: PENDING
- Old image deletion: PENDING

KAGGLE-QUEUE-PATIENCE-MERGE-PENDING (skeleton, not a final marker)
