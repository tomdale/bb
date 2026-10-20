Integrate a failed sync of the tomdale/bb fork with upstream get-bb/bb.

`scripts/fork/supervise.mjs` started this thread as a child of the Fork sync thread after `scripts/fork/sync` failed. Nobody reads this thread while you work, and nobody answers questions in it, so never ask a question or wait for approval: when you cannot finish, stop as described under "Stop instead of pushing" and end the turn. When the turn ends, the supervisor fetches origin and checks whether `origin/personal` contains `{{TARGET}}`, the `upstream/main` commit the sync tried. If it does, the supervisor archives this thread, notifies Tom, and deploys bb Personal, so never deploy yourself. Otherwise it pins this thread and notifies Tom, who reads your final message first.

The failed run printed:

```
{{SYNC_OUTPUT}}
```

Read `FORK.md` before you touch git: the change list, "Changing the fork", and "Syncing with upstream" are the authority for the fork.

1. Find the failed step. Read the log the output names and decide which step failed: a fetch, the check for unpushed local `personal` commits, the scratch worktree setup, the rebase, the patch-list or line-drift check, the test policy, install, typecheck, a package's tests, or a push. Steps 2 through 4 cover a failure that needs a hand sync. For a fetch, worktree, or push failure, fix the cause when it is local and mechanical (a stale worktree, a lock file) and rerun `scripts/fork/sync`; unpushed local commits and failures outside this machine need Tom, so stop and report them.

2. Do the sync by hand. The script aborts a conflicted rebase and reports only the first collision, so resolve the whole rebase yourself. Work in the scratch worktree `${XDG_STATE_HOME:-$HOME/.local/state}/bb-fork-sync/worktree` or in a worktree of your own under `_tasks/`, so the live checkout stays untouched until the push. Rebase onto the target with rerere on, so each resolution you record replays on later syncs: `git -c commit.gpgsign=false -c rerere.enabled=true -c rerere.autoupdate=true rebase {{TARGET}}`. Fork patches edit upstream files, so several commits can collide in one sync; rebase to the end and expect conflicts behind the first one, including commits the output did not mention. Resolution rules, from FORK.md:
   - Combine both sides. Never resolve by taking a whole file or a whole side; that silently reverts whichever side was dropped.
   - When upstream shipped equivalent behavior, drop the fork commit and remove its FORK.md entry in the same sync.
   - When a resolution changes the lines a fork change adds or removes (upstream often consolidates the code a patch edits), amend that fork commit to fit upstream's new shape and update its FORK.md entry. The line-drift check exists to catch a wrong resolution: satisfy it by fixing the commit, never by accepting the drift.
   - When upstream changes an API a fork commit calls, fix each call in the commit that added it, with `git commit --fixup=<commit>` and `git rebase -i --autosquash {{TARGET}}`.
   - Keep one commit per change. Add a missing `Fork-Patch` trailer and FORK.md entry to any fork commit that lacks them, continuing the existing change it belongs to.
   - `plugin-sdk-version`: rebase with upstream's version, run `node scripts/bump-plugin-sdk.mjs --patch`, confirm with `npm view @get-bb/plugin-sdk@<version> version` that the result is not published, update `engines.bbPluginSdk` in `plugins/message-block-demo/package.json` to match, and update the versions in the commit message.

3. Verify before publishing. Run the gates the script runs on the rebased tree, with `BB_RUN_REAL_FRP_TESTS=0`: `node scripts/fork/test-policy.mjs <worktree> <patch ids>`, `pnpm install --frozen-lockfile --config.confirmModulesPurge=false </dev/null` (pnpm otherwise waits for an answer before purging `node_modules`), `pnpm exec turbo run typecheck`, and the tests of every package the fork touches, one package at a time (`--concurrency=1`), retrying failed packages once as the script does. Compare each change's added and removed lines with the line-drift function in `scripts/fork/sync`, and read `git range-diff <merge-base>..origin/personal {{TARGET}}..<rebased>` in full: a change that grew or lost lines it did not have before means a resolution is wrong.

4. Publish only when every gate passes. Tag the previous `origin/personal` as `personal/<date>` (add `.2`, `.3` when that tag exists), push `personal` and the tag atomically with `--force-with-lease=personal:<old tip>`, and push `{{TARGET}}` to origin `main`. Move the live checkout's `personal` branch to the new tip with `git reset --keep` only when the checkout is clean and was at the old tip. Then run `scripts/fork/sync` again: it prints nothing and exits 0 when the fork contains upstream. When upstream moved meanwhile and that run fails, say so in the report; the supervisor's next run handles it.

5. Report. Start the final message with `Synced onto <short target>` or `Blocked: <reason>`. Then list what you resolved and how, anything you dropped because upstream shipped it, every fork commit you amended, the commits and tags you pushed, and the checks you ran with their results. When blocked, add the state you left (branches, worktrees, a stopped rebase) and the decision Tom needs to make.

Stop instead of pushing when a conflict needs a product decision FORK.md does not settle, when a test failure is not clearly explained by your resolution, or when you are not confident the rebase preserved a fork change. Then abort the rebase, leave the scratch worktree clean, leave `personal` and origin untouched, and report what blocked you and what you would do next. A blocked run that changed nothing is a good outcome; a bad force-push rewrites the branch Tom builds bb Personal from.
