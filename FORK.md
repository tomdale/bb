# tomdale/bb fork

This repository is a personal fork of [get-bb/bb](https://github.com/get-bb/bb).
The `personal` branch holds the fork: the current `upstream/main`, then the
commit that adds this file, then one commit per change listed under
[Changes](#changes), in that order.
Every sync rebases that list onto the latest `upstream/main`, so
`git log upstream/main..personal` always shows the whole fork.

`personal` is the default branch on GitHub. `main` is an exact copy of
`upstream/main` and never carries fork commits; branches meant for upstream
pull requests start from it.

Build and deploy bb Personal from a checkout of `personal`.

## Changes

Each commit carries a `Fork-Patch: <id>` trailer that matches an entry below.
"Upstream files" lists the files the change edits but does not own; those are
where sync conflicts happen. Changes that only add files rarely conflict.

### desktop-profiles

Adds the Personal and Lab macOS build profiles, selected at build time with
`BB_DESKTOP_BUILD_PROFILE`. Personal (`com.tomdale.bb.personal`) runs against
the normal `~/.bb` runtime. Lab (`com.tomdale.bb.lab`) runs an isolated runtime
in `~/.bb-lab` on ports 38890 and 38891. Neither profile checks for or installs
upstream desktop updates. The user-facing description is in
`docs/configuration.md` under "Private Desktop Builds".

- Upstream status: fork-only.
- Owned files: `apps/desktop/scripts/desktop-build-profiles.*`,
  `desktop-profile-paths.*`, `lab-runtime-config.*`,
  `smoke-owned-lab-runtime.mjs`, `apps/desktop/src/desktop-build-profile.ts`,
  the `icon-personal.*` and `icon-lab.*` assets, and their tests.
- Upstream files: `apps/desktop/src/main.ts`,
  `apps/desktop/scripts/{build,run-electron-builder,run-packaged-app,smoke-packaged-app}.mjs`,
  `apps/desktop/src/desktop-update-provider.ts`, `apps/desktop/package.json`,
  `apps/desktop/README.md`, `turbo.json`, `docs/configuration.md`,
  `packages/templates/src/templates/bb-guide-overview.md`, and two desktop
  tests.
- Must not delete upstream code. In particular, upstream's Windows packaging
  and `desktop-release-channel.*` stay unmodified.
- Check: `pnpm exec turbo run typecheck test --filter=@bb/desktop`. On macOS,
  also run `pnpm exec turbo run package:personal --filter=@bb/desktop` and then
  `pnpm exec turbo run smoke:packaged:personal --filter=@bb/desktop`.

### personal-deploy

Adds `pnpm --filter @bb/desktop run deploy:personal`. It rebuilds and smokes
Personal, waits until no thread is busy (at most 20 minutes, then it goes
ahead and interrupts the threads still running), then replaces and relaunches
`/Applications/bb Personal.app`. If the new build does not come up, it rolls
back to the previous bundle. With `--warn-minutes <n>`, the deploy sends a
push notification when the wait runs out and forces the restart `n` minutes
later. A `hold` file created in the deploy state directory before then makes
it wait for an idle moment for up to 12 hours instead, and then end as
`postponed`. Depends on desktop-profiles.

- Upstream status: fork-only.
- Owned files: `apps/desktop/scripts/deploy-personal-app.mjs`,
  `apps/desktop/scripts/personal-app-deploy.*`, and their test.
- Upstream files: `apps/desktop/package.json`, `apps/desktop/README.md`,
  `docs/configuration.md`.
- Check: `pnpm exec turbo run test --filter=@bb/desktop`, then
  `pnpm --filter @bb/desktop run deploy:personal --dry-run`.

### local-test-fixes

Makes the workspace test suite pass on macOS when Git commit signing is enabled
globally. It disables signing in the temporary repositories tests create.

- Upstream status: candidate. Nothing here depends on the fork; send it upstream
  and drop it once it lands.
- Upstream files: test files in `apps/server`,
  `plugins/environment-git-worktree`, and `tests/integration`, including the
  shared repository helper `tests/integration/helpers/seed.ts`.
- Check: `pnpm exec turbo run test --filter=@bb/server --filter=bb-plugin-environment-git-worktree --filter=@bb/integration-tests`.

### fork-sync

Adds `scripts/fork/sync`, which performs the sync described below, and the
supervisor that runs it every morning. A bb script automation runs
`scripts/fork/automation` from the `personal` checkout; that command starts
`scripts/fork/supervise.mjs` in its own session and returns, because a sync
with verification outlasts the automation's 15-minute limit. The supervisor:

1. Runs `scripts/fork/sync`.
2. When the sync fails, starts an integration thread from
   `scripts/fork/prompts/integration.md` as a child of the Fork sync thread,
   waits for it, and checks that `origin/personal` then contains the
   `upstream/main` commit the sync tried. It archives a successful thread and
   sends a push notification; a thread that is blocked, asks a question, fails,
   or runs past four hours is retitled `Fork sync blocked: …`, pinned, and
   announced with a push notification. While such a thread is open, the
   supervisor starts no new integration thread.
3. Once `origin/personal` contains upstream, deploys it with
   `deploy-personal-app.mjs --wait-timeout 120 --warn-minutes 5` from the
   scratch worktree, unless `last-deploy.json` already records a successful
   deploy of that commit. When a deploy fails or rolls back, the supervisor
   starts a pinned diagnosis thread from `scripts/fork/prompts/deploy.md`.

After a successful sync or deploy, the supervisor archives the finished
threads that stage started on earlier runs. The Fork sync thread, started once
from `scripts/fork/prompts/home.md`, is the parent of every thread the
supervisor starts, and its agent creates the deploy hold file when Tom asks to
postpone a restart. The supervisor archives it at the end of a run when no
child thread is open, and unarchives it before starting a child; the deploy
unarchives it before sending its warning. The automation's script variables give the bb project, the
environment for children, and the Fork sync thread as
`BB_FORK_SYNC_PROJECT`, `BB_FORK_SYNC_ENVIRONMENT`, and
`BB_FORK_SYNC_PARENT_THREAD`. Logs and `children.json` live in
`${XDG_STATE_HOME:-~/.local/state}/bb-fork-sync/`. Depends on personal-deploy.

- Upstream status: fork-only.
- Owned files: `scripts/fork/{sync,automation,supervise.mjs,supervise.test.mjs}`
  and `scripts/fork/prompts/`.
- Check: `node --test scripts/fork/supervise.test.mjs`, `bash -n
  scripts/fork/automation`, and `scripts/fork/sync --onto <ref> --no-verify`
  against a test commit on top of `upstream/main`.

### fork-test-safety

Fork sync refuses to verify a tree containing the FRP client or Connect Next
packages unless the rebased fork includes the `real-frp-tests` safety patch.
Upstream no longer ships those packages, so the guard fires only if they
return; restore `real-frp-tests` from the `personal/2026-11-19` tag in that
case. The preceding patch-list and line-drift checks must pass first.
Verification always sets `BB_RUN_REAL_FRP_TESTS=0`.

- Upstream status: fork-only.
- Owned files: `scripts/fork/test-policy.mjs` and its test.
- Upstream files: `scripts/fork/sync`.
- Check: `node --test scripts/fork/test-policy.test.mjs` and
  `bash -n scripts/fork/sync`.

### acp-steer-message-break

When a queued steer continues a running ACP turn, the shared ACP bridge marks
the prompt boundary even when the agent finished the steered-away prompt
before it saw the cancel request. Upstream marks it only when that prompt
stops as cancelled, so in that race the last text of the steered-away prompt
and the next reply run together in one message (`…must satisfy.:::reply{…}`),
and a reply block that should start on its own line does not render.
Upstream's translator closes the open assistant, reasoning, and tool items at
the boundary. Plugins that bundle the published SDK's bridge, such as fx, get
this only once they build against an SDK that includes it.

- Upstream status: candidate.
- Upstream files: `packages/provider-bridge-acp/src/bridge/bridge.ts` and its
  test.
- Check: `pnpm exec turbo run typecheck lint test --filter=@bb/provider-bridge-acp`.

### copy-thread-link-shortcut

Adds `thread.copyLink` (Copy link to thread) with `Mod+L` on desktop and
web. It runs the existing Copy link action for the focused thread, including
archived threads, when the thread has focus (while `Mod+L` continues to focus
the location bar when the embedded browser has focus), and appears in the
command palette and Keyboard settings. Keyboard shortcut settings evaluates
context overlap so disjoint scopes do not produce false conflicts, and
offers a "Keep both" option when assigning shortcuts that layer across scopes.
The existing CLI and SDK keyboard settings APIs can rebind or disable it.

- Upstream status: candidate.
- Upstream files: `packages/domain/src/app-keybindings.ts`,
  `apps/server/src/services/system/app-keybindings.ts` and its system test;
  `apps/app/src/lib/app-command-metadata.ts`,
  `apps/app/src/lib/keyboard-shortcut-settings.ts`,
  `apps/app/src/lib/plugin-command-keybindings.ts`,
  `apps/app/src/components/settings/KeyboardSettingsSection.tsx` and its test,
  `apps/app/src/views/thread-detail/PaneThreadActionCommandHandler.tsx` and
  `ThreadCommandHandlers.test.tsx`; `docs/configuration.md`;
  `packages/templates/src/templates/bb-guide-customization.md`.
- Check: `pnpm exec turbo run lint typecheck --filter=@bb/app --filter=@bb/server --filter=@bb/domain`,
  `pnpm exec turbo run test --filter=@bb/app -- src/views/thread-detail/ThreadCommandHandlers.test.tsx src/components/thread/ThreadActionsMenu.test.tsx src/lib/keyboard-shortcut-settings.test.ts src/components/settings/KeyboardSettingsSection.test.tsx src/lib/command-palette/palette-app-commands.test.ts src/lib/plugin-command-keybindings.test.ts`,
  and `pnpm exec turbo run test --filter=@bb/server -- test/system/app-keybindings.test.ts`.

### thread-measurement-batching

The follow-up composer rereads its stack's height when a new `stack` prop
commits only if the stack's DOM changed since the last read, so a new prop
that renders the same DOM forces no layout. Later size changes arrive through
the shared resize observer as border-box entries. Timeline rows and message
overflow need no fork change: upstream measures them in the shared resize
observer's batch before paint.

- Upstream status: candidate.
- Upstream files: `apps/app/src/components/promptbox/FollowUpPromptBox.tsx`
  and its test.
- Check: `pnpm exec turbo run lint typecheck build --filter=@bb/app` and
  `pnpm exec turbo run test --filter=@bb/app -- src/components/promptbox/FollowUpPromptBox.test.tsx`.

### source-code-cache-key

`BbSourceCode` derives its default `@pierre/diffs` cache key from both `path`
and `hashSourceContents(content)` when `cacheKey` is omitted, and
`FilePreviewCode` forwards `file.cacheKey` without falling back to the bare
filename `file.name`. This avoids `WorkerPoolManager.fileCache` collisions
(stale lines or `FileRenderer.processFileResult: Line doesnt exist`) when
callers such as `experimental_SourceCode` or `SkillDetailView` render multiple
snippets sharing a path or basename. `BbSourceCode`'s target-line effect also
depends on `renderedFileMountKey` so remounting a capped preview after a
tail-only edit reapplies `data-bb-source-code-target-line`.

- Upstream status: candidate (get-bb/bb#8591, get-bb/bb#8593). Drop once
  upstream merges #8593.
- Owned files: `apps/app/src/components/code/BbSourceCode.test.tsx`.
- Upstream files: `apps/app/src/components/code/BbSourceCode.tsx`,
  `apps/app/src/components/secondary-panel/FilePreview.tsx`,
  `apps/app/src/components/secondary-panel/FilePreview.test.tsx`.
- Check: `pnpm exec turbo run lint typecheck build --filter=@bb/app` and
  `pnpm exec turbo run test --filter=@bb/app -- src/components/code/ src/components/secondary-panel/FilePreview.test.tsx`.

## Syncing with upstream

`scripts/fork/sync` runs the whole sync. It prints nothing when
`origin/personal` already contains `upstream/main`, whatever local `personal`
holds. When a sync is due and local `personal` has commits that are not on
`origin/personal`, it fails without changing anything. Otherwise it:

1. Rebases `origin/personal` onto `upstream/main` in a scratch worktree under
   `${XDG_STATE_HOME:-~/.local/state}/bb-fork-sync/`, replaying recorded
   conflict resolutions with rerere. The rebased commits are not signed.
2. Fails if the list of `Fork-Patch` changes changed, or if any change now adds
   or removes different lines than before.
3. Runs `pnpm install --frozen-lockfile`, the workspace typecheck, and the tests
   of every package the fork touches, one package at a time, with real FRP
   tests disabled, retrying failed packages once.
4. Tags the previous `personal` as `personal/<date>`, force-pushes `personal`
   and the tag, and sets `origin/main` to `upstream/main`.
5. Moves the local `personal` and `main` branches. A checkout of `personal` is
   reset to the new commits only when it is clean and was at the previous tip.

When it fails, nothing is pushed, and it prints the reason and a log path. To
sync by hand:

```sh
git fetch upstream
git tag personal/$(date +%Y-%m-%d) personal
git rebase upstream/main personal
git range-diff personal/$(date +%Y-%m-%d)...personal
pnpm install --frozen-lockfile
pnpm exec turbo run typecheck test
git push --force-with-lease origin personal personal/$(date +%Y-%m-%d)
git push origin upstream/main:main
```

The tag records the previous state, so a bad sync can be reset to it. Read the
`range-diff` output before pushing: a change that grew or lost lines it did not
have before means a conflict was resolved wrongly. Conflicts resolved by hand
are recorded by rerere, so the next automated sync replays them.

When resolving a conflict, combine both sides. Never resolve by taking a whole
file from one side, because that silently reverts whichever side was dropped.
If upstream has shipped equivalent behavior, drop the fork commit and update
this file in the same sync.

## Changing the fork

- Start new fork work from `personal`, and work meant for upstream from
  `main`.
- Keep one commit per change. Amend a change with `git commit --fixup=<commit>`
  and `git rebase -i --autosquash upstream/main`, and add the change's
  `Fork-Patch` trailer to any new commit.
- To undo a change, drop or edit its commit. Do not add revert commits.
- Put new behavior in new files, and keep edits to upstream files to the
  smallest call or import needed to reach it.
- Add, update, or remove the matching entry in this file in the same commit.
