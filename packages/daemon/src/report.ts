import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { BATON_VERSION, INGEST_PROTOCOL_VERSION, maskSecrets } from "@baton/core";

export const REPORT_LOG_LINES = 200;

export const ISSUES_URL = "https://github.com/cepahal/baton/issues/new?template=bug.md";

export type ReportInput = {
  logFile: string;
  secrets?: readonly string[];
  facts?: Record<string, string>;
  home?: string;
};

export function redactLine(line: string, secrets: readonly string[], home: string): string {
  let out = line;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join("[redacted]");
  out = maskSecrets(out);
  if (home.length > 1) {
    for (const h of new Set([home, home.replace(/\\/g, "\\\\"), home.replace(/\\/g, "/")])) {
      out = out.split(h).join("~");
    }
  }
  return out;
}

export async function buildReport(input: ReportInput): Promise<string> {
  const home = input.home ?? homedir();
  const secrets = input.secrets ?? [];
  const raw = await readFile(input.logFile, "utf8").catch(() => "");
  const lines = raw.split(/\r?\n/).filter((l) => l !== "");
  const tail = lines.slice(-REPORT_LOG_LINES).map((l) => redactLine(l, secrets, home));
  const facts: Record<string, string> = {
    baton: BATON_VERSION,
    protocol: String(INGEST_PROTOCOL_VERSION),
    node: process.version,
    os: `${process.platform} ${process.arch}`,
    ...input.facts,
  };
  return [
    "## Environment",
    "",
    ...Object.entries(facts).map(([k, v]) => `- ${k}: ${redactLine(v, secrets, home)}`),
    "",
    `## Last ${tail.length} log lines (redacted)`,
    "",
    "```",
    ...tail,
    "```",
    "",
  ].join("\n");
}
