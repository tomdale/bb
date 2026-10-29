import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk";
import remarkDirective from "remark-directive";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  buildMessageDirectiveRegistry,
  MESSAGE_DIRECTIVE_MOUNT_LIMIT,
  reconstructDirectiveSource,
  remarkMessageDirectives,
  type MountedMessageDirective,
} from "./markdown-message-directives";
import { normalizeDirectiveAttributes } from "./markdown-message-block-parts";
import type { PluginMessageDirectiveSlot } from "@/lib/plugin-slots";

function DirectiveStub(_props: PluginMessageDirectiveProps) {
  return null;
}

function slot(
  overrides: Partial<PluginMessageDirectiveSlot> &
    Pick<PluginMessageDirectiveSlot, "id" | "pluginId">,
): PluginMessageDirectiveSlot {
  return {
    component: DirectiveStub,
    generation: 1,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildMessageDirectiveRegistry", () => {
  const settled = {
    bbPluginIds: new Set(["tasks"]),
    settledOnce: true,
  };
  const claimants = [
    slot({ id: "task", pluginId: "tasks" }),
    slot({ id: "task", pluginId: "tasks-plus" }),
    slot({ id: "chart", pluginId: "alpha" }),
  ];

  it("gives a directive several plugins claim no automatic winner, bundled or not", () => {
    const registry = buildMessageDirectiveRegistry(claimants, {
      unclaimed: "literal",
      picks: {},
      boot: settled,
    });

    expect(registry.directives.get("task")).toEqual({
      status: "collision",
      kinds: ["directive"],
      pluginIds: ["tasks", "tasks-plus"],
    });
    expect(registry.directives.get("chart")?.status).toBe("ok");
  });

  it("renders the picked plugin, shows text for __builtin__, and holds an absent pick until plugins settle", () => {
    const picked = buildMessageDirectiveRegistry(claimants, {
      unclaimed: "literal",
      picks: { task: "tasks/task" },
      boot: settled,
    }).directives.get("task");
    expect(picked?.status === "ok" ? picked.slot.pluginId : null).toBe("tasks");

    expect(
      buildMessageDirectiveRegistry(claimants, {
        unclaimed: "literal",
        picks: { task: "__builtin__" },
        boot: settled,
      }).directives.get("task"),
    ).toEqual({ status: "literal" });

    expect(
      buildMessageDirectiveRegistry(claimants, {
        unclaimed: "hold",
        picks: { task: "scott-tasks/task" },
        boot: { ...settled, settledOnce: false },
      }).directives.get("task"),
    ).toEqual({ status: "loading" });
  });
});

describe("buildMessageDirectiveRegistry with message blocks", () => {
  it("shares one namespace between directives and blocks and gives a shared name no winner", () => {
    const block = {
      pluginId: "blocks",
      generation: 1,
      name: "reply",
      versions: [1],
      parse: () => ({ ok: true as const, data: null }),
      toText: () => "",
      component: () => null,
    };
    const registry = buildMessageDirectiveRegistry(
      [slot({ id: "reply", pluginId: "directives" })],
      {
        unclaimed: "literal",
        picks: {},
        boot: { bbPluginIds: new Set(), settledOnce: true },
        blocks: [block, { ...block, name: "card" }],
      },
    );

    expect(registry.directives.get("reply")).toEqual({
      status: "collision",
      kinds: ["block", "directive"],
      pluginIds: ["blocks", "directives"],
    });
    expect(registry.directives.get("card")).toEqual({
      status: "ok",
      kind: "block",
      slot: expect.objectContaining({ name: "card", pluginId: "blocks" }),
    });
  });
});

describe("normalizeDirectiveAttributes / reconstructDirectiveSource", () => {
  it("keeps only string attribute values", () => {
    expect(
      normalizeDirectiveAttributes({
        file: "demo.html",
        empty: "",
        dropped: null,
        alsoDropped: undefined,
      }),
    ).toEqual({ file: "demo.html", empty: "" });
  });

  it("reconstructs leaf directive source with JSON-quoted attributes", () => {
    expect(reconstructDirectiveSource("inline-vis", {})).toBe("::inline-vis");
    expect(
      reconstructDirectiveSource("inline-vis", { file: 'demo"x".html' }),
    ).toBe('::inline-vis{file="demo\\"x\\".html"}');
  });

  it("uses the supplied marker for text directives", () => {
    expect(reconstructDirectiveSource("30", {}, ":")).toBe(":30");
    expect(reconstructDirectiveSource("x", { a: "1" }, ":")).toBe(':x{a="1"}');
  });
});

describe("remarkMessageDirectives containers", () => {
  it("mounts a directive inside an unclaimed container exactly once", () => {
    const mounts: MountedMessageDirective[] = [];
    const source = ':::note\nText.\n\n::inline-vis{file="a.html"}\n:::';
    const processor = unified()
      .use(remarkParse)
      .use(remarkDirective)
      .use(remarkMessageDirectives, {
        blockMounts: [],
        indexBase: 0,
        limit: MESSAGE_DIRECTIVE_MOUNT_LIMIT,
        mounts,
        registry: buildMessageDirectiveRegistry(
          [slot({ id: "inline-vis", pluginId: "demo" })],
          {
            unclaimed: "literal",
            picks: {},
            boot: { bbPluginIds: new Set(), settledOnce: true },
          },
        ),
        sourceOffset: 0,
        topLevel: true,
      });
    const tree = processor.parse(source);
    processor.runSync(tree, source);

    expect(mounts.map((mount) => mount.source)).toEqual([
      '::inline-vis{file="a.html"}',
    ]);
    expect(tree.children.map((node) => node.type)).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
  });
});
