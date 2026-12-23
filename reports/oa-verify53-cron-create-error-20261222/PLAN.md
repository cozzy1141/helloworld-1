# OA-VERIFY53 · CronPanel create-failure feedback

- Lane: `fix/oa-verify53-20261222` · marker `OA-VERIFY53-DONE`
- Repo: `one-agent` · isolated clone `/work/oa-verify53`
- Baseline: `origin/beta` @ `3c1436c`
- Surface: CronPanel create path (`src/ui/CronPanel.tsx` + real `CronStore`).
  Registered against in-flight verify51/52 (DiffPreview) and settled
  verify50 (TaskPanel): no file/test/report overlap.

## Defect

The create form calls `onCreate(...)` and only handles the fulfilled branch:

```ts
void Promise.resolve(onCreate({...})).then(() => { reset fields });
```

`CronStore.create` throws `CronExpressionError` / `CronValidationError` for an
invalid cron expression, an empty brief, or a read-only store. The rejection is
unhandled: the user gets no feedback, the fields keep the bad value, and the
browser logs an unhandled rejection.

## Failing fixture first

`tests/oa_verify53_cron_create_error_20261222.test.tsx` mounts the real
`CronPanel` with a real `CronStore` (memory persistence), types an invalid cron
plus a brief, submits the form, and asserts:

1. an inline `[data-testid="cron-create-error"]` alert explains the failure;
2. no schedule was created;
3. the brief is preserved so the user can correct the cron;
4. no `unhandledRejection` was emitted.

Red before the fix: no alert, one unhandled rejection.

## Minimal fix

Catch the create rejection in `CronPanel`, keep the last error in state, clear it
on the next submit/success, and render one compact `role="alert"` line. No store
or cron semantics change.
