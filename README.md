# agent-test

Session 用 GitHub Actions 跑的最小载体（替代 Colab 租约连续启动）。
`workflow_dispatch` 派发 session workflow，envelope artifact 回 bridge。
详见 docs/session-actions.md。凭据只经 Actions secret SESSION_PI_API_KEY。
