Diagnose why bb Personal's deploy of fork commit `{{COMMIT}}` failed.

`scripts/fork/supervise.mjs` started this thread as a child of the Fork sync thread after the deploy ended with status `{{DEPLOY_STATUS}}`: {{DEPLOY_MESSAGE}}. The supervisor has already pinned this thread and notified Tom. It deploys from the scratch worktree `${XDG_STATE_HOME:-$HOME/.local/state}/bb-fork-sync/worktree` by running `node apps/desktop/scripts/deploy-personal-app.mjs`; `apps/desktop/README.md` and the "Private Desktop Builds" section of `docs/configuration.md` describe the deploy. The restarter's log is `{{DEPLOY_LOG}}`, the latest outcome is `${XDG_STATE_HOME:-$HOME/.local/state}/bb-personal-deploy/last-deploy.json`, and the supervisor logs are `${XDG_STATE_HOME:-$HOME/.local/state}/bb-fork-sync/supervisor-*.log`.

The deploy step printed:

```
{{DEPLOY_OUTPUT}}
```

Find which step failed (install, build, smoke, the bundle swap, or the relaunch and rollback) and why, from the logs and by rerunning the failed build or smoke step in the scratch worktree. Leave bb Personal running: never run the deploy, `--restart-only`, or anything else that quits or replaces `/Applications/bb Personal.app`, because a restart interrupts every running thread and Tom decides when that happens. When the cause is a defect in the fork, prepare the fix in a worktree under `_tasks/` as FORK.md's "Changing the fork" describes and verify it there, but leave pushing to Tom.

Nobody answers questions in this thread until Tom reads it, so never wait for an answer. Start the final message with `Deploy failed: <cause>`, then give the steps you checked and what each showed, the fix you propose or prepared, and the command that redeploys once it is in place: `pnpm --filter @bb/desktop run deploy:personal`.
