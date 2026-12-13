/**
 * Fail-closed host egress policy evaluation and deterministic second-layer PHI/PII scrubbing
 * for outbound relay snapshots, `.state/relay-inbox.json` / `.state/relay-followups.json`
 * exports, and relay MCP tool responses.
 *
 * Rules in `relay.egress.rules` are evaluated in order (first match wins); when an item or
 * follow-up spans multiple signals/anchors, the strictest mode across all of them applies
 * (`allow` < `scrub_local` < `metadata_only` < `block`).
 */
import { type EgressMode, type Priority, rank, type RelayEgress } from "./config";
import type { Followups, Loop } from "./followups";
import type { InboxItem, InboxSignal, SkippedSignal } from "./inbox";
import { clip, joinSummary } from "./llm";
import type {
  RelayInboxItem,
  RelayInboxSignal,
  RelaySnapshotItem,
  RelaySnapshotPayload,
} from "./relay";

export type EgressTarget = {
  kind?: string;
  source?: string;
  channel?: string;
  mcpTool?: string;
};

export type RedactionCounts = Record<string, number>;

export type ScrubResult = {
  text: string;
  redactions: number;
  byType: RedactionCounts;
};

export type RelaySkippedSignal = Omit<SkippedSignal, "author"> & {
  author?: string;
};

export const DEIDENTIFICATION_PROMPT = [
  "## De-identification",
  "",
  'This host\'s outbound relay uses `scrub_local` egress. Never copy or paraphrase raw PHI/PII into `title`, `summary`, or `items[].reason`. Omit or generalize patient names, MRNs/patient IDs, dates of birth, phone numbers, email addresses, SSNs, street addresses, and clinical specifics (diagnoses, lab values, medications, procedures). Refer to people by role (e.g. "a patient", "a teammate") and describe only the operational action needed.',
].join("\n");

const MODE_STRICTNESS: Record<EgressMode, number> = {
  allow: 0,
  scrub_local: 1,
  metadata_only: 2,
  block: 3,
};

export function strictestMode(
  modes: readonly EgressMode[],
  fallback: EgressMode = "allow",
): EgressMode {
  if (!modes.length) return fallback;
  return modes.reduce((a, b) => (MODE_STRICTNESS[b] > MODE_STRICTNESS[a] ? b : a));
}

export function hasScrubLocal(egress?: RelayEgress): boolean {
  if (!egress) return false;
  return (
    egress.default_mode === "scrub_local" || egress.rules.some((r) => r.mode === "scrub_local")
  );
}

export function hasActiveEgress(egress?: RelayEgress): boolean {
  if (!egress) return false;
  return (
    egress.default_mode !== "allow" ||
    egress.rules.some((r) => r.mode !== "allow") ||
    egress.custom_patterns.length > 0
  );
}

const normalizeChannel = (channel: string): string =>
  channel.trim().replace(/^#/, "").toLowerCase();

function sourcePatternMatches(pattern: string, kind?: string, source?: string): boolean {
  const needle = pattern.trim().toLowerCase();
  if (!needle) return false;
  if (needle.includes("/")) {
    const full = kind && source ? `${kind}/${source}`.toLowerCase() : (source ?? "").toLowerCase();
    return full === needle;
  }
  return (
    (kind !== undefined && kind.toLowerCase() === needle) ||
    (source !== undefined && source.toLowerCase() === needle)
  );
}

function mcpToolPatternMatches(pattern: string, tool: string): boolean {
  const needle = pattern.trim().toLowerCase();
  const target = tool.trim().toLowerCase();
  if (needle.endsWith("*")) return target.startsWith(needle.slice(0, -1));
  return target === needle;
}

/**
 * Returns the mode of the first rule that explicitly specifies `mcp_tools` matching `mcpTool`
 * (and has no `sources` or `channels` restriction), or `undefined` if no tool-only rule matches.
 */
export function resolveExplicitMcpToolMode(
  egress: RelayEgress | undefined,
  mcpTool: string,
): EgressMode | undefined {
  if (!egress) return undefined;
  for (const rule of egress.rules) {
    if (!rule.mcp_tools || rule.sources || rule.channels) continue;
    if (rule.mcp_tools.some((p) => mcpToolPatternMatches(p, mcpTool))) return rule.mode;
  }
  return undefined;
}

/**
 * Resolves the effective egress mode for `target` using ordered first-match rules in
 * `egress.rules`, falling back to `egress.default_mode` (or `"allow"` when unconfigured).
 */
export function resolveEgressMode(
  egress: RelayEgress | undefined,
  target: EgressTarget,
): EgressMode {
  if (!egress) return "allow";
  for (const rule of egress.rules) {
    if (rule.sources) {
      if (
        (!target.kind && !target.source) ||
        !rule.sources.some((p) => sourcePatternMatches(p, target.kind, target.source))
      ) {
        continue;
      }
    }
    if (rule.channels) {
      if (!target.channel) continue;
      const ch = normalizeChannel(target.channel);
      if (!rule.channels.some((c) => normalizeChannel(c) === ch)) continue;
    }
    if (rule.mcp_tools) {
      if (!target.mcpTool) continue;
      if (!rule.mcp_tools.some((p) => mcpToolPatternMatches(p, target.mcpTool!))) continue;
    }
    return rule.mode;
  }
  return egress.default_mode;
}

/**
 * Fail-closed egress check for `slack_search`. When `channel` is omitted (workspace-wide search),
 * returns the strictest mode across the workspace-level mode and any channel-scoped rule for that
 * workspace so a blocked or metadata-only channel cannot be read via an unfiltered search.
 */
export function resolveSlackSearchMode(
  egress: RelayEgress | undefined,
  source: string,
  channel?: string,
): EgressMode {
  if (!egress) return "allow";
  if (channel) {
    return resolveEgressMode(egress, {
      kind: "slack",
      source,
      channel,
      mcpTool: "slack_search",
    });
  }
  const base = resolveEgressMode(egress, {
    kind: "slack",
    source,
    mcpTool: "slack_search",
  });
  const channelRuleModes: EgressMode[] = [];
  for (const rule of egress.rules) {
    if (!rule.channels) continue;
    if (rule.sources && !rule.sources.some((p) => sourcePatternMatches(p, "slack", source))) {
      continue;
    }
    if (rule.mcp_tools && !rule.mcp_tools.some((p) => mcpToolPatternMatches(p, "slack_search"))) {
      continue;
    }
    channelRuleModes.push(rule.mode);
  }
  return strictestMode([base, ...channelRuleModes], egress.default_mode);
}

export function egressBlockedError(detail: string): string {
  return `egress_blocked: ${detail}`;
}

type Redactor = {
  type: string;
  pattern: RegExp;
  placeholder: string;
};

const BUILTIN_REDACTORS: readonly Redactor[] = [
  {
    type: "ssn",
    pattern:
      /\b(?:\d{3}[-\s]\d{2}[-\s]\d{4}|(?:ssn|social\s+security(?:\s*(?:no|num|number|#))?)\s*[:=#-]?\s*\d{9})\b/gi,
    placeholder: "[REDACTED_SSN]",
  },
  {
    type: "id",
    pattern:
      /\b(?:(?:mrn|medical\s+record(?:\s*(?:no|num|number|#))?|patient[\s_-]*(?:id|no|num|number|#)|chart[\s_-]*(?:id|no|num|number|#)|acct[\s_-]*(?:no|num|number|#)|member[\s_-]*(?:id|no|num|number|#))\s*[:=#-]?\s*[A-Z0-9][A-Z0-9-]{3,19}|(?:MRN|PAT|PT)[-_#]?\d{4,12})\b/gi,
    placeholder: "[REDACTED_ID]",
  },
  {
    type: "dob",
    pattern:
      /\b(?:dob|date\s+of\s+birth|birth\s*date|born(?:\s+on)?)\s*[:=#-]?\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{2,4})\b/gi,
    placeholder: "[REDACTED_DOB]",
  },
  {
    type: "email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    placeholder: "[REDACTED_EMAIL]",
  },
  {
    type: "phone",
    pattern: /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\b\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g,
    placeholder: "[REDACTED_PHONE]",
  },
  {
    type: "address",
    pattern:
      /\b\d{1,6}\s+(?:[NESW]\.?\s+)?(?:[A-Za-z0-9.'-]+\s+){1,4}(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Court|Ct|Way|Place|Pl|Circle|Cir|Parkway|Pkwy|Terrace|Ter|Highway|Hwy)\.?(?:\s+(?:Apt|Suite|Ste|Unit|#)\s*[A-Za-z0-9-]+)?\b/gi,
    placeholder: "[REDACTED_ADDRESS]",
  },
];

function toGlobalRegex(re: RegExp): RegExp {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

export function mergeRedactions(target: RedactionCounts, delta: RedactionCounts): void {
  for (const [k, v] of Object.entries(delta)) {
    if (v > 0) target[k] = (target[k] ?? 0) + v;
  }
}

export function totalRedactions(counts: RedactionCounts): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

/**
 * Deterministic second-layer PHI/PII scrubber. Applies `custom_patterns` first (so host-specific
 * placeholders win), then built-in SSN, MRN/patient ID, DOB, email, phone, and street address
 * patterns, returning the scrubbed text and per-type redaction counts.
 */
export function scrubText(text: string, egress?: RelayEgress): ScrubResult {
  if (!text) return { text, redactions: 0, byType: {} };
  const byType: RedactionCounts = {};
  let out = text;

  for (const custom of egress?.custom_patterns ?? []) {
    const re = toGlobalRegex(custom.pattern);
    let count = 0;
    out = out.replace(re, () => {
      count++;
      return custom.placeholder;
    });
    if (count > 0) byType.custom = (byType.custom ?? 0) + count;
  }

  for (const redactor of BUILTIN_REDACTORS) {
    const re = toGlobalRegex(redactor.pattern);
    let count = 0;
    out = out.replace(re, () => {
      count++;
      return redactor.placeholder;
    });
    if (count > 0) byType[redactor.type] = (byType[redactor.type] ?? 0) + count;
  }

  return { text: out, redactions: totalRedactions(byType), byType };
}

function capitalize(s: string): string {
  return s ? `${s[0]!.toUpperCase()}${s.slice(1)}` : s;
}

export function metadataOnlyReason(priority: Priority, channel?: string): string {
  const where = channel ? ` in ${channel}` : "";
  return `${capitalize(priority)}-priority item${where} (redacted on host; inspect locally)`;
}

export function metadataOnlyFollowupAsk(priority: Priority, channel?: string): string {
  const where = channel ? ` in ${channel}` : "";
  return `${capitalize(priority)}-priority follow-up${where} (redacted on host; inspect locally)`;
}

export function itemEgressMode(
  egress: RelayEgress | undefined,
  signals: readonly Pick<InboxSignal, "kind" | "source" | "channel">[],
): EgressMode {
  if (!egress) return "allow";
  return strictestMode(
    signals.map((s) =>
      resolveEgressMode(egress, { kind: s.kind, source: s.source, channel: s.channel }),
    ),
    egress.default_mode,
  );
}

export function loopEgressMode(egress: RelayEgress | undefined, loop: Loop): EgressMode {
  if (!egress) return "allow";
  return strictestMode(
    loop.anchors.map((a) =>
      resolveEgressMode(egress, { kind: a.kind, source: a.source, channel: a.channel }),
    ),
    egress.default_mode,
  );
}

function stripSignalForMetadataOnly(s: InboxSignal): RelayInboxSignal {
  return {
    key: s.key,
    kind: s.kind,
    source: s.source,
    channel: s.channel,
    ts: s.ts,
    time: s.time,
    ...(s.url ? { url: s.url } : {}),
  };
}

function scrubSignalForScrubLocal(
  s: InboxSignal,
  egress: RelayEgress | undefined,
  redactions: RedactionCounts,
): RelayInboxSignal {
  const author = scrubText(s.author, egress);
  mergeRedactions(redactions, author.byType);
  const { text: _droppedText, ...rest } = s;
  return {
    ...rest,
    author: author.text,
  };
}

/** Applies the egress policy to one `InboxItem` for `.state/relay-inbox.json` or MCP output. */
export function applyEgressToInboxItem(
  item: InboxItem,
  egress?: RelayEgress,
): { item?: RelayInboxItem; mode: EgressMode; redactions: RedactionCounts } {
  const mode = itemEgressMode(egress, item.signals);
  const redactions: RedactionCounts = {};
  if (mode === "block") return { mode, redactions };
  if (mode === "allow") return { item, mode, redactions };

  if (mode === "metadata_only") {
    const primary = item.signals[0];
    const source = primary ? `${primary.kind}/${primary.source}` : undefined;
    const channel = primary?.channel;
    const url = item.signals.findLast((s) => s.url)?.url;
    return {
      mode,
      redactions,
      item: {
        key: item.key,
        at: item.at,
        priority: item.priority,
        category: item.category,
        ...(source ? { source } : {}),
        ...(channel ? { channel } : {}),
        ...(url ? { url } : {}),
        reason: metadataOnlyReason(item.priority, channel),
        notified: item.notified,
        ...(item.repeat ? { repeat: true as const } : {}),
        actions: [],
        signals: item.signals.map(stripSignalForMetadataOnly),
      },
    };
  }

  // scrub_local
  const reason = scrubText(item.reason, egress);
  mergeRedactions(redactions, reason.byType);
  const signals = item.signals.map((s) => scrubSignalForScrubLocal(s, egress, redactions));
  let research = item.research;
  if (research) {
    const findings = scrubText(research.findings, egress);
    const nextAction = scrubText(research.next_action, egress);
    mergeRedactions(redactions, findings.byType);
    mergeRedactions(redactions, nextAction.byType);
    research = { ...research, findings: findings.text, next_action: nextAction.text };
  }
  return {
    mode,
    redactions,
    item: {
      ...item,
      reason: reason.text,
      ...(research ? { research } : {}),
      signals,
    },
  };
}

/** Applies the egress policy to one `SkippedSignal` for relay MCP output. */
export function applyEgressToSkippedSignal(
  entry: SkippedSignal,
  egress?: RelayEgress,
): { entry?: RelaySkippedSignal; mode: EgressMode; redactions: RedactionCounts } {
  const mode = resolveEgressMode(egress, {
    kind: entry.kind,
    source: entry.source,
    channel: entry.channel,
  });
  const redactions: RedactionCounts = {};
  if (mode === "block") return { mode, redactions };
  if (mode === "allow") return { entry, mode, redactions };
  if (mode === "metadata_only") {
    const { author: _droppedAuthor, ...rest } = entry;
    return { entry: rest, mode, redactions };
  }
  const author = scrubText(entry.author, egress);
  mergeRedactions(redactions, author.byType);
  return { entry: { ...entry, author: author.text }, mode, redactions };
}

/** Applies the egress policy to one follow-up `Loop`. */
export function applyEgressToLoop(
  loop: Loop,
  egress?: RelayEgress,
): { loop?: Loop; mode: EgressMode; redactions: RedactionCounts } {
  const mode = loopEgressMode(egress, loop);
  const redactions: RedactionCounts = {};
  if (mode === "block") return { mode, redactions };
  if (mode === "allow") return { loop, mode, redactions };

  if (mode === "metadata_only") {
    const primary = loop.anchors[0];
    const { prs: _droppedPrs, ...rest } = loop;
    return {
      mode,
      redactions,
      loop: {
        ...rest,
        ask: metadataOnlyFollowupAsk(loop.priority, primary?.channel),
      },
    };
  }

  // scrub_local
  const ask = scrubText(loop.ask, egress);
  mergeRedactions(redactions, ask.byType);
  return {
    mode,
    redactions,
    loop: {
      ...loop,
      ask: ask.text,
    },
  };
}

/** Applies the egress policy to a map of open follow-ups. */
export function applyEgressToFollowups(
  open: Followups,
  egress?: RelayEgress,
): {
  open: Record<string, Loop>;
  redactions: RedactionCounts;
  blocked: number;
  metadataOnly: number;
} {
  const out: Record<string, Loop> = {};
  const redactions: RedactionCounts = {};
  let blocked = 0;
  let metadataOnly = 0;
  for (const [id, loop] of Object.entries(open)) {
    const res = applyEgressToLoop(loop, egress);
    mergeRedactions(redactions, res.redactions);
    if (res.mode === "block") {
      blocked++;
      continue;
    }
    if (res.mode === "metadata_only") metadataOnly++;
    if (res.loop) out[id] = res.loop;
  }
  return { open: out, redactions, blocked, metadataOnly };
}

function applyEgressToSnapshotItem(
  item: RelaySnapshotItem,
  egress?: RelayEgress,
): { item?: RelaySnapshotItem; mode: EgressMode; redactions: RedactionCounts } {
  const mode = itemEgressMode(egress, item.signals);
  const redactions: RedactionCounts = {};
  if (mode === "block") return { mode, redactions };
  if (mode === "allow") return { item, mode, redactions };

  if (mode === "metadata_only") {
    const primary = item.signals[0];
    const source = primary ? `${primary.kind}/${primary.source}` : undefined;
    const channel = primary?.channel;
    const url = item.signals.findLast((s) => s.url)?.url;
    return {
      mode,
      redactions,
      item: {
        key: item.key,
        priority: item.priority,
        category: item.category,
        ...(source ? { source } : {}),
        ...(channel ? { channel } : {}),
        ...(url ? { url } : {}),
        reason: metadataOnlyReason(item.priority, channel),
        ...(item.repeat ? { repeat: true as const } : {}),
        signals: item.signals.map((s) => stripSignalForMetadataOnly(s as InboxSignal)),
      },
    };
  }

  // scrub_local
  const reason = scrubText(item.reason, egress);
  mergeRedactions(redactions, reason.byType);
  const signals = item.signals.map((s) =>
    scrubSignalForScrubLocal({ ...s, author: s.author ?? "" }, egress, redactions),
  );
  return {
    mode,
    redactions,
    item: {
      ...item,
      reason: reason.text,
      signals,
    },
  };
}

/**
 * Applies the egress policy to a full `RelaySnapshotPayload`. Whenever any item is `block` or
 * `metadata_only`, `title` and `summary` are rebuilt deterministically from post-egress items so
 * LLM headlines never leak content from blocked or redacted channels.
 */
export function applyEgressToSnapshot(
  payload: RelaySnapshotPayload,
  egress?: RelayEgress,
): {
  payload: RelaySnapshotPayload;
  redactions: RedactionCounts;
  blockedItems: number;
  metadataOnlyItems: number;
} {
  if (!egress) {
    return { payload, redactions: {}, blockedItems: 0, metadataOnlyItems: 0 };
  }

  const redactions: RedactionCounts = {};
  let blockedItems = 0;
  let metadataOnlyItems = 0;
  let scrubbedItems = 0;
  const items: RelaySnapshotItem[] = [];

  for (const item of payload.items) {
    const res = applyEgressToSnapshotItem(item, egress);
    mergeRedactions(redactions, res.redactions);
    if (res.mode === "block") {
      blockedItems++;
      continue;
    }
    if (res.mode === "metadata_only") metadataOnlyItems++;
    if (res.mode === "scrub_local") scrubbedItems++;
    if (res.item) items.push(res.item);
  }

  const followupsRes = applyEgressToFollowups(payload.followups, egress);
  mergeRedactions(redactions, followupsRes.redactions);

  const still: RelaySnapshotPayload["still"] = [];
  for (const entry of payload.still) {
    const loop = payload.followups[entry.id];
    const mode = loop ? loopEgressMode(egress, loop) : egress.default_mode;
    if (mode === "block") continue;
    if (mode === "metadata_only") {
      const primary = loop?.anchors[0];
      still.push({
        ...entry,
        line: metadataOnlyFollowupAsk(entry.priority, primary?.channel),
      });
    } else if (mode === "scrub_local") {
      const line = scrubText(entry.line, egress);
      mergeRedactions(redactions, line.byType);
      still.push({ ...entry, line: line.text });
    } else {
      still.push(entry);
    }
  }

  let priority = payload.priority;
  let title = payload.title;
  let summary = payload.summary;

  if (blockedItems > 0 || metadataOnlyItems > 0) {
    // Rebuild headline/summary strictly from post-egress items so nothing from blocked or
    // metadata_only sources can leak through LLM-authored top-level strings.
    priority = items.reduce<Priority>(
      (p, i) => (!i.repeat && rank(i.priority) > rank(p) ? i.priority : p),
      "none",
    );
    if (items.length === 0) {
      title = "";
      summary = "";
    } else {
      const top = items.find((i) => !i.repeat && i.priority === priority) ?? items[0]!;
      title = clip(top.reason, 60);
      summary = joinSummary(items.map((i) => clip(i.reason, 80)));
    }
  }

  if (scrubbedItems > 0 || egress.default_mode === "scrub_local") {
    const scrubbedTitle = scrubText(title, egress);
    const scrubbedSummary = scrubText(summary, egress);
    mergeRedactions(redactions, scrubbedTitle.byType);
    mergeRedactions(redactions, scrubbedSummary.byType);
    title = scrubbedTitle.text;
    summary = scrubbedSummary.text;
  }

  return {
    payload: {
      ...payload,
      priority,
      title,
      summary,
      items,
      still,
      followups: followupsRes.open,
    },
    redactions,
    blockedItems,
    metadataOnlyItems,
  };
}

type TextBlock = { type: "text"; text: string };
type AnyBlock = TextBlock | { type: string; [key: string]: unknown };
type AnyResult = { content: AnyBlock[]; isError?: boolean };

/** Scrubs all text content blocks in an MCP tool result. */
export function scrubToolResult<T extends AnyResult>(
  result: T,
  egress?: RelayEgress,
): { result: T; redactions: number; byType: RedactionCounts } {
  const byType: RedactionCounts = {};
  const content = result.content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") return block;
    const scrubbed = scrubText(block.text, egress);
    mergeRedactions(byType, scrubbed.byType);
    return { ...block, text: scrubbed.text };
  });
  return {
    result: { ...result, content },
    redactions: totalRedactions(byType),
    byType,
  };
}
