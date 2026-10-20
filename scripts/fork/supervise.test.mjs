import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  failureLine,
  fillTemplate,
  readSupervisorConfig,
  supervise,
} from "./supervise.mjs";

const UPSTREAM = "4d7a9af6097bc785ccfa8283c46b98d5ff251fe8";
const OLD_PERSONAL = "d1e8da18bbc153ffad28d5f551f1c2681af4470f";
const NEW_PERSONAL = "dac6e277bcdd48c54945414eff3cfa28eb41706b";
const CONFLICT_OUTPUT = [
  "bb fork sync failed: rebasing onto 4d7a9af609 stopped at a3d4d437b7 Add experimental_messageBlock",
  "Conflicting files:",
  "  packages/plugin-sdk/src/app-contract.ts",
  "Log: /state/bb-fork-sync/sync.log",
  "",
].join("\n");

const config = {
  project: "proj_test",
  environment: "env_test",
  parentThread: "thr_home",
  model: "test/model",
  reasoningLevel: "high",
  stateDir: "/state/bb-fork-sync",
  deployStateDir: "/state/bb-personal-deploy",
};

function harness({
  sync = { exitCode: 0, output: "" },
  children = [],
  threads = {},
  parent = { status: "idle", archivedAt: 1 },
  deployed = NEW_PERSONAL,
  personalAfterIntegration = NEW_PERSONAL,
  integrationStatuses = ["active", "idle"],
  deploy = {
    status: "succeeded",
    message: "running",
    output: "",
    logPath: "/log",
  },
} = {}) {
  let time = 0;
  let personal = sync.exitCode === 0 ? NEW_PERSONAL : OLD_PERSONAL;
  let state = structuredClone(children);
  let deployedCommit = deployed?.slice(0, 10) ?? null;
  const threadState = structuredClone({
    ...(parent === null ? {} : { thr_home: parent }),
    ...threads,
  });
  const calls = [];
  const spawned = [];
  const effects = {
    log: () => {},
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    today: () => "2026-12-02",
    readChildren: () => structuredClone(state),
    writeChildren: (next) => {
      state = structuredClone(next);
    },
    deployedCommit: () => deployedCommit,
    runSync: () => sync,
    upstreamHead: () => UPSTREAM,
    fetchOrigin: () => {
      if (spawned.some((thread) => thread.kind === "integration")) {
        personal = personalAfterIntegration;
      }
    },
    originPersonal: () => personal,
    isAncestor: (ancestor, descendant) =>
      ancestor === UPSTREAM && descendant === NEW_PERSONAL,
    showThread(id) {
      const thread = threadState[id];
      if (thread === undefined) return null;
      if (Array.isArray(thread.statuses)) {
        const status =
          thread.statuses.length > 1
            ? thread.statuses.shift()
            : thread.statuses[0];
        return {
          status,
          archivedAt: null,
          hasPendingInteraction: thread.pending ?? false,
        };
      }
      return { archivedAt: null, hasPendingInteraction: false, ...thread };
    },
    spawnThread(request) {
      const id = `thr_spawned${spawned.length}`;
      spawned.push({ id, ...request });
      threadState[id] =
        request.kind === "integration"
          ? { statuses: [...integrationStatuses] }
          : { status: "active" };
      calls.push(`spawn:${request.kind}`);
      return id;
    },
    archiveThread: (id) => {
      calls.push(`archive:${id}`);
      if (threadState[id]) threadState[id].archivedAt = 1;
    },
    unarchiveThread: (id) => {
      calls.push(`unarchive:${id}`);
      threadState[id].archivedAt = null;
    },
    pinThread: (id) => calls.push(`pin:${id}`),
    retitleThread: (id, title) => calls.push(`retitle:${id}:${title}`),
    notify: ({ title, threadId }) => calls.push(`notify:${title}:${threadId}`),
    deploy: async (commit) => {
      calls.push(`deploy:${commit}`);
      if (deploy.status === "succeeded") deployedCommit = commit.slice(0, 10);
      return deploy;
    },
  };
  return {
    effects,
    calls,
    spawned,
    state: () => state,
    deployedCommit: () => deployedCommit,
    setThread: (id, value) => {
      threadState[id] = value;
    },
  };
}

test("a sync that leaves personal deployed does nothing else", async () => {
  const h = harness();
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "current",
  });
  assert.deepEqual(h.calls, []);
});

test("a clean sync deploys and archives integration threads it resolved", async () => {
  const h = harness({
    sync: {
      exitCode: 0,
      output: "Rebased 16 fork changes; pushed personal.\n",
    },
    deployed: OLD_PERSONAL,
    children: [
      {
        id: "thr_blocked",
        kind: "integration",
        target: UPSTREAM,
        escalated: true,
      },
      {
        id: "thr_working",
        kind: "integration",
        target: UPSTREAM,
        escalated: false,
      },
    ],
    threads: {
      thr_blocked: { status: "idle" },
      thr_working: { status: "active" },
    },
  });
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "deployed",
  });
  assert.deepEqual(h.calls, ["archive:thr_blocked", `deploy:${NEW_PERSONAL}`]);
  assert.equal(h.deployedCommit(), NEW_PERSONAL.slice(0, 10));
  assert.deepEqual(
    h.state().map((child) => child.id),
    ["thr_working"],
  );
});

test("drops recorded threads that were archived or deleted elsewhere", async () => {
  const h = harness({
    children: [
      {
        id: "thr_gone",
        kind: "integration",
        target: UPSTREAM,
        escalated: true,
      },
    ],
  });
  await supervise({ config, effects: h.effects });
  assert.deepEqual(h.state(), []);
});

test("a failed sync hands off to an integration thread and deploys its verified result", async () => {
  const h = harness({
    sync: { exitCode: 1, output: CONFLICT_OUTPUT },
    deployed: OLD_PERSONAL,
  });
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "deployed",
  });
  assert.equal(h.spawned.length, 1);
  assert.equal(h.spawned[0].title, "Fork sync integration 2026-12-02");
  assert.deepEqual(h.spawned[0].values, {
    SYNC_OUTPUT: CONFLICT_OUTPUT.trimEnd(),
    TARGET: UPSTREAM,
  });
  assert.equal(h.spawned[0].parentThread, "thr_home");
  assert.deepEqual(h.calls, [
    "unarchive:thr_home",
    "spawn:integration",
    "archive:thr_spawned0",
    "notify:Fork synced after integration:thr_spawned0",
    `deploy:${NEW_PERSONAL}`,
    "archive:thr_home",
  ]);
  assert.deepEqual(h.state(), []);
});

test("waits for the integration thread to start before treating idle as finished", async () => {
  const h = harness({
    sync: { exitCode: 1, output: CONFLICT_OUTPUT },
    integrationStatuses: ["idle", "idle", "active", "active", "idle"],
  });
  await supervise({ config, effects: h.effects });
  assert.ok(h.calls.includes("archive:thr_spawned0"));
});

test("pins and announces an integration that did not publish the target", async () => {
  const h = harness({
    sync: { exitCode: 1, output: CONFLICT_OUTPUT },
    personalAfterIntegration: OLD_PERSONAL,
  });
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "integration-blocked",
    threadId: "thr_spawned0",
  });
  assert.deepEqual(h.calls, [
    "unarchive:thr_home",
    "spawn:integration",
    "retitle:thr_spawned0:Fork sync blocked: rebasing onto 4d7a9af609 stopped at a3d4d437b7 Add experimental_messageBlock",
    "pin:thr_spawned0",
    "notify:Fork sync needs you:thr_spawned0",
  ]);
  assert.equal(h.state()[0].escalated, true);
});

test("escalates at once when the integration thread waits for an answer", async () => {
  const h = harness({ sync: { exitCode: 1, output: CONFLICT_OUTPUT } });
  const spawn = h.effects.spawnThread;
  h.effects.spawnThread = (request) => {
    const id = spawn(request);
    h.setThread(id, { statuses: ["active"], pending: true });
    return id;
  };
  const result = await supervise({ config, effects: h.effects });
  assert.equal(result.outcome, "integration-blocked");
  assert.ok(h.calls.includes("pin:thr_spawned0"));
  assert.ok(!h.calls.some((call) => call.startsWith("deploy:")));
});

test("leaves an open integration thread in charge of a repeated failure", async () => {
  const h = harness({
    sync: { exitCode: 1, output: CONFLICT_OUTPUT },
    children: [
      {
        id: "thr_open",
        kind: "integration",
        target: UPSTREAM,
        escalated: true,
      },
    ],
    threads: { thr_open: { status: "idle" } },
  });
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "integration-open",
    threadId: "thr_open",
  });
  assert.deepEqual(h.calls, []);
});

test("escalates an integration thread that finished while no supervisor watched it", async () => {
  const h = harness({
    sync: { exitCode: 1, output: CONFLICT_OUTPUT },
    children: [
      {
        id: "thr_open",
        kind: "integration",
        target: UPSTREAM,
        escalated: false,
      },
    ],
    threads: { thr_open: { status: "idle" } },
  });
  await supervise({ config, effects: h.effects });
  assert.deepEqual(
    h.calls.filter((call) => !call.startsWith("retitle")),
    ["pin:thr_open", "notify:Fork sync needs you:thr_open"],
  );
});

test("a failed deploy starts a pinned diagnosis thread", async () => {
  const h = harness({
    deployed: OLD_PERSONAL,
    deploy: {
      status: "rolled-back",
      message: "the new build did not start",
      output: "",
      logPath: "/state/deploy.log",
    },
  });
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "deploy-failed",
    threadId: "thr_spawned0",
  });
  assert.equal(h.spawned[0].kind, "deploy");
  assert.equal(h.spawned[0].values.DEPLOY_LOG, "/state/deploy.log");
  assert.deepEqual(h.calls.slice(-2), [
    "pin:thr_spawned0",
    "notify:bb Personal deploy failed:thr_spawned0",
  ]);
  assert.equal(h.deployedCommit(), OLD_PERSONAL.slice(0, 10));
});

test("a held deploy is announced and retried by the next run", async () => {
  const h = harness({
    deployed: OLD_PERSONAL,
    deploy: {
      status: "postponed",
      message: "a hold kept bb Personal running",
      output: "",
      logPath: null,
    },
  });
  assert.deepEqual(await supervise({ config, effects: h.effects }), {
    outcome: "postponed",
  });
  assert.deepEqual(h.calls.slice(-1), [
    "notify:bb Personal deploy postponed:thr_home",
  ]);
  assert.equal(h.deployedCommit(), OLD_PERSONAL.slice(0, 10));
});

test("archives the Fork sync thread once nothing is open", async () => {
  const h = harness({ parent: { status: "idle", archivedAt: null } });
  await supervise({ config, effects: h.effects });
  assert.deepEqual(h.calls, ["archive:thr_home"]);
});

test("leaves the Fork sync thread open while Tom is using it", async () => {
  const h = harness({ parent: { status: "active", archivedAt: null } });
  await supervise({ config, effects: h.effects });
  assert.deepEqual(h.calls, []);
});

test("starts a top-level thread when the Fork sync thread is gone", async () => {
  const h = harness({ sync: { exitCode: 1, output: CONFLICT_OUTPUT }, parent: null });
  await supervise({ config, effects: h.effects });
  assert.equal(h.spawned[0].parentThread, null);
});

test("reads the sync's failure line and fills prompt templates strictly", () => {
  assert.equal(
    failureLine(CONFLICT_OUTPUT),
    "rebasing onto 4d7a9af609 stopped at a3d4d437b7 Add experimental_messageBlock",
  );
  assert.equal(failureLine("\n"), "the sync failed without output");
  assert.equal(fillTemplate("on {{TARGET}}", { TARGET: "abc" }), "on abc");
  assert.throws(() => fillTemplate("{{MISSING}}", {}), /MISSING/);
});

test("every prompt placeholder has a value", () => {
  const values = {
    integration: ["SYNC_OUTPUT", "TARGET"],
    deploy: [
      "COMMIT",
      "DEPLOY_STATUS",
      "DEPLOY_MESSAGE",
      "DEPLOY_OUTPUT",
      "DEPLOY_LOG",
    ],
  };
  for (const [kind, keys] of Object.entries(values)) {
    const template = readFileSync(
      fileURLToPath(new URL(`./prompts/${kind}.md`, import.meta.url)),
      "utf8",
    );
    const filled = fillTemplate(
      template,
      Object.fromEntries(keys.map((key) => [key, key.toLowerCase()])),
    );
    assert.doesNotMatch(filled, /\{\{/u);
  }
});

test("requires the project and environment for integration threads", () => {
  assert.throws(
    () => readSupervisorConfig({}, "/home/u"),
    /BB_FORK_SYNC_PROJECT/,
  );
  assert.deepEqual(
    readSupervisorConfig(
      { BB_FORK_SYNC_PROJECT: "proj_a", BB_FORK_SYNC_ENVIRONMENT: "env_b" },
      "/home/u",
    ),
    {
      project: "proj_a",
      environment: "env_b",
      parentThread: null,
      model: "vercel-ai-gateway/anthropic/claude-opus-5.5",
      reasoningLevel: "high",
      stateDir: "/home/u/.local/state/bb-fork-sync",
      deployStateDir: "/home/u/.local/state/bb-personal-deploy",
    },
  );
});
