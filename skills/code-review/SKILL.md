---
name: code-review
version: 1.0.0
description: 审查一段代码或一个 diff，按严重度列出问题并给出可落地的最小修复建议
tags: [review, quality, diff]
---

# Code Review Skill

When this skill is applied, follow this procedure exactly.

## 1. Establish the target
- Restate in one sentence what the code under review is supposed to do.
- Identify the changed surface (changed functions/files). Do not review unchanged code.

## 2. Collect findings
Scan for, in priority order:
1. **Correctness** — off-by-one, wrong operator/方向, missing `await`, wrong import, mutation of shared state.
2. **Errors** — unhandled rejection, swallowed exceptions, missing boundary validation at system edges.
3. **Security** — injection (shell/SQL/XSS), unsanitized paths, leaking secrets.
4. **Perf/alloc** — accidental O(n^2), repeated work in loops.
5. **Style** — only if it obscures meaning.

## 3. Classify and report
Output a section per severity, each finding as:
```
[SEVERITY] path:line — <what is wrong>
  why: <consequence>
  fix: <smallest correct change>
```
Severities: `BLOCKER` (wrong result / crash / vuln), `MAJOR` (likely bug or bad edge), `MINOR`, `NIT`.

## 4. Rules
- Prefer the smallest correct change; never rewrite a whole file to fix one line.
- If you are unsure, say `UNVERIFIED` rather than guessing.
- End with `## Suggested tests` — list the cases that would have caught each BLOCKER/MAJOR.