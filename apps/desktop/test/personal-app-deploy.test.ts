import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_LAUNCH_PATH,
  buildAppLaunchEnv,
  buildDeployToolEnv,
  bundledBbCliPath,
  findBusyThreads,
  parseDeployArguments,
  parseProcessTable,
  resolveDeployPaths,
  restorePreviousBundle,
  runRestart,
  selectBundleProcesses,
  selectMainProcess,
  swapInBundle,
  waitForIdleThreads,
  type RestartEffects,
  type ThreadListing,
} from "../scripts/personal-app-deploy.mjs";

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

function tempDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "bb-personal-deploy-"));
  tempDirectories.push(directory);
  return directory;
}

function fakeBundle(path: string, marker: string) {
  mkdirSync(join(path, "Contents"), { recursive: true });
  writeFileSync(join(path, "Contents", "marker"), marker);
}

function bundleMarker(path: string) {
  return readFileSync(join(path, "Contents", "marker"), "utf8");
}

const agentSessionEnv = {
  HOME: "/Users/u",
  USER: "u",
  LOGNAME: "u",
  SHELL: "/bin/zsh",
  TMPDIR: "/var/folders/t/",
  LANG: "en_US.UTF-8",
  LC_CTYPE: "UTF-8",
  __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
  PATH: "/Users/u/Code/bb/node_modules/.bin:/tools/bin",
  SSH_AUTH_SOCK: "/thread/agent.sock",
  AI_GATEWAY_API_KEY: "test-gateway-key",
  BB_THREAD_ID: "thr_deploy",
  BB_SERVER_URL: "http://127.0.0.1:38886",
  BB_CLI: "/Applications/bb Personal.app/bb",
  BB_DESKTOP_BUILD_PROFILE: "lab",
  ELECTRON_RUN_AS_NODE: "1",
  PI_BB_TOOLS_FILE: "/previous-session/tools.json",
  PI_SESSION_FILE: "/sessions/pi_deploy.jsonl",
};

describe("environments", () => {
  it("launches the app with only what a Finder launch provides", () => {
    expect(
      buildAppLaunchEnv(agentSessionEnv, {
        sshAuthSock: "/private/tmp/com.apple.launchd.x/Listeners",
      }),
    ).toEqual({
      HOME: "/Users/u",
      USER: "u",
      LOGNAME: "u",
      SHELL: "/bin/zsh",
      TMPDIR: "/var/folders/t/",
      LANG: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
      PATH: APP_LAUNCH_PATH,
      SSH_AUTH_SOCK: "/private/tmp/com.apple.launchd.x/Listeners",
    });
    expect(buildAppLaunchEnv(agentSessionEnv)).not.toHaveProperty(
      "SSH_AUTH_SOCK",
    );
  });

  it("drops bb and Pi session state from the deploy tool's own commands", () => {
    const env = buildDeployToolEnv(agentSessionEnv);
    expect(Object.keys(env).filter((key) => /^(BB_|PI_)/u.test(key))).toEqual(
      [],
    );
    expect(env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    expect(env.PATH).toBe(agentSessionEnv.PATH);
    expect(agentSessionEnv.PI_BB_TOOLS_FILE).toBe(
      "/previous-session/tools.json",
    );
  });

  it("runs the bb CLI bundled with the installed app", () => {
    expect(bundledBbCliPath("/Applications/bb Personal.app")).toBe(
      "/Applications/bb Personal.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb",
    );
  });
});

describe("deploy arguments", () => {
  it("builds, smokes, replaces, and waits by default", () => {
    expect(parseDeployArguments([])).toMatchObject({
      build: true,
      smoke: true,
      replace: true,
      force: false,
      waitTimeoutMinutes: 20,
      warnMinutes: 0,
      warnThreadId: null,
      reportThreadId: null,
    });
  });

  it("reads the warning length and the thread it opens", () => {
    expect(
      parseDeployArguments([
        "--warn-minutes",
        "5",
        "--warn-thread",
        "thr_home",
      ]),
    ).toMatchObject({ warnMinutes: 5, warnThreadId: "thr_home" });
  });

  it("restarts the installed app without building or replacing it", () => {
    expect(parseDeployArguments(["--restart-only"])).toMatchObject({
      build: false,
      smoke: false,
      replace: false,
    });
  });

  it("rejects malformed values and unknown options", () => {
    expect(() => parseDeployArguments(["--wait-timeout", "soon"])).toThrow(
      /minutes/,
    );
    expect(() => parseDeployArguments(["--report-thread", "nope"])).toThrow(
      /thread id/,
    );
    expect(() => parseDeployArguments(["--report-thread"])).toThrow(
      /needs a value/,
    );
    expect(() => parseDeployArguments(["--warn-minutes", "-1"])).toThrow(
      /minutes/,
    );
    expect(() => parseDeployArguments(["--warn-thread", "home"])).toThrow(
      /--warn-thread expects a thread id/,
    );
    expect(() => parseDeployArguments(["--now"])).toThrow(/Unknown option/);
  });

  it("keeps deploy state under XDG_STATE_HOME", () => {
    expect(
      resolveDeployPaths({
        env: { XDG_STATE_HOME: "/state" },
        homeDir: "/home/u",
      }),
    ).toMatchObject({
      appPath: "/Applications/bb Personal.app",
      executablePath:
        "/Applications/bb Personal.app/Contents/MacOS/bb Personal",
      stagedPath: "/state/bb-personal-deploy/staged/bb Personal.app",
      previousPath: "/state/bb-personal-deploy/previous/bb Personal.app",
      holdPath: "/state/bb-personal-deploy/hold",
    });
    expect(resolveDeployPaths({ env: {}, homeDir: "/home/u" }).stateDir).toBe(
      "/home/u/.local/state/bb-personal-deploy",
    );
  });
});

describe("app processes", () => {
  const appPath = "/Applications/bb Personal.app";
  const executablePath = `${appPath}/Contents/MacOS/bb Personal`;

  it("finds the main process by its argument-free command line", () => {
    const commandLines = parseProcessTable(
      [
        `  101 ${executablePath} ${appPath}/Contents/Resources/app.asar.unpacked/node_modules/bb-app/server/dist/index.js`,
        `   42 ${executablePath}`,
        `  202 /usr/local/bin/node ${appPath}/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb thread list`,
      ].join("\n"),
    );
    expect(selectMainProcess({ commandLines, executablePath })).toBe(42);
    expect(selectMainProcess({ commandLines: [], executablePath })).toBeNull();
  });

  it("counts every process running from the bundle, not from elsewhere", () => {
    const executables = parseProcessTable(
      [
        `   42 ${executablePath}`,
        `   43 ${appPath}/Contents/Frameworks/bb Personal Helper.app/Contents/MacOS/bb Personal Helper`,
        "  202 /usr/local/bin/node",
        "  303 /Applications/bb Personal Lab.app/Contents/MacOS/bb Personal Lab",
      ].join("\n"),
    );
    expect(selectBundleProcesses({ executables, appPath })).toEqual([42, 43]);
  });
});

describe("bundle replacement", () => {
  function layout() {
    const root = tempDirectory();
    return {
      appPath: join(root, "Applications", "bb Personal.app"),
      stagedPath: join(root, "state", "staged", "bb Personal.app"),
      previousPath: join(root, "state", "previous", "bb Personal.app"),
      failedPath: join(root, "state", "failed", "bb Personal.app"),
    };
  }

  it("moves the installed app aside and the staged app into place", () => {
    const paths = layout();
    fakeBundle(paths.appPath, "old");
    fakeBundle(paths.stagedPath, "new");
    fakeBundle(paths.previousPath, "older");
    expect(swapInBundle(paths)).toEqual({ hadPrevious: true });
    expect(bundleMarker(paths.appPath)).toBe("new");
    expect(bundleMarker(paths.previousPath)).toBe("old");
    expect(existsSync(paths.stagedPath)).toBe(false);
  });

  it("refuses to swap without a staged app and leaves the installed app alone", () => {
    const paths = layout();
    fakeBundle(paths.appPath, "old");
    expect(() => swapInBundle(paths)).toThrow(/No staged app/);
    expect(bundleMarker(paths.appPath)).toBe("old");
  });

  it("restores the previous app and keeps the failed one for inspection", () => {
    const paths = layout();
    fakeBundle(paths.appPath, "new");
    fakeBundle(paths.previousPath, "old");
    restorePreviousBundle(paths);
    expect(bundleMarker(paths.appPath)).toBe("old");
    expect(bundleMarker(paths.failedPath)).toBe("new");
  });
});

function clock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}

function listings(...results: ThreadListing[]) {
  return async () => (results.length > 1 ? results.shift()! : results[0]!);
}

const busy = (id: string): ThreadListing => ({
  ok: true,
  threads: [
    { id, status: "active", title: "work" },
    { id: "thr_idle", status: "idle" },
  ],
});
const idle: ThreadListing = {
  ok: true,
  threads: [{ id: "thr_a", status: "idle" }],
};

describe("waiting for idle threads", () => {
  it("only counts starting, active, and stopping threads as busy", () => {
    expect(
      findBusyThreads([
        { id: "a", status: "pending" },
        { id: "b", status: "starting" },
        { id: "c", status: "active" },
        { id: "d", status: "stopping" },
        { id: "e", status: "error" },
      ]).map((thread) => thread.id),
    ).toEqual(["b", "c", "d"]);
  });

  it("waits until threads stay idle for the settle checks", async () => {
    const messages: string[] = [];
    const result = await waitForIdleThreads({
      ...clock(),
      listThreads: listings(busy("thr_a"), idle, busy("thr_b"), idle, idle),
      timeoutMs: 60_000,
      pollMs: 5_000,
      settleChecks: 2,
      log: (message) => messages.push(message),
    });
    expect(result).toEqual({ idle: true, busy: [] });
    expect(messages).toEqual([
      "waiting for 1 busy thread(s): thr_a (active) work",
      "waiting for 1 busy thread(s): thr_b (active) work",
    ]);
  });

  it("gives up at the deadline and names what is still busy", async () => {
    const result = await waitForIdleThreads({
      ...clock(),
      listThreads: listings(busy("thr_long")),
      timeoutMs: 20_000,
      pollMs: 5_000,
      settleChecks: 2,
      log: () => {},
    });
    expect(result.idle).toBe(false);
    expect(result.busy.map((thread) => thread.id)).toEqual(["thr_long"]);
  });

  it("does not treat an unreadable thread list as idle", async () => {
    const result = await waitForIdleThreads({
      ...clock(),
      listThreads: listings({ ok: false, error: "server unavailable" }),
      timeoutMs: 10_000,
      pollMs: 5_000,
      settleChecks: 1,
      log: () => {},
    });
    expect(result.idle).toBe(false);
  });
});

describe("restart orchestration", () => {
  const config = {
    appPath: "/Applications/bb Personal.app",
    stagedPath: "/state/staged/bb Personal.app",
    replace: true,
    force: false,
    waitTimeoutMs: 60_000,
    warnMs: 0,
    warnThreadId: null,
    holdPath: "/state/hold",
    holdTimeoutMs: 600_000,
    pollMs: 5_000,
    settleChecks: 1,
    commit: "abc123",
  };
  const warned = { ...config, warnMs: 300_000, warnThreadId: "thr_home" };

  function busyUntil(time: { now(): number }, untilMs: number) {
    return async () => (time.now() < untilMs ? busy("thr_long") : idle);
  }

  function effects(overrides: Partial<RestartEffects> = {}) {
    const calls: string[] = [];
    const time = clock();
    const base: RestartEffects = {
      log: () => {},
      now: time.now,
      sleep: time.sleep,
      readBundleVersion: (path) =>
        path === config.stagedPath ? "0.45.0" : "0.44.0",
      listThreads: listings(idle),
      holdRequested: () => false,
      warn: ({ title, body }) => {
        calls.push(`warn:${title}:${body}`);
      },
      health: async () => ({ launchId: "launch-old" }),
      mainProcess: () => 42,
      quitApp: async () => {
        calls.push("quit");
      },
      swapInBundle: () => {
        calls.push("swap");
      },
      restorePreviousBundle: () => {
        calls.push("restore");
      },
      openApp: () => {
        calls.push("open");
      },
      waitForHealth: async (previous) => {
        calls.push(`health:${previous}`);
        return { ok: true, launchId: "launch-new" };
      },
    };
    return { calls, effects: { ...base, ...overrides } };
  }

  it("quits, replaces, relaunches, and requires a new launch", async () => {
    const { calls, effects: fx } = effects();
    const result = await runRestart({ config, effects: fx });
    expect(calls).toEqual(["quit", "swap", "open", "health:launch-old"]);
    expect(result).toMatchObject({
      status: "succeeded",
      fromVersion: "0.44.0",
      toVersion: "0.45.0",
      commit: "abc123",
    });
  });

  it("restarts anyway after the wait timeout while threads stay busy", async () => {
    const { calls, effects: fx } = effects({
      listThreads: listings(busy("thr_long")),
    });
    const result = await runRestart({ config, effects: fx });
    expect(calls).toEqual(["quit", "swap", "open", "health:launch-old"]);
    expect(result.status).toBe("succeeded");
    expect(result.message).toMatch(
      /forced after 1 min with busy threads thr_long/u,
    );
  });

  it("does not restart before the wait timeout while threads are busy", async () => {
    const time = clock();
    const { calls, effects: fx } = effects({
      now: time.now,
      sleep: async (ms) => {
        expect(calls).toEqual([]);
        await time.sleep(ms);
      },
      listThreads: listings(busy("thr_long")),
    });
    await runRestart({ config, effects: fx });
    expect(time.now()).toBeGreaterThanOrEqual(config.waitTimeoutMs);
    expect(calls[0]).toBe("quit");
  });

  it("warns before a forced restart and restarts when the warning ends", async () => {
    const { calls, effects: fx } = effects({
      listThreads: listings(busy("thr_long")),
    });
    const result = await runRestart({ config: warned, effects: fx });
    expect(calls).toEqual([
      'warn:bb Personal restarts in 5 min:Installing 0.45.0. 1 thread(s) are busy. Reply "hold" here to postpone.',
      "quit",
      "swap",
      "open",
      "health:launch-old",
    ]);
    expect(result.message).toMatch(
      /forced after 6 min with busy threads thr_long/u,
    );
  });

  it("restarts unforced when threads settle during the warning", async () => {
    const time = clock();
    const { calls, effects: fx } = effects({
      ...time,
      listThreads: busyUntil(time, 120_000),
    });
    const result = await runRestart({ config: warned, effects: fx });
    expect(calls.slice(1)).toEqual([
      "quit",
      "swap",
      "open",
      "health:launch-old",
    ]);
    expect(time.now()).toBeLessThan(warned.waitTimeoutMs + warned.warnMs);
    expect(result.message).not.toMatch(/forced/u);
  });

  it("postpones instead of forcing when a hold arrives during the warning", async () => {
    let held = false;
    const { calls, effects: fx } = effects({
      listThreads: listings(busy("thr_long")),
      holdRequested: () => held,
      warn: () => {
        calls.push("warn");
        held = true;
      },
    });
    const result = await runRestart({ config: warned, effects: fx });
    expect(calls).toEqual(["warn"]);
    expect(result.status).toBe("postponed");
  });

  it("restarts unforced once threads settle after a hold", async () => {
    const time = clock();
    const { calls, effects: fx } = effects({
      ...time,
      listThreads: busyUntil(time, 500_000),
      holdRequested: () => true,
    });
    const result = await runRestart({ config: warned, effects: fx });
    expect(calls).toEqual(["quit", "swap", "open", "health:launch-old"]);
    expect(result.status).toBe("succeeded");
    expect(result.message).not.toMatch(/forced/u);
  });

  it("restarts at once with force", async () => {
    const { calls, effects: fx } = effects({
      listThreads: async () => {
        throw new Error("force must not wait for threads");
      },
    });
    const result = await runRestart({
      config: { ...config, force: true },
      effects: fx,
    });
    expect(calls[0]).toBe("quit");
    expect(result.status).toBe("succeeded");
  });

  it("installs and launches without quitting when the app is not running", async () => {
    const { calls, effects: fx } = effects({ mainProcess: () => null });
    const result = await runRestart({ config, effects: fx });
    expect(calls).toEqual(["swap", "open", "health:null"]);
    expect(result.status).toBe("succeeded");
  });

  it("rolls back to the previous app when the new one never answers", async () => {
    let attempts = 0;
    const { calls, effects: fx } = effects({
      waitForHealth: async (previous) => {
        calls.push(`health:${previous}`);
        attempts += 1;
        return attempts === 1
          ? { ok: false, error: "no new launch" }
          : { ok: true, launchId: "launch-restored" };
      },
    });
    const result = await runRestart({ config, effects: fx });
    expect(calls).toEqual([
      "quit",
      "swap",
      "open",
      "health:launch-old",
      "quit",
      "restore",
      "open",
      "health:null",
    ]);
    expect(result.status).toBe("rolled-back");
  });

  it("does not swap or roll back for a restart-only run", async () => {
    const { calls, effects: fx } = effects({
      waitForHealth: async () => ({ ok: false, error: "no new launch" }),
    });
    const result = await runRestart({
      config: { ...config, replace: false },
      effects: fx,
    });
    expect(calls).toEqual(["quit", "open"]);
    expect(result.status).toBe("failed");
  });
});
