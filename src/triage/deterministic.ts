import type { Item } from "./actions";
import { type Config, type Priority, rank, sourceEntries } from "../core/config";
import { type Notified, repeat } from "../collectors/items";
import { clip, joinSummary, type Triage } from "./llm";
import { picks } from "./research";
import { type Signal, sourceId } from "../collectors/signal";

type Entry = {
  id: string;
  priority: Priority;
  category: string;
  reason: string;
  line: string;
  signal: Signal;
};

const EMERGENCY_WEATHER =
  /\b(tornado warning|flash flood emergency|tsunami warning|extreme wind warning)\b/i;

function prNumber(s: Signal): string | undefined {
  return (
    /#(\d+):(ready|review|ci_failed)$/.exec(s.stream ?? "")?.[1] ??
    /#(\d+):(ready|review|ci_failed):/.exec(s.key)?.[1] ??
    /\/pull\/(\d+)(?:$|[/?#])/.exec(s.url ?? "")?.[1]
  );
}

function splitTrailingParens(s: string): [string, string] | undefined {
  if (!s.endsWith(")")) return undefined;
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === ")") depth++;
    else if (s[i] === "(") {
      depth--;
      if (depth === 0) return [s.slice(0, i).trim(), s.slice(i + 1, -1).trim()];
    }
  }
  return undefined;
}

function stripPrUrl(text: string, url?: string): string {
  const withoutUrl =
    url && text.endsWith(` — ${url}`)
      ? text.slice(0, -` — ${url}`.length)
      : text.replace(/\s+—\s+https?:\/\/\S+$/, "");
  return withoutUrl.replace(/\s+/g, " ").trim();
}

function synthesizeSignal(s: Signal, id: string): Entry | undefined {
  const raise = (p: Priority): Priority => (s.floor && rank(s.floor) > rank(p) ? s.floor : p);

  switch (s.kind) {
    case "github": {
      if (s.text.startsWith("Ready to merge: ")) {
        const num = prNumber(s);
        if (!num) return undefined;
        const title = clip(stripPrUrl(s.text.slice("Ready to merge: ".length), s.url), 60);
        return {
          id,
          priority: raise("normal"),
          category: "review",
          reason: `PR ${s.channel}#${num} is ready to merge: ${title}`,
          line: `${s.channel}#${num}: ${title} → merge`,
          signal: s,
        };
      }
      if (s.text.startsWith("Review requested: ")) {
        const num = prNumber(s);
        if (!num) return undefined;
        const title = clip(stripPrUrl(s.text.slice("Review requested: ".length), s.url), 60);
        return {
          id,
          priority: raise("normal"),
          category: "review",
          reason: `${s.author} requested review on ${s.channel}#${num}: ${title}`,
          line: `${s.author} · ${s.channel}#${num}: ${title} → review`,
          signal: s,
        };
      }
      if (s.text.startsWith("CI failed: ")) {
        const num = prNumber(s);
        if (!num) return undefined;
        const body = stripPrUrl(s.text.slice("CI failed: ".length), s.url);
        const split = splitTrailingParens(body);
        const title = clip(split?.[0] || body, 50);
        const checks = split?.[1] ? clip(split[1], 40) : undefined;
        const detail = checks ? `${title} — ${checks}` : title;
        return {
          id,
          priority: raise("normal"),
          category: "review",
          reason: checks
            ? `CI failed on ${s.channel}#${num} (${checks}): ${title}`
            : `CI failed on ${s.channel}#${num}: ${title}`,
          line: `${s.channel}#${num}: ${detail} → fix CI`,
          signal: s,
        };
      }
      return undefined;
    }

    case "weather": {
      const firstLine = s.text.split("\n")[0]!.trim();
      const sep = firstLine.indexOf(" — ");
      const headline = (sep >= 0 ? firstLine.slice(sep + 3) : firstLine).trim();
      const emergency = /^extreme immediate\b/i.test(firstLine) || EMERGENCY_WEATHER.test(headline);
      return {
        id,
        priority: raise(emergency ? "emergency" : "high"),
        category: "hazard",
        reason: clip(headline, 120),
        line: `Weather: ${clip(headline, 80)}`,
        signal: s,
      };
    }

    case "earthquake": {
      const mag = /\bM\s*(\d+(?:\.\d+)?)\b/i.exec(s.text);
      const high = (mag !== null && Number(mag[1]) >= 5.5) || /\bPAGER\b/i.test(s.text);
      return {
        id,
        priority: raise(high ? "high" : "normal"),
        category: "hazard",
        reason: clip(s.text, 120),
        line: `Earthquake: ${clip(s.text, 80)}`,
        signal: s,
      };
    }

    case "airquality": {
      const high = /\b(very unhealthy|hazardous)\b/i.test(s.text);
      const body = s.text.replace(/^Air quality forecast /i, "");
      return {
        id,
        priority: raise(high ? "high" : "normal"),
        category: "hazard",
        reason: clip(s.text, 120),
        line: `Air quality: ${clip(body, 80)}`,
        signal: s,
      };
    }

    case "dependabot": {
      const high = /^critical\b/i.test(s.text);
      return {
        id,
        priority: raise(high ? "high" : "normal"),
        category: "vulnerability",
        reason: `${s.channel}: ${clip(s.text, 100)}`,
        line: `Dependabot · ${s.channel}: ${clip(s.text, 80)}`,
        signal: s,
      };
    }

    case "kev": {
      const head = s.text.split(":")[0]!.trim();
      return {
        id,
        priority: raise("normal"),
        category: "vulnerability",
        reason: clip(s.text, 120),
        line: `KEV: ${clip(head, 60)} → update ${s.channel}`,
        signal: s,
      };
    }

    default:
      return undefined;
  }
}

/**
 * Synthesizes a `Triage` directly in code when every fresh signal comes from a standalone
 * deterministic alert source with no custom `instructions` and no matching research profile.
 * Returns `undefined` to fall back to the LLM.
 */
export function deterministicTriage(
  cfg: Config,
  fresh: Signal[],
  afterHours?: Priority,
  opts?: { now?: number; sent?: Notified },
): Triage | undefined {
  if (fresh.length === 0) return undefined;

  const sourcesById = new Map<string, { instructions?: string }>(sourceEntries(cfg));
  const entries: Entry[] = [];
  for (let i = 0; i < fresh.length; i++) {
    const s = fresh[i]!;
    if (sourcesById.get(sourceId(s))?.instructions) return undefined;
    const entry = synthesizeSignal(s, `m${i + 1}`);
    if (!entry || !(entry.category in cfg.standalone_triage.categories)) return undefined;
    entries.push(entry);
  }

  if (cfg.standalone_triage.research) {
    const minPriority = afterHours ?? cfg.standalone_triage.notify.min_priority;
    const flagged = entries.map((e) => ({
      ids: [e.id],
      item: {
        priority: e.priority,
        category: e.category,
        reason: e.reason,
        signals: [e.signal],
      } satisfies Item,
    }));
    const fresher = opts?.sent ? flagged.filter((f) => !repeat(opts.sent!, f.item)) : flagged;
    if (
      picks(cfg.standalone_triage.research, fresher, minPriority, opts?.now ?? Date.now()).length >
      0
    ) {
      return undefined;
    }
  }

  const sorted = [...entries].sort((a, b) => rank(b.priority) - rank(a.priority));
  const visible = afterHours ? sorted.filter((e) => rank(e.priority) >= rank(afterHours)) : sorted;
  const isRepeat = (e: Entry) =>
    opts?.sent
      ? repeat(opts.sent, {
          priority: e.priority,
          category: e.category,
          reason: e.reason,
          signals: [e.signal],
        })
      : false;
  const headline = visible.find((e) => !isRepeat(e)) ?? visible[0];

  return {
    title: headline ? clip(headline.line, 100) : "Nothing urgent after hours",
    summary: visible.length
      ? joinSummary(visible.map((e) => e.line))
      : "Nothing urgent after hours",
    items: sorted.map((e) => ({
      ids: [e.id],
      priority: e.priority,
      category: e.category,
      reason: e.reason,
    })),
  };
}
