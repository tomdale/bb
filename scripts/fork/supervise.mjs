import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FINISHED_STATUSES = new Set(["idle", "error"]);
const THREAD_POLL_MS = 30_000;
const THREAD_START_GRACE_MS = 5 * 60_000;
const INTEGRATION_TIMEOUT_MS = 4 * 60 * 60_000;
const DEPLOY_POLL_MS = 30_000;
const DEPLOY_TIMEOUT_MS = 16 * 60 * 60_000;
const DEPLOY_WAIT_TIMEOUT_MINUTES = 120;
const DEPLOY_WARN_MINUTES = 5;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(scriptDir, "..", "..");

export function readSupervisorConfig(env = process.env, homeDir = homedir()) {
  const project = env.BB_FORK_SYNC_PROJECT?.trim();
  const environment = env.BB_FORK_SYNC_ENVIRONMENT?.trim();
  if (!project || !environment) {
    throw new Error(
      "BB_FORK_SYNC_PROJECT and BB_FORK_SYNC_ENVIRONMENT must name the bb project and environment for integration threads.",
    );
  }
  const stateHome = env.XDG_STATE_HOME?.trim()
    ? env.XDG_STATE_HOME
    : path.join(homeDir, ".local", "state");
  return {
    project,
    environment,
    parentThread: env.BB_FORK_SYNC_PARENT_THREAD?.trim() || null,
    model:
      env.BB_FORK_SYNC_MODEL?.trim() ||
      "vercel-ai-gateway/anthropic/claude-opus-5.5",
    reasoningLevel: env.BB_FORK_SYNC_REASONING?.trim() || "high",
    stateDir: path.join(stateHome, "bb-fork-sync"),
    deployStateDir: path.join(stateHome, "bb-personal-deploy"),
  };
}

export function failureLine(output) {
  const line = output
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text.length > 0);
  if (line === undefined) return "the sync failed without output";
  return line.replace(/^bb fork sync failed: /u, "");
}

export function fillTemplate(template, values) {
  return template.replace(/\{\{([A-Z_]+)\}\}/gu, (match, key) => {
    if (!(key in values)) throw new Error(`No value for ${match}`);
    return values[key];
  });
}

function short(sha) {
  return sha.slice(0, 10);
}

function truncate(text, length) {
  return text.length <= length ? text : `${text.slice(0, length - 1)}…`;
}

export async function waitForThread({ threadId, effects, timeoutMs }) {
  const started = effects.now();
  let seenBusy = false;
  for (;;) {
    let thread;
    try {
      thread = effects.showThread(threadId);
    } catch (error) {
      effects.log(`could not read ${threadId}: ${error.message}`);
      thread = undefined;
    }
    if (thread === null) return "missing";
    if (thread === undefined) {
      if (effects.now() - started >= timeoutMs) return "timeout";
      await effects.sleep(THREAD_POLL_MS);
      continue;
    }
    if (thread.hasPendingInteraction) return "needs-input";
    if (FINISHED_STATUSES.has(thread.status)) {
      if (seenBusy || effects.now() - started >= THREAD_START_GRACE_MS) {
        return thread.status === "error" ? "error" : "finished";
      }
    } else {
      seenBusy = true;
    }
    if (effects.now() - started >= timeoutMs) return "timeout";
    await effects.sleep(THREAD_POLL_MS);
  }
}

const OUTCOME_REASONS = {
  missing: "the integration thread disappeared",
  "needs-input": "the integration thread is waiting for an answer",
  error: "the integration thread's turn failed",
  timeout: `the integration thread ran past ${INTEGRATION_TIMEOUT_MS / 3_600_000} h`,
};

export async function supervise({ config, effects }) {
  try {
    return await runStages({ config, effects });
  } finally {
    try {
      archiveIdleParent({ config, effects });
    } catch (error) {
      effects.log(`could not archive the Fork sync thread: ${error.message}`);
    }
  }
}

function archiveIdleParent({ config, effects }) {
  if (config.parentThread === null) return;
  const open = effects.readChildren();
  if (open.length > 0) {
    effects.log(
      `left the Fork sync thread open for ${open.map((child) => child.id).join(", ")}`,
    );
    return;
  }
  const parent = effects.showThread(config.parentThread);
  if (parent === null || parent.archivedAt !== null) return;
  if (!FINISHED_STATUSES.has(parent.status)) {
    effects.log(`left the Fork sync thread open while it is ${parent.status}`);
    return;
  }
  effects.archiveThread(config.parentThread);
  effects.log("archived the Fork sync thread");
}

async function runStages({ config, effects }) {
  const { log } = effects;
  const children = effects.readChildren().filter((child) => {
    const thread = effects.showThread(child.id);
    return thread !== null && thread.archivedAt === null;
  });
  const save = () => effects.writeChildren(children);
  save();

  const escalate = (child, title, notificationTitle, reason) => {
    effects.retitleThread(child.id, truncate(title, 120));
    effects.pinThread(child.id);
    effects.notify({
      title: notificationTitle,
      body: truncate(reason, 180),
      threadId: child.id,
    });
    child.escalated = true;
    save();
    log(`escalated ${child.id}: ${reason}`);
  };

  const visibleParent = () => {
    if (config.parentThread === null) return null;
    const parent = effects.showThread(config.parentThread);
    if (parent === null) {
      log(
        `the Fork sync thread ${config.parentThread} is missing, so the new thread has no parent`,
      );
      return null;
    }
    if (parent.archivedAt !== null) effects.unarchiveThread(config.parentThread);
    return config.parentThread;
  };

  const archiveFinished = (kind) => {
    for (const child of children.filter((entry) => entry.kind === kind)) {
      const thread = effects.showThread(child.id);
      if (thread === null || FINISHED_STATUSES.has(thread.status)) {
        if (thread !== null) effects.archiveThread(child.id);
        children.splice(children.indexOf(child), 1);
        log(`archived the resolved ${kind} thread ${child.id}`);
      } else {
        log(`left the ${kind} thread ${child.id} open (${thread.status})`);
      }
    }
    save();
  };

  log("running scripts/fork/sync");
  const sync = effects.runSync();
  const target = effects.upstreamHead();
  if (sync.exitCode === 0) {
    log(
      sync.output.trim() || `origin/personal already contains ${short(target)}`,
    );
    archiveFinished("integration");
  } else {
    const reason = failureLine(sync.output);
    log(`sync failed: ${reason}`);
    const open = children.find((child) => child.kind === "integration");
    if (open !== undefined) {
      const thread = effects.showThread(open.id);
      if (
        !open.escalated &&
        thread !== null &&
        FINISHED_STATUSES.has(thread.status)
      ) {
        escalate(
          open,
          `Fork sync blocked: ${reason}`,
          "Fork sync needs you",
          reason,
        );
      }
      log(
        `the integration thread ${open.id} is still open, so no new one starts`,
      );
      return { outcome: "integration-open", threadId: open.id };
    }
    const child = {
      id: effects.spawnThread({
        parentThread: visibleParent(),
        kind: "integration",
        title: `Fork sync integration ${effects.today()}`,
        values: { SYNC_OUTPUT: sync.output.trimEnd(), TARGET: target },
      }),
      kind: "integration",
      target,
      escalated: false,
    };
    children.push(child);
    save();
    log(`started the integration thread ${child.id} for ${short(target)}`);
    const outcome = await waitForThread({
      threadId: child.id,
      effects,
      timeoutMs: INTEGRATION_TIMEOUT_MS,
    });
    effects.fetchOrigin();
    const personal = effects.originPersonal();
    if (outcome === "finished" && effects.isAncestor(target, personal)) {
      effects.archiveThread(child.id);
      children.splice(children.indexOf(child), 1);
      save();
      effects.notify({
        title: "Fork synced after integration",
        body: `origin/personal ${short(personal)} contains upstream ${short(target)}; deploying bb Personal.`,
        threadId: child.id,
      });
      log(`integration succeeded; archived ${child.id}`);
    } else {
      const blocked =
        OUTCOME_REASONS[outcome] ??
        `origin/personal does not contain ${short(target)}`;
      escalate(
        child,
        `Fork sync blocked: ${reason}`,
        "Fork sync needs you",
        `${blocked}. ${reason}`,
      );
      return { outcome: "integration-blocked", threadId: child.id };
    }
  }

  const personal = effects.originPersonal();
  const deployed = effects.deployedCommit();
  if (deployed !== null && personal.startsWith(deployed)) {
    log(`bb Personal already runs ${short(personal)}`);
    return { outcome: "current" };
  }
  log(`deploying ${short(personal)}`);
  const deploy = await effects.deploy(personal);
  log(`deploy ${deploy.status}: ${deploy.message}`);
  if (deploy.status === "succeeded") {
    archiveFinished("deploy");
    return { outcome: "deployed" };
  }
  if (deploy.status === "postponed") {
    effects.notify({
      title: "bb Personal deploy postponed",
      body: truncate(
        `${deploy.message}. The next morning's sync deploys ${short(personal)} again.`,
        180,
      ),
      threadId: config.parentThread,
    });
    return { outcome: "postponed" };
  }
  const reason = `deploy ${deploy.status}: ${deploy.message}`;
  const open = children.find((child) => child.kind === "deploy");
  if (open !== undefined) {
    log(`the deploy thread ${open.id} is still open, so no new one starts`);
    return { outcome: "deploy-open", threadId: open.id };
  }
  const child = {
    id: effects.spawnThread({
      parentThread: visibleParent(),
      kind: "deploy",
      title: `bb Personal deploy failed ${effects.today()}`,
      values: {
        COMMIT: personal,
        DEPLOY_STATUS: deploy.status,
        DEPLOY_MESSAGE: deploy.message,
        DEPLOY_OUTPUT: deploy.output.trimEnd() || "(no output)",
        DEPLOY_LOG: deploy.logPath ?? "(no restart log)",
      },
    }),
    kind: "deploy",
    target: personal,
    escalated: false,
  };
  children.push(child);
  save();
  escalate(
    child,
    `bb Personal deploy failed: ${deploy.message}`,
    "bb Personal deploy failed",
    reason,
  );
  return { outcome: "deploy-failed", threadId: child.id };
}

function toolEnv() {
  const env = {
    PATH: [
      path.join(homedir(), ".local/share/proto/bin"),
      path.join(homedir(), ".local/share/proto/shims"),
      "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
    ].join(":"),
  };
  for (const name of [
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "SSH_AUTH_SOCK",
    "PROTO_HOME",
    "XDG_STATE_HOME",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function readJsonText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createEffects(config) {
  const log = (message) =>
    console.log(`[${new Date().toISOString()}] ${message}`);
  const bbPath = process.env.BB_CLI?.trim() || "bb";
  const childrenPath = path.join(config.stateDir, "children.json");
  const lastDeployPath = path.join(config.deployStateDir, "last-deploy.json");
  const worktree = path.join(config.stateDir, "worktree");

  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      ...options,
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? result.error?.message ?? "",
    };
  };
  const bb = (args) => {
    const result = run(bbPath, args, { timeout: 120_000 });
    if (result.status !== 0) {
      throw new Error(
        `bb ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim()}`,
      );
    }
    return result.stdout;
  };
  const git = (args) => {
    const result = run("git", ["-C", repo, ...args]);
    if (result.status !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
    }
    return result.stdout.trim();
  };
  const inWorktree = (command, args) =>
    run(command, args, { cwd: worktree, env: toolEnv() });

  return {
    log,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    today: () => new Date().toLocaleDateString("en-CA"),
    readChildren: () => readJson(childrenPath, []),
    writeChildren: (children) =>
      writeFileSync(childrenPath, `${JSON.stringify(children, null, 2)}\n`),
    deployedCommit() {
      const last = readJson(lastDeployPath, null);
      return last?.status === "succeeded" &&
        /^[0-9a-f]{7,40}$/u.test(last.commit ?? "")
        ? last.commit
        : null;
    },
    runSync() {
      const result = run(path.join(scriptDir, "sync"), [], { cwd: repo });
      return { exitCode: result.status, output: result.stdout + result.stderr };
    },
    upstreamHead: () => git(["rev-parse", "upstream/main"]),
    fetchOrigin: () => git(["fetch", "--quiet", "origin", "personal"]),
    originPersonal: () => git(["rev-parse", "origin/personal"]),
    isAncestor: (ancestor, descendant) =>
      run("git", [
        "-C",
        repo,
        "merge-base",
        "--is-ancestor",
        ancestor,
        descendant,
      ]).status === 0,
    showThread(threadId) {
      const result = run(bbPath, ["thread", "show", threadId, "--json"], {
        timeout: 60_000,
      });
      if (result.status !== 0) {
        if (readJsonText(result.stdout)?.error?.code === "thread_not_found") {
          return null;
        }
        throw new Error(
          `bb thread show ${threadId} failed: ${(result.stderr || result.stdout).trim()}`,
        );
      }
      const thread = JSON.parse(result.stdout).thread;
      return {
        status: thread.status,
        archivedAt: thread.archivedAt ?? null,
        hasPendingInteraction: Boolean(thread.hasPendingInteraction),
      };
    },
    spawnThread({ parentThread, kind, title, values }) {
      const template = readFileSync(
        path.join(scriptDir, "prompts", `${kind}.md`),
        "utf8",
      );
      const promptPath = path.join(config.stateDir, `${kind}-prompt.md`);
      writeFileSync(promptPath, fillTemplate(template, values));
      const created = JSON.parse(
        bb([
          "thread",
          "spawn",
          "--project",
          config.project,
          "--environment",
          config.environment,
          ...(parentThread
            ? [
                "--parent-thread",
                parentThread,
                "--parent-notifications",
                "off",
              ]
            : []),
          "--title",
          title,
          "--provider",
          "pi",
          "--model",
          config.model,
          "--reasoning-level",
          config.reasoningLevel,
          "--permission-mode",
          "full",
          "--prompt-file",
          promptPath,
          "--json",
        ]),
      );
      if (typeof created.id !== "string") {
        throw new Error("bb thread spawn returned no thread id");
      }
      return created.id;
    },
    archiveThread: (threadId) => bb(["thread", "archive", threadId]),
    unarchiveThread: (threadId) => bb(["thread", "unarchive", threadId]),
    pinThread: (threadId) => bb(["thread", "pin", threadId]),
    retitleThread: (threadId, title) =>
      bb(["thread", "update", threadId, "--title", title]),
    notify({ title, body, threadId }) {
      const result = run(
        bbPath,
        [
          "push-notifications",
          "send",
          "--title",
          title,
          "--body",
          body,
          ...(threadId ? ["--thread", threadId] : []),
        ],
        { timeout: 60_000 },
      );
      if (result.status !== 0) {
        log(`could not send "${title}": ${result.stderr.trim()}`);
      }
    },
    async deploy(commit) {
      const lockPath = path.join(config.deployStateDir, "restart.lock");
      const startedAt = new Date().toISOString();
      if (!existsSync(path.join(worktree, ".git"))) {
        git(["worktree", "prune"]);
        git(["worktree", "add", "--detach", worktree, commit]);
      }
      const steps = [
        ["git", ["rebase", "--abort"], true],
        ["git", ["checkout", "--force", "--detach", commit]],
        ["git", ["clean", "-ffd"]],
        [
          "pnpm",
          [
            "install",
            "--frozen-lockfile",
            "--config.confirmModulesPurge=false",
          ],
        ],
        [
          "node",
          [
            "apps/desktop/scripts/deploy-personal-app.mjs",
            "--wait-timeout",
            String(DEPLOY_WAIT_TIMEOUT_MINUTES),
            "--warn-minutes",
            String(DEPLOY_WARN_MINUTES),
            ...(config.parentThread
              ? ["--warn-thread", config.parentThread]
              : []),
          ],
        ],
      ];
      let output = "";
      for (const [command, args, optional] of steps) {
        const result = inWorktree(command, args);
        output = `$ ${command} ${args.join(" ")}\n${result.stdout}${result.stderr}`;
        log(output.trimEnd());
        if (result.status !== 0 && !optional) {
          return {
            status: "failed",
            message: `${command} ${args[0]} exited ${result.status} before the restart`,
            output: output.slice(-8_000),
            logPath: null,
          };
        }
      }
      const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
      for (;;) {
        const lock = readJson(lockPath, null);
        if (lock === null || !processAlive(lock.pid)) break;
        if (Date.now() > deadline) {
          return {
            status: "failed",
            message: `the restarter (pid ${lock.pid}) ran past ${DEPLOY_TIMEOUT_MS / 3_600_000} h`,
            output,
            logPath: null,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, DEPLOY_POLL_MS));
      }
      const result = readJson(lastDeployPath, null);
      if (result === null || !(result.finishedAt > startedAt)) {
        return {
          status: "failed",
          message: "the restarter exited without recording a result",
          output,
          logPath: null,
        };
      }
      return {
        status: result.status,
        message: result.message,
        output,
        logPath: result.logPath ?? null,
      };
    },
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  let config;
  try {
    config = readSupervisorConfig();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  mkdirSync(config.stateDir, { recursive: true });
  const lockPath = path.join(config.stateDir, "supervisor.lock");
  writeFileSync(lockPath, `${process.pid}\n`);
  const effects = createEffects(config);
  try {
    const result = await supervise({ config, effects });
    effects.log(`finished: ${JSON.stringify(result)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    effects.log(`supervisor failed: ${message}`);
    effects.notify({
      title: "Fork sync supervisor failed",
      body: truncate(message, 180),
      threadId: config.parentThread,
    });
    process.exitCode = 1;
  } finally {
    rmSync(lockPath, { force: true });
  }
}
