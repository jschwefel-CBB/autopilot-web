// Parity gate: run the web-capabilities plan against the bundled TestHost and assert
// the expected pass/skip counts. This is the CI gate that makes web a real test
// backend (like the other repos' emulator/simulator gates). Uses node:test — no
// extra test-framework dependency.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePlan } from "../src/planModel.js";
import { runPlan } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
// dist/test/ -> repo root
const repoRoot = resolve(here, "..", "..");
const planPath = resolve(repoRoot, "plans", "test-web-capabilities.json");
const hostUrl = pathToFileURL(resolve(repoRoot, "testhost", "index.html")).href;

function loadPlan() {
  return parsePlan(JSON.parse(readFileSync(planPath, "utf8")));
}

test("web-capabilities plan passes against the TestHost with the expected skips", async () => {
  const report = await runPlan(loadPlan(), { url: hostUrl });
  assert.equal(report.result, "pass", JSON.stringify(report.counts));
  assert.equal(report.counts.fail, 0);
  assert.equal(report.counts.error, 0);
  // menu + exec have no web equivalent → exactly 2 skips.
  assert.equal(report.counts.skipped, 2);
  assert.ok(report.counts.pass >= 15, `expected >=15 pass, got ${report.counts.pass}`);
});

test("both selector mappings resolve real elements (identifier + role+title)", async () => {
  const report = await runPlan(loadPlan(), { url: hostUrl });
  const byId = report.steps.find((s) => s.id === "assert-status-by-id");
  const byRole = report.steps.find((s) => s.id === "assert-status-by-role");
  const byRoleClick = report.steps.find((s) => s.id === "click-greet-by-role");
  assert.equal(byId?.result, "pass", "identifier -> #id mapping failed");
  assert.equal(byRole?.result, "pass", "role -> getByRole mapping failed");
  assert.equal(byRoleClick?.result, "pass", "role+title -> getByRole(name) mapping failed");
});

test("web-impossible actions are skipped, not failed (skip-don't-branch)", async () => {
  const report = await runPlan(loadPlan(), { url: hostUrl });
  const menu = report.steps.find((s) => s.id === "menu-skips");
  const exec = report.steps.find((s) => s.id === "exec-skips");
  assert.equal(menu?.result, "skipped");
  assert.equal(exec?.result, "skipped");
});

test("v1.1 back-compat: a v1.1 plan still parses", () => {
  const legacy = {
    schemaVersion: "1.1", name: "legacy", target: {},
    steps: [{ id: "l", level: "happyPath", action: "waitFor", target: { identifier: "x" }, args: { present: true } }],
  };
  assert.doesNotThrow(() => parsePlan(legacy));
});
