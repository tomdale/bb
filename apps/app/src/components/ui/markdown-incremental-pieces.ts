import {
  Fragment,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import ReactMarkdown, {
  type Components,
  type Options as ReactMarkdownOptions,
  type UrlTransform,
} from "react-markdown";
import type { Nodes, Root } from "mdast";
import type { Processor } from "unified";
import { EXIT, visit } from "unist-util-visit";
import {
  closesMarkdownContainer,
  findMarkdownContainerExtent,
  parseMarkdownContainerOpen,
  type MarkdownContainerFence,
} from "./markdown-container-fences.js";
import {
  containerDirectiveParts,
  EMPTY_MOUNTED_MESSAGE_DIRECTIVES,
  MESSAGE_DIRECTIVE_MOUNT_LIMIT,
  remarkMessageDirectives,
  type MessageDirectiveRegistry,
  type MountedMessageDirective,
} from "./markdown-message-directives.js";
import {
  remarkCodeFenceRenderers,
  type CodeFenceRendererRegistry,
} from "./markdown-code-fence-renderers.js";
import {
  BARE_FENCE_PATTERN,
  TRAILING_CLOSE_PATTERN,
} from "./markdown-math-fences.js";
import {
  closesAnyIndentMarkdownFence,
  isMarkdownFenceClose,
  isMarkdownListLikeLine,
  MARKDOWN_LIST_MARKER_PATTERN,
  parseAnyIndentMarkdownFenceStart,
  parseMarkdownFenceStart,
  trimMarkdownLineCarriageReturn,
  type MarkdownFence,
} from "./markdown-prompt-blockquote-boundaries.js";

type MarkdownPluginList = NonNullable<ReactMarkdownOptions["remarkPlugins"]>;

export interface MarkdownPieceRenderConfig {
  codeFenceRendererRegistry: CodeFenceRendererRegistry | null;
  components: Components;
  messageDirectiveRegistry: MessageDirectiveRegistry | null;
  rehypePlugins: MarkdownPluginList;
  remarkPlugins: MarkdownPluginList;
  urlTransform: UrlTransform | undefined;
}

interface MarkdownPieceSummary {
  endsOpen: boolean;
  endsWithIndentedCode: boolean;
  hasGlobalConstructs: boolean;
  hasHtml: boolean;
  lastTopLevelType: string | null;
  topLevelCount: number;
}

interface ResolvedMarkdownPieces {
  children: readonly ReactNode[];
  hasHtml: boolean;
  mounts: readonly MountedMessageDirective[];
}

interface MarkdownPieceEntry {
  children: readonly ReactNode[];
  container: MarkdownContainerPiece | null;
  mounts: readonly MountedMessageDirective[];
  source: string;
  summary: MarkdownPieceSummary;
  tagCounts: ReadonlyMap<string, number>;
}

interface MarkdownContainerPiece {
  closer: MarkdownPieceEntry | null;
  inner: readonly MarkdownPieceEntry[];
  opener: MarkdownPieceEntry;
}

interface MarkdownPieceScope {
  mountBase: number;
  offsets: ReadonlyMap<string, number>;
  sourceOffset: number;
  topLevel: boolean;
}

export interface MarkdownPieceCache {
  config: MarkdownPieceRenderConfig | null;
  entries: readonly MarkdownPieceEntry[];
  htmlPrefix: string | null;
  latchedWholeDocumentPrefix: string | null;
  resolved: { body: string; result: ResolvedMarkdownPieces } | null;
}

interface MarkdownPieceSummaryTarget {
  source: string;
  summary: MarkdownPieceSummary;
}

interface ParseMarkdownPieceArgs {
  config: MarkdownPieceRenderConfig;
  indexBase: number;
  offsets: ReadonlyMap<string, number>;
  reusesParsedTree: boolean;
  source: string;
  sourceOffset: number;
}

interface ParsedMarkdownTree {
  messageDirectiveRegistry: MessageDirectiveRegistry | null;
  remarkPlugins: MarkdownPluginList;
  tree: ReturnType<NonNullable<Processor["parser"]>>;
}

const MARKDOWN_BLANK_LINE_PATTERN = /^[ \t]*$/u;
const MARKDOWN_PIECE_START_PATTERN = /^\S/u;
const MARKDOWN_PIECE_LIST_MARKER_PATTERN = /(?:[-*+]|\d{1,9}[.)])(?:\s|$)/uy;
const MARKDOWN_MATH_FLOW_OPEN_PATTERN = /^ {0,3}\$\$[^$]*$/u;
const MARKDOWN_MATH_FLOW_SEQUENCE_PATTERN = /^ {0,3}(\${2,})/u;
const MARKDOWN_MATH_FLOW_CLOSE_PATTERN = /^ {0,3}(\${2,})[ \t]*$/u;
const MARKDOWN_LEADING_WHITESPACE_PATTERN = /^[ \t]/u;
const MARKDOWN_HTML_RAW_OPEN_PATTERN =
  /^<(?:pre|script|style|textarea)(?:[\s>]|$)/iu;
const MARKDOWN_HTML_RAW_CLOSE_PATTERN = /<\/(?:pre|script|style|textarea)>/iu;
const MARKDOWN_HTML_DECLARATION_OPEN_PATTERN = /^<![A-Za-z]/u;
const MARKDOWN_HTML_INDENT_PATTERN = /^ {0,3}/u;
const MARKDOWN_ROOT_KEY_PATTERN = /^(.+)-(\d+)$/u;
const MARKDOWN_LIST_CONTINUATION_TYPES = new Set([
  "footnoteDefinition",
  "list",
]);
const MARKDOWN_GLOBAL_CONSTRUCT_TYPES = new Set([
  "definition",
  "footnoteDefinition",
  "footnoteReference",
]);
const UNKEYED_MARKDOWN_ROOT_NAME = "#unkeyed";
const PARSED_MARKDOWN_SOURCE_BUDGET = 512 * 1024;
const parsedMarkdownTrees = new Map<string, ParsedMarkdownTree>();
let parsedMarkdownSourceLength = 0;
const EMPTY_MARKDOWN_TAG_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_MARKDOWN_PIECE_SUMMARY: MarkdownPieceSummary = {
  endsOpen: false,
  endsWithIndentedCode: false,
  hasGlobalConstructs: false,
  hasHtml: false,
  lastTopLevelType: null,
  topLevelCount: 0,
};
const CONTAINER_MARKDOWN_PIECE_SUMMARY: MarkdownPieceSummary = {
  ...EMPTY_MARKDOWN_PIECE_SUMMARY,
  lastTopLevelType: "containerDirective",
  topLevelCount: 1,
};
const TOP_LEVEL_MARKDOWN_PIECE_SCOPE: MarkdownPieceScope = {
  mountBase: 0,
  offsets: EMPTY_MARKDOWN_TAG_COUNTS,
  sourceOffset: 0,
  topLevel: true,
};

export function findMarkdownPieceCandidates(body: string): readonly number[] {
  const candidates: number[] = [];
  let fence: MarkdownFence | null = null;
  let container: MarkdownContainerFence | null = null;
  let mathOpen = false;
  let previousLineBlank = false;
  let lastNonBlankLine: string | null = null;
  let lineStart = 0;
  while (lineStart < body.length) {
    const newline = body.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? body.length : newline;
    const line = trimMarkdownLineCarriageReturn(body.slice(lineStart, lineEnd));
    const blank = MARKDOWN_BLANK_LINE_PATTERN.test(line);
    if (container !== null) {
      if (closesMarkdownContainer(line, container)) {
        container = null;
      }
    } else if (fence !== null) {
      if (closesAnyIndentMarkdownFence(line, fence)) {
        fence = null;
      }
    } else if (mathOpen) {
      if (BARE_FENCE_PATTERN.test(line) || TRAILING_CLOSE_PATTERN.test(line)) {
        mathOpen = false;
      }
    } else if (!blank) {
      if (
        previousLineBlank &&
        lastNonBlankLine !== null &&
        MARKDOWN_PIECE_START_PATTERN.test(line) &&
        !(
          isMarkdownListLikeLine(lastNonBlankLine) &&
          MARKDOWN_LIST_MARKER_PATTERN.test(line)
        )
      ) {
        candidates.push(lineStart);
      }
      container = parseMarkdownContainerOpen(line);
      fence =
        container === null ? parseAnyIndentMarkdownFenceStart(line) : null;
      if (
        container === null &&
        fence === null &&
        MARKDOWN_MATH_FLOW_OPEN_PATTERN.test(line)
      ) {
        mathOpen = true;
      }
    }
    if (!blank) {
      lastNonBlankLine = line;
    }
    previousLineBlank = blank;
    lineStart = newline === -1 ? body.length : newline + 1;
  }
  return candidates;
}

function markdownNodeSource(node: Nodes, source: string): string | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || end < start) {
    return null;
  }
  return source.slice(start, end);
}

function isIndentedMarkdownCode(slice: string): boolean {
  return (
    parseMarkdownFenceStart(slice) === null &&
    MARKDOWN_LEADING_WHITESPACE_PATTERN.test(slice)
  );
}

function isMarkdownCodeOpen(slice: string): boolean {
  const lines = slice.split("\n");
  const fence = parseMarkdownFenceStart(lines[0] ?? "");
  if (fence === null) {
    return !isIndentedMarkdownCode(slice);
  }
  return lines.length < 2 || !isMarkdownFenceClose(lines.at(-1) ?? "", fence);
}

function isMarkdownMathOpen(slice: string): boolean {
  const lines = slice.split("\n");
  const open = MARKDOWN_MATH_FLOW_SEQUENCE_PATTERN.exec(lines[0] ?? "");
  if (open === null || lines.length < 2) {
    return true;
  }
  const close = MARKDOWN_MATH_FLOW_CLOSE_PATTERN.exec(
    trimMarkdownLineCarriageReturn(lines.at(-1) ?? ""),
  );
  return close === null || close[1]!.length < open[1]!.length;
}

function isMarkdownHtmlOpen(value: string): boolean {
  const html = value.replace(MARKDOWN_HTML_INDENT_PATTERN, "");
  if (MARKDOWN_HTML_RAW_OPEN_PATTERN.test(html)) {
    return !MARKDOWN_HTML_RAW_CLOSE_PATTERN.test(html);
  }
  if (html.startsWith("<!--")) {
    return !html.includes("-->", 4);
  }
  if (html.startsWith("<![CDATA[")) {
    return !html.includes("]]>", 9);
  }
  if (html.startsWith("<?")) {
    return !html.includes("?>", 2);
  }
  if (MARKDOWN_HTML_DECLARATION_OPEN_PATTERN.test(html)) {
    return !html.includes(">", 2);
  }
  return false;
}

function isMarkdownNodeOpen(node: Nodes, source: string): boolean {
  if (node.type === "containerDirective") {
    return !containerDirectiveParts(node, source).closed;
  }
  if (node.type === "html") {
    return isMarkdownHtmlOpen(node.value);
  }
  if (node.type !== "code" && node.type !== "math") {
    return false;
  }
  const slice = markdownNodeSource(node, source);
  if (slice === null) {
    return true;
  }
  return node.type === "code"
    ? isMarkdownCodeOpen(slice)
    : isMarkdownMathOpen(slice);
}

function markdownLastDescendantChainIsOpen(
  tree: Root,
  source: string,
): boolean {
  let node: Nodes | undefined = tree.children[tree.children.length - 1];
  while (node !== undefined) {
    if (isMarkdownNodeOpen(node, source)) {
      return true;
    }
    node =
      "children" in node ? node.children[node.children.length - 1] : undefined;
  }
  return false;
}

function markdownTreeHasGlobalConstructs(tree: Root): boolean {
  let found = false;
  visit(tree, (node) => {
    if (MARKDOWN_GLOBAL_CONSTRUCT_TYPES.has(node.type)) {
      found = true;
      return EXIT;
    }
    return undefined;
  });
  return found;
}

function markdownTreeHasHtml(tree: Root): boolean {
  let found = false;
  visit(tree, "html", () => {
    found = true;
    return EXIT;
  });
  return found;
}

function endsWithIndentedMarkdownCode(tree: Root, source: string): boolean {
  const last = tree.children[tree.children.length - 1];
  if (last?.type !== "code") {
    return false;
  }
  const slice = markdownNodeSource(last, source);
  return slice === null || isIndentedMarkdownCode(slice);
}

function remarkMarkdownPieceSummary(target: MarkdownPieceSummaryTarget) {
  return (tree: Root): void => {
    const { source } = target;
    target.summary = {
      endsOpen: markdownLastDescendantChainIsOpen(tree, source),
      endsWithIndentedCode: endsWithIndentedMarkdownCode(tree, source),
      hasGlobalConstructs:
        (source.includes("]:") || source.includes("[^")) &&
        markdownTreeHasGlobalConstructs(tree),
      hasHtml: source.includes("<") && markdownTreeHasHtml(tree),
      lastTopLevelType: tree.children[tree.children.length - 1]?.type ?? null,
      topLevelCount: tree.children.length,
    };
  };
}

function remarkReuseParsedTree(
  this: Processor,
  config: MarkdownPieceRenderConfig,
): void {
  const parse = this.parser!;
  this.parser = (document, file) => {
    if (document.length > PARSED_MARKDOWN_SOURCE_BUDGET) {
      return parse(document, file);
    }
    const cached = parsedMarkdownTrees.get(document);
    if (cached !== undefined) {
      parsedMarkdownTrees.delete(document);
      parsedMarkdownSourceLength -= document.length;
    }
    const tree =
      cached !== undefined &&
      cached.remarkPlugins === config.remarkPlugins &&
      cached.messageDirectiveRegistry === config.messageDirectiveRegistry
        ? cached.tree
        : parse(document, file);
    parsedMarkdownTrees.set(document, {
      messageDirectiveRegistry: config.messageDirectiveRegistry,
      remarkPlugins: config.remarkPlugins,
      tree,
    });
    parsedMarkdownSourceLength += document.length;
    for (const oldest of parsedMarkdownTrees.keys()) {
      if (parsedMarkdownSourceLength <= PARSED_MARKDOWN_SOURCE_BUDGET) break;
      parsedMarkdownTrees.delete(oldest);
      parsedMarkdownSourceLength -= oldest.length;
    }
    return structuredClone(tree);
  };
}

function markdownRootChildren(element: ReactElement): readonly ReactNode[] {
  if (element.type !== Fragment) {
    return [element];
  }
  const { children } = element.props as { children?: ReactNode };
  if (children === undefined || children === null) {
    return [];
  }
  return Array.isArray(children) ? children : [children];
}

function parseMarkdownRootKey(
  key: string | null,
): { count: number; name: string } | null {
  if (key === null) {
    return null;
  }
  const match = MARKDOWN_ROOT_KEY_PATTERN.exec(key);
  if (match === null) {
    return null;
  }
  return { count: Number(match[2]), name: match[1]! };
}

function rekeyMarkdownRootChildren(
  children: readonly ReactNode[],
  offsets: ReadonlyMap<string, number>,
): { children: readonly ReactNode[]; tagCounts: ReadonlyMap<string, number> } {
  const tagCounts = new Map<string, number>();
  const rekeyed = children.map((child) => {
    if (!isValidElement(child)) {
      return child;
    }
    const parsedKey = parseMarkdownRootKey(child.key);
    if (child.key !== null && parsedKey === null) {
      return child;
    }
    const name = parsedKey?.name ?? UNKEYED_MARKDOWN_ROOT_NAME;
    const count = tagCounts.get(name) ?? 0;
    tagCounts.set(name, count + 1);
    const documentCount = count + (offsets.get(name) ?? 0);
    if (parsedKey !== null && documentCount === parsedKey.count) {
      return child;
    }
    return cloneElement(child, { key: `${name}-${documentCount}` });
  });
  return { children: rekeyed, tagCounts };
}

function parseMarkdownPiece({
  config,
  indexBase,
  offsets,
  reusesParsedTree,
  source,
  sourceOffset,
}: ParseMarkdownPieceArgs): MarkdownPieceEntry {
  const summaryTarget: MarkdownPieceSummaryTarget = {
    source,
    summary: EMPTY_MARKDOWN_PIECE_SUMMARY,
  };
  const mounts: MountedMessageDirective[] = [];
  const remarkPlugins: MarkdownPluginList = [
    [remarkMarkdownPieceSummary, summaryTarget],
    ...config.remarkPlugins,
  ];
  if (config.messageDirectiveRegistry !== null) {
    remarkPlugins.push([
      remarkMessageDirectives,
      {
        indexBase,
        limit: Math.max(0, MESSAGE_DIRECTIVE_MOUNT_LIMIT - indexBase),
        mounts,
        registry: config.messageDirectiveRegistry,
      },
    ]);
  }
  if (config.codeFenceRendererRegistry !== null) {
    remarkPlugins.push([
      remarkCodeFenceRenderers,
      { registry: config.codeFenceRendererRegistry, sourceOffset },
    ]);
  }
  remarkPlugins.push(() => (tree: Root) => {
    visit(tree, "image", (node) => {
      if (node.position?.start.offset === undefined) return;
      node.data ??= {};
      node.data.hProperties = {
        ...node.data.hProperties,
        "data-markdown-image-offset": sourceOffset + node.position.start.offset,
      };
    });
  });
  if (reusesParsedTree) {
    remarkPlugins.push([remarkReuseParsedTree, config]);
  }
  const element = ReactMarkdown({
    children: source,
    components: config.components,
    rehypePlugins: config.rehypePlugins,
    remarkPlugins,
    urlTransform: config.urlTransform,
  });
  const { children, tagCounts } = rekeyMarkdownRootChildren(
    markdownRootChildren(element),
    offsets,
  );
  return {
    children,
    container: null,
    mounts: mounts.length === 0 ? EMPTY_MOUNTED_MESSAGE_DIRECTIVES : mounts,
    source,
    summary: summaryTarget.summary,
    tagCounts,
  };
}

function markdownPieceNeedsMerge(
  summary: MarkdownPieceSummary,
  body: string,
  end: number,
): boolean {
  if (summary.endsOpen || summary.endsWithIndentedCode) {
    return true;
  }
  if (
    summary.lastTopLevelType === null ||
    !MARKDOWN_LIST_CONTINUATION_TYPES.has(summary.lastTopLevelType)
  ) {
    return false;
  }
  MARKDOWN_PIECE_LIST_MARKER_PATTERN.lastIndex = end;
  return MARKDOWN_PIECE_LIST_MARKER_PATTERN.test(body);
}

function addMarkdownTagCounts(
  target: Map<string, number>,
  tagCounts: ReadonlyMap<string, number>,
): void {
  for (const [name, count] of tagCounts) {
    target.set(name, (target.get(name) ?? 0) + count);
  }
}

interface ResolveMarkdownContainerPieceArgs {
  body: string;
  config: MarkdownPieceRenderConfig;
  mountBase: number;
  offsets: ReadonlyMap<string, number>;
  previous: MarkdownPieceEntry | undefined;
  sourceOffset: number;
  start: number;
}

function resolveMarkdownContainerPiece({
  body,
  config,
  mountBase,
  offsets,
  previous,
  sourceOffset,
  start,
}: ResolveMarkdownContainerPieceArgs): MarkdownPieceEntry | null {
  const extent = findMarkdownContainerExtent(body, start);
  if (extent === null) {
    return null;
  }
  const source = body.slice(start, extent.end);
  const previousContainer = previous?.container ?? null;
  if (previous !== undefined && previousContainer !== null) {
    if (previous.source === source) {
      return previous;
    }
  }
  const reusesOpener = previousContainer?.opener.source === extent.opener;
  const opener =
    reusesOpener && previousContainer !== null
      ? previousContainer.opener
      : parseMarkdownPiece({
          config,
          indexBase: mountBase,
          offsets,
          reusesParsedTree: false,
          source: extent.opener,
          sourceOffset,
        });
  if (
    opener.summary.topLevelCount !== 1 ||
    opener.summary.lastTopLevelType !== "containerDirective"
  ) {
    return null;
  }
  const partOffsets = new Map(offsets);
  addMarkdownTagCounts(partOffsets, opener.tagCounts);
  const inner = resolveIncrementalMarkdownPieceEntries(
    config,
    body.slice(extent.innerStart, extent.innerEnd),
    reusesOpener && previousContainer !== null ? previousContainer.inner : [],
    {
      mountBase: mountBase + opener.mounts.length,
      offsets: partOffsets,
      sourceOffset: sourceOffset + extent.innerStart - start,
      topLevel: false,
    },
  );
  if (inner === null) {
    return {
      children: [],
      container: null,
      mounts: EMPTY_MOUNTED_MESSAGE_DIRECTIVES,
      source,
      summary: {
        ...CONTAINER_MARKDOWN_PIECE_SUMMARY,
        hasGlobalConstructs: true,
      },
      tagCounts: EMPTY_MARKDOWN_TAG_COUNTS,
    };
  }
  let closerMountBase = mountBase + opener.mounts.length;
  for (const entry of inner) {
    addMarkdownTagCounts(partOffsets, entry.tagCounts);
    closerMountBase += entry.mounts.length;
  }
  const closer =
    extent.closer === null
      ? null
      : parseMarkdownPiece({
          config,
          indexBase: closerMountBase,
          offsets: partOffsets,
          reusesParsedTree: false,
          source: extent.closer,
          sourceOffset: sourceOffset + extent.innerEnd - start,
        });
  const parts =
    closer === null ? [opener, ...inner] : [opener, ...inner, closer];
  const joined = joinMarkdownPieceEntries(parts);
  return {
    children: joined.children,
    container: { closer, inner, opener },
    mounts: joined.mounts,
    source,
    summary: { ...CONTAINER_MARKDOWN_PIECE_SUMMARY, hasHtml: joined.hasHtml },
    tagCounts: joined.tagCounts,
  };
}

function resolveIncrementalMarkdownPieceEntries(
  config: MarkdownPieceRenderConfig,
  body: string,
  previousEntries: readonly MarkdownPieceEntry[],
  scope: MarkdownPieceScope,
): readonly MarkdownPieceEntry[] | null {
  const candidates = findMarkdownPieceCandidates(body);
  const entries: MarkdownPieceEntry[] = [];
  const offsets = new Map(scope.offsets);
  let mountCount = scope.mountBase;
  let reusingPreviousEntries = true;
  let start = 0;
  let endIndex = 0;
  while (start < body.length) {
    while (endIndex < candidates.length && candidates[endIndex]! <= start) {
      endIndex += 1;
    }
    const previous = reusingPreviousEntries
      ? previousEntries[entries.length]
      : undefined;
    let entry = scope.topLevel
      ? resolveMarkdownContainerPiece({
          body,
          config,
          mountBase: mountCount,
          offsets,
          previous,
          sourceOffset: scope.sourceOffset + start,
          start,
        })
      : null;
    if (entry === null) {
      const previousMatches =
        previous !== undefined && body.startsWith(previous.source, start);
      if (previousMatches) {
        const previousEnd = start + previous.source.length;
        let previousEndIndex = endIndex;
        while (
          previousEndIndex < candidates.length &&
          candidates[previousEndIndex]! < previousEnd
        ) {
          previousEndIndex += 1;
        }
        if ((candidates[previousEndIndex] ?? body.length) === previousEnd) {
          endIndex = previousEndIndex;
        } else if (previous.summary.endsOpen) {
          endIndex = candidates.length;
        }
      }
      let end = candidates[endIndex] ?? body.length;
      entry =
        previousMatches && start + previous.source.length === end
          ? previous
          : parseMarkdownPiece({
              config,
              indexBase: mountCount,
              offsets,
              reusesParsedTree: false,
              source: body.slice(start, end),
              sourceOffset: scope.sourceOffset + start,
            });
      let merges = 0;
      while (
        !entry.summary.hasGlobalConstructs &&
        end < body.length &&
        markdownPieceNeedsMerge(entry.summary, body, end)
      ) {
        merges += 1;
        endIndex = merges === 1 ? endIndex + 1 : candidates.length;
        end = candidates[endIndex] ?? body.length;
        entry = parseMarkdownPiece({
          config,
          indexBase: mountCount,
          offsets,
          reusesParsedTree: false,
          source: body.slice(start, end),
          sourceOffset: scope.sourceOffset + start,
        });
      }
    }
    if (entry.summary.hasGlobalConstructs) {
      return null;
    }
    if (entry !== previous) {
      reusingPreviousEntries = false;
    }
    entries.push(entry);
    addMarkdownTagCounts(offsets, entry.tagCounts);
    mountCount += entry.mounts.length;
    start += entry.source.length;
  }
  return entries;
}

interface JoinedMarkdownPieceEntries {
  children: readonly ReactNode[];
  hasHtml: boolean;
  mounts: readonly MountedMessageDirective[];
  tagCounts: ReadonlyMap<string, number>;
}

function joinMarkdownPieceEntries(
  entries: readonly MarkdownPieceEntry[],
): JoinedMarkdownPieceEntries {
  const children: ReactNode[] = [];
  const mounts: MountedMessageDirective[] = [];
  const tagCounts = new Map<string, number>();
  let hasHtml = false;
  for (const entry of entries) {
    hasHtml ||= entry.summary.hasHtml;
    if (entry.children.length > 0) {
      if (children.length > 0) {
        children.push("\n");
      }
      children.push(...entry.children);
    }
    mounts.push(...entry.mounts);
    addMarkdownTagCounts(tagCounts, entry.tagCounts);
  }
  return {
    children,
    hasHtml,
    mounts: mounts.length === 0 ? EMPTY_MOUNTED_MESSAGE_DIRECTIVES : mounts,
    tagCounts,
  };
}

function buildResolvedMarkdownPieces(
  entries: readonly MarkdownPieceEntry[],
): ResolvedMarkdownPieces {
  const { children, hasHtml, mounts } = joinMarkdownPieceEntries(entries);
  return { children, hasHtml, mounts };
}

export function createMarkdownPieceCache(): MarkdownPieceCache {
  return {
    config: null,
    entries: [],
    htmlPrefix: null,
    latchedWholeDocumentPrefix: null,
    resolved: null,
  };
}

export function resolveMarkdownPieces(
  cache: MarkdownPieceCache,
  config: MarkdownPieceRenderConfig,
  body: string,
): ResolvedMarkdownPieces {
  if (cache.config !== config) {
    cache.config = config;
    cache.entries = [];
    cache.htmlPrefix = null;
    cache.latchedWholeDocumentPrefix = null;
    cache.resolved = null;
  }
  if (cache.resolved !== null && cache.resolved.body === body) {
    return cache.resolved.result;
  }
  const previousEntries = cache.entries;
  const latchedPrefix = cache.latchedWholeDocumentPrefix;
  const keepsLatchedPrefix =
    latchedPrefix !== null && body.startsWith(latchedPrefix);
  const attemptsPieces = previousEntries.length > 0 && !keepsLatchedPrefix;
  let entries = attemptsPieces
    ? resolveIncrementalMarkdownPieceEntries(
        config,
        body,
        previousEntries,
        TOP_LEVEL_MARKDOWN_PIECE_SCOPE,
      )
    : null;
  if (entries === null) {
    const entry = parseMarkdownPiece({
      config,
      indexBase: 0,
      offsets: EMPTY_MARKDOWN_TAG_COUNTS,
      reusesParsedTree: previousEntries.length === 0,
      source: body,
      sourceOffset: 0,
    });
    entries = [entry];
    cache.latchedWholeDocumentPrefix = keepsLatchedPrefix
      ? latchedPrefix
      : attemptsPieces || entry.summary.hasGlobalConstructs
        ? body
        : null;
  } else {
    cache.latchedWholeDocumentPrefix = null;
  }
  const result = buildResolvedMarkdownPieces(entries);
  cache.entries = entries;
  cache.resolved = { body, result };
  return result;
}

export function resolveMarkdownPiecesUnlessHtml(
  cache: MarkdownPieceCache,
  config: MarkdownPieceRenderConfig,
  body: string,
): ResolvedMarkdownPieces | null {
  if (
    cache.config === config &&
    cache.htmlPrefix !== null &&
    body.startsWith(cache.htmlPrefix)
  ) {
    return null;
  }
  const resolved = resolveMarkdownPieces(cache, config, body);
  if (!resolved.hasHtml) {
    cache.htmlPrefix = null;
    return resolved;
  }
  cache.htmlPrefix = body;
  return null;
}
