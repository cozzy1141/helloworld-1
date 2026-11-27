---
name: write-tests
version: 1.0.0
description: 为先实现的功能补齐失败优先（red→green）测试，覆盖正常路径、边界与异常
tags: [testing, tdd, quality]
---

# Write Tests Skill

When this skill is applied, follow this procedure exactly.

## 1. State the behavior
Write one sentence: `<function> should <behavior> when <condition>`.
If you cannot state it, the requirement is ambiguous — stop and say so.

## 2. Use the existing runner
- Detect the test runner already configured (e.g. `node:test`, `vitest`). Do **not** add a new dependency.
- Put tests next to the code or under the project's `tests/` directory, matching convention.

## 3. Cover the matrix
Write cases in this order, each failing before the implementation:
1. **Happy path** — one representative input/output, asserted with a concrete value.
2. **Boundaries** — empty, one, off-by-one at the edge, upper bound.
3. **Error path** — invalid input throws / rejects with a specific error.
4. **Regression** — one case pinned to a bug that existed this session.

Prefer table-driven cases. Assert concrete values; never snapshot large blobs.

## 4. Rules
- Tests must fail for the *right reason* before the fix; a test that passes immediately is suspect.
- One logical assertion per test unless a table is clearer.
- Do not mock what you can call directly; only stub true system boundaries (time, fs, network).

## 5. Output
```
test('<behavior> when <condition>', () => {
  assert.equal(actual, expected)
})
```
End with: how to run (`<runner cmd>`) and the expected red→green transition.