/**
 * USPS Informed Delivery source. Reads Daily Digest emails from Mail.app via scripts/usps-apple
 * (JXA + local macOS Vision OCR on inline mailpiece scan images). Optionally moves handled digest
 * emails to Mail.app's Trash after triage succeeds. Message and OCR text are untrusted.
 */
import { resolve } from "node:path";
import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const uspsConfigSchema = z
  .object({
    mailbox: z.string().min(1).optional(), // default: Mail.app unified inbox
    unread_only: z.boolean().default(false),
    max_messages: z.number().int().positive().default(5),
    ocr: z.boolean().default(true),
    trash: z.boolean().default(false),
    ...CommonSourceFields,
  })
  .strict();
export type UspsSource = z.infer<typeof uspsConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    usps: UspsSource;
  }
}

const USPS_SCRIPT = resolve(import.meta.dir, "../../../scripts/usps-apple");
const USPS_TIMEOUT = 60_000;

export type UspsScan = {
  name: string;
  text: string;
};

export type UspsDigestRow = {
  id: string;
  subject: string;
  sender: string;
  date: string;
  unread: boolean;
  body: string;
  scans: UspsScan[];
};

export type PackageSection = "expected_today" | "expected_1_2_days" | "awaiting" | "outbound";

export type UspsPackage = {
  section: PackageSection;
  sender?: string;
  tracking: string;
  estimated?: string;
};

export type ParsedUspsDigest = {
  mailpieceCount?: number;
  packageCount?: number;
  campaigns: string[];
  packages: UspsPackage[];
};

const TRACKING_RE = /^(?=.*\d)[A-Z0-9]{10,35}$/i;

const PACKAGE_SECTION_LABEL: Record<PackageSection, string> = {
  expected_today: "Package expected today",
  expected_1_2_days: "Package expected in 1-2 days",
  awaiting: "Package awaiting pickup",
  outbound: "Outbound package",
};

function cleanLine(s: string): string {
  return s
    .replace(/[\u200b-\u200d\ufeff\u034f\u00ad\ufffc]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Parses the plain-text body of a USPS Informed Delivery Daily Digest email. */
export function parseUspsBody(body: string): ParsedUspsDigest {
  const lines = body.split(/\r?\n/).map(cleanLine).filter(Boolean);

  let mailpieceCount: number | undefined;
  let packageCount: number | undefined;
  const campaigns: string[] = [];
  const packages: UspsPackage[] = [];

  let area: "header" | "mail" | "packages" | "footer" = "header";
  let pkgSection: PackageSection | undefined;
  let pendingSender: string | undefined;

  for (const line of lines) {
    if (area === "header") {
      const summary = /You have (\d+) mailpiece\(s\) and (\d+) inbound package\(s\)/i.exec(line);
      if (summary) {
        mailpieceCount = Number(summary[1]);
        packageCount = Number(summary[2]);
      }
    }

    if (/^MAIL$/i.test(line)) {
      area = "mail";
      pendingSender = undefined;
      continue;
    }
    if (/^PACKAGES$/i.test(line)) {
      area = "packages";
      pkgSection = undefined;
      pendingSender = undefined;
      continue;
    }
    if (/^(?:Refer via Email|You may have more mail or packages)/i.test(line)) {
      area = "footer";
      continue;
    }

    if (area === "mail") {
      const from = /^FROM:\s*(.+)$/i.exec(line);
      if (from) {
        const sender = from[1]!.trim();
        if (sender) campaigns.push(sender);
      }
      continue;
    }

    if (area === "packages") {
      if (/^Expected Today$/i.test(line)) {
        pkgSection = "expected_today";
        pendingSender = undefined;
        continue;
      }
      if (/^Expected 1-2 Days$/i.test(line)) {
        pkgSection = "expected_1_2_days";
        pendingSender = undefined;
        continue;
      }
      if (/^Awaiting From Sender$/i.test(line)) {
        pkgSection = "awaiting";
        pendingSender = undefined;
        continue;
      }
      if (/^Outbound$/i.test(line)) {
        pkgSection = "outbound";
        pendingSender = undefined;
        continue;
      }
      if (!pkgSection) continue;

      const from = /^FROM:\s*(.*)$/i.exec(line);
      if (from) {
        const sender = from[1]!.trim();
        pendingSender = sender || undefined;
        continue;
      }
      if (TRACKING_RE.test(line)) {
        packages.push({
          section: pkgSection,
          ...(pendingSender ? { sender: pendingSender } : {}),
          tracking: line,
        });
        pendingSender = undefined;
        continue;
      }
      const est = /^Estimated Delivery on:\s*(.+)$/i.exec(line);
      if (est && packages.length > 0 && packages.at(-1)!.section === pkgSection) {
        packages.at(-1)!.estimated = est[1]!.trim();
      }
    }
  }

  return {
    ...(mailpieceCount !== undefined ? { mailpieceCount } : {}),
    ...(packageCount !== undefined ? { packageCount } : {}),
    campaigns,
    packages,
  };
}

/** Converts parsed USPS digest rows into one Signal per package, scanned mailpiece, or campaign. */
export function digestToSignals(name: string, rows: readonly UspsDigestRow[]): Signal[] {
  const signals: Signal[] = [];
  for (const row of rows) {
    const when = Date.parse(row.date);
    if (Number.isNaN(when) || !row.id) continue;
    const ts = (when / 1000).toFixed(3);
    const time = new Date(when).toISOString();
    const parsed = parseUspsBody(row.body);
    const base = {
      source: name,
      kind: "usps",
      channel: "USPS",
      ts,
      time,
      author: "USPS Informed Delivery",
    };

    const startCount = signals.length;

    parsed.packages.forEach((pkg, i) => {
      const parts = [PACKAGE_SECTION_LABEL[pkg.section]];
      if (pkg.sender) parts.push(`from ${pkg.sender}`);
      parts.push(`(tracking ${pkg.tracking})`);
      if (pkg.estimated) parts.push(`— est. ${pkg.estimated}`);
      signals.push({
        ...base,
        key: `${name}:${row.id}#pkg-${i}`,
        text: parts.join(" "),
      });
    });

    row.scans.forEach((scan, i) => {
      const ocr = cleanLine(scan.text);
      signals.push({
        ...base,
        key: `${name}:${row.id}#scan-${i}`,
        text: `Scanned mailpiece (${i + 1}/${row.scans.length}): ${ocr || "(unreadable image)"}`,
      });
    });

    parsed.campaigns.forEach((campaign, i) => {
      signals.push({
        ...base,
        key: `${name}:${row.id}#campaign-${i}`,
        text: `Mailer campaign: FROM ${campaign}`,
      });
    });

    if (signals.length === startCount) {
      const subject = cleanLine(row.subject) || "USPS Daily Digest";
      signals.push({
        ...base,
        key: `${name}:${row.id}#digest`,
        text: `${subject}: no packages or scanned mailpieces`,
      });
    }
  }
  return signals;
}

/** Extracts the Mail.app messageId from a USPS signal key (`<source>:<messageId>#<part>`). */
export function uspsMessageId(signal: Signal): string | undefined {
  if (signal.kind !== "usps") return undefined;
  const prefix = `${signal.source}:`;
  if (!signal.key.startsWith(prefix)) return undefined;
  const hash = signal.key.lastIndexOf("#");
  if (hash <= prefix.length) return undefined;
  return signal.key.slice(prefix.length, hash);
}

/** Collects unique Mail.app messageIds per USPS source that has `trash: true`. */
export function uspsMessageIds(
  signals: readonly Signal[],
  sources: Record<string, UspsSource>,
): Map<string, string[]> {
  const bySource = new Map<string, Set<string>>();
  for (const s of signals) {
    if (s.kind !== "usps" || !sources[s.source]?.trash) continue;
    const id = uspsMessageId(s);
    if (!id) continue;
    let set = bySource.get(s.source);
    if (!set) {
      set = new Set();
      bySource.set(s.source, set);
    }
    set.add(id);
  }
  return new Map([...bySource].map(([k, v]) => [k, [...v]]));
}

async function runUspsApple(args: string[]): Promise<string> {
  const proc = Bun.spawn(["osascript", "-l", "JavaScript", USPS_SCRIPT, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: USPS_TIMEOUT,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    const err =
      stderr.trim() || (proc.killed ? `timed out after ${USPS_TIMEOUT}ms` : `exit ${code}`);
    throw new Error(`usps-apple: ${err}`);
  }
  return stdout.trim();
}

export async function collectUsps(
  name: string,
  source: UspsSource,
  ctx: CollectCtx,
): Promise<Signal[]> {
  const args = ["--limit", String(source.max_messages), "--since", ctx.since];
  if (source.mailbox) args.push("--mailbox", source.mailbox);
  if (source.unread_only) args.push("--unread-only");
  if (!source.ocr) args.push("--no-ocr");
  const out = await runUspsApple(args);
  const rows = out ? (JSON.parse(out) as UspsDigestRow[]) : [];
  return digestToSignals(name, rows);
}

export async function trashUspsMessages(
  source: UspsSource,
  messageIds: readonly string[],
): Promise<{ trashed: string[]; skipped: string[] }> {
  if (messageIds.length === 0) return { trashed: [], skipped: [] };
  const args: string[] = [];
  if (source.mailbox) args.push("--mailbox", source.mailbox);
  for (const id of messageIds) args.push("--trash", id);
  const out = await runUspsApple(args);
  return out
    ? (JSON.parse(out) as { trashed: string[]; skipped: string[] })
    : { trashed: [], skipped: [...messageIds] };
}

export const uspsCollector: CollectorModule<UspsSource> = {
  kind: "usps",
  configSchema: uspsConfigSchema,
  nonCritical: true,
  async collect(ctx) {
    const signals = await collectUsps(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
};

collectorRegistry.register(uspsCollector);
