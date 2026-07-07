#!/usr/bin/env node
// AutoPilot web runner CLI.
//   autopilot-web run <plan.json> --url <target> [--headed] [--demo] [--record <dir>]
//
// Runs the same declarative JSON plan AutoPilot uses on macOS/iOS/Android, against a
// browser via Playwright. A test backend (headless, for CI parity) AND a
// demo/screencast driver (--headed --demo).

import { readFileSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parsePlan } from "./planModel.js";
import { runPlan, type RunReport } from "./runner.js";

function usage(): never {
  process.stderr.write(
    "usage: autopilot-web run <plan.json> --url <target> [--headed] [--demo] [--record <dir>] [--json]\n",
  );
  process.exit(2);
}

interface Args {
  planPath: string;
  url?: string;
  headed: boolean;
  demo: boolean;
  recordDir?: string;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  if (argv[0] !== "run" || !argv[1]) usage();
  const out: Args = { planPath: argv[1], headed: false, demo: false, json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--url": out.url = argv[++i]; break;
      case "--headed": out.headed = true; break;
      case "--demo": out.demo = true; break;
      case "--record": out.recordDir = argv[++i]; break;
      case "--json": out.json = true; break;
      default:
        process.stderr.write(`unknown argument: ${a}\n`); usage();
    }
  }
  return out;
}

/** Resolve a --url that may be a local file path or an http(s) URL to something
 *  page.goto accepts. A bare path becomes a file:// URL. */
function resolveUrl(url: string): string {
  if (/^https?:\/\//i.test(url) || /^file:\/\//i.test(url)) return url;
  return pathToFileURL(isAbsolute(url) ? url : resolve(process.cwd(), url)).href;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  let planRaw: unknown;
  try {
    planRaw = JSON.parse(readFileSync(args.planPath, "utf8"));
  } catch (e) {
    process.stderr.write(`Cannot read plan: ${args.planPath} (${String(e)})\n`);
    process.exit(2);
  }

  const plan = parsePlan(planRaw);

  // The URL: --url wins, else the plan's target.url, else error.
  const rawUrl = args.url ?? plan.target.url;
  if (!rawUrl) {
    process.stderr.write("no target URL — pass --url <target> or set target.url in the plan\n");
    process.exit(2);
  }
  const url = resolveUrl(rawUrl);

  const report = await runPlan(plan, {
    url, headed: args.headed, demo: args.demo, recordDir: args.recordDir,
  });

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    printReport(report);
  }
  // Exit non-zero if the plan did not pass, so CI gates on it.
  process.exit(report.result === "pass" ? 0 : 1);
}

function printReport(r: RunReport): void {
  const c = r.counts;
  process.stdout.write(
    `RESULT ${r.result} — ${c.pass} pass, ${c.fail} fail, ${c.error} error, ${c.skipped} skipped\n`,
  );
  process.stdout.write(`Plan: ${r.plan}\n`);
  for (const s of r.steps) {
    const detail = s.message ? `  (${s.message})` : (s.expected != null ? `  expected=${s.expected} actual=${s.actual}` : "");
    process.stdout.write(`  [${s.result}] ${s.id} — ${s.action} (${s.durationMs}ms)${detail}\n`);
  }
}

main().catch((e) => {
  process.stderr.write(`autopilot-web error: ${String(e)}\n`);
  process.exit(1);
});
