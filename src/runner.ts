// The AutoPilot web runner: reimplements the deterministic plan-execution loop over
// a Playwright browser, exactly as Android reimplemented it over UiAutomator and iOS
// over XCUITest. The JSON plan schema is the only shared contract.
//
// Skip-don't-branch: actions with no web equivalent (native menubar `menu`, native
// pixel capture assertPixel/assertRegion/snapshot, host `exec`) are SKIPPED and
// reported as such — never a hard failure — matching the mobile runners.

import {
  chromium, type Browser, type BrowserContext, type Page, type Locator,
} from "playwright";
import type {
  Plan, Step, Selector, Assertion, ActionName,
} from "./planModel.js";

export type StepOutcome = "pass" | "fail" | "error" | "skipped";

export interface StepResult {
  id: string;
  action: ActionName;
  result: StepOutcome;
  durationMs: number;
  message?: string;
  expected?: string;
  actual?: string;
}

export interface RunReport {
  plan: string;
  result: StepOutcome; // pass iff no fail/error
  steps: StepResult[];
  counts: { pass: number; fail: number; error: number; skipped: number };
}

export interface RunOptions {
  url: string; // base URL to open (plan.target.url overrides per-plan)
  headed?: boolean;
  demo?: boolean; // render highlight/caption overlays + apply pace cadence
  recordDir?: string; // when set, record a video of the run into this dir
  defaultTimeoutMs?: number;
}

// Actions with no web equivalent — reported as skipped (skip-don't-branch).
const SKIP_ON_WEB: Set<ActionName> = new Set([
  "menu", "assertPixel", "assertRegion", "snapshot", "exec",
]);

/** Run a plan against a browser and return a report. */
export async function runPlan(plan: Plan, options: RunOptions): Promise<RunReport> {
  const timeout = plan.defaults?.timeoutMs ?? options.defaultTimeoutMs ?? 5000;
  const browser: Browser = await chromium.launch({ headless: !options.headed });
  const context: BrowserContext = await browser.newContext(
    options.recordDir ? { recordVideo: { dir: options.recordDir } } : {},
  );
  const page: Page = await context.newPage();
  page.setDefaultTimeout(timeout);

  const cadence = { typeMsPerChar: 0, stepDelayMs: 0 };
  const results: StepResult[] = [];
  const url = plan.target.url ?? options.url;

  try {
    for (const step of plan.steps) {
      const start = Date.now();
      let r: StepResult;
      try {
        r = await runStep(step, { page, url, timeout, demo: !!options.demo, cadence });
      } catch (e) {
        r = {
          id: step.id, action: step.action, result: "error",
          durationMs: Date.now() - start, message: String(e),
        };
      }
      r.durationMs = Date.now() - start;
      results.push(r);
      // Demo pacing: pause after each step (except pace itself) so a screencast is
      // watchable. Never runs in a normal test (cadence stays 0 unless demo pace set it).
      if (options.demo && step.action !== "pace" && cadence.stepDelayMs > 0) {
        await sleep(cadence.stepDelayMs);
      }
      if (r.result === "fail" || r.result === "error") {
        // Stop on first failure (matches the runners' default; no keepGoing here).
        break;
      }
    }
  } finally {
    await context.close();
    await browser.close();
  }

  const counts = { pass: 0, fail: 0, error: 0, skipped: 0 };
  for (const r of results) counts[r.result] += 1;
  const overall: StepOutcome = counts.fail || counts.error ? "fail" : "pass";
  return { plan: plan.name, result: overall, steps: results, counts };
}

interface Ctx {
  page: Page;
  url: string;
  timeout: number;
  demo: boolean;
  cadence: { typeMsPerChar: number; stepDelayMs: number };
}

async function runStep(step: Step, ctx: Ctx): Promise<StepResult> {
  const { page } = ctx;
  const base = (result: StepOutcome, extra: Partial<StepResult> = {}): StepResult =>
    ({ id: step.id, action: step.action, result, durationMs: 0, ...extra });

  if (SKIP_ON_WEB.has(step.action)) {
    return base("skipped", { message: `${step.action} has no web equivalent` });
  }

  switch (step.action) {
    case "launch": {
      await page.goto(ctx.url, { waitUntil: "load" });
      return base("pass");
    }
    case "terminate":
      // Browser/context teardown happens in runPlan's finally; nothing per-step.
      return base("pass");
    case "wait":
      await sleep((step.args?.seconds ?? 0) * 1000);
      return base("pass");
    case "waitFor": {
      const present = step.args?.present ?? true;
      const loc = locate(page, step.target!);
      try {
        await loc.first().waitFor({ state: present ? "visible" : "hidden", timeout: ctx.timeout });
        return base("pass");
      } catch {
        return base("fail", { message: `element ${present ? "did not appear" : "did not disappear"}` });
      }
    }
    case "click":
      await locate(page, step.target!).first().click();
      return base("pass");
    case "doubleClick":
      await locate(page, step.target!).first().dblclick();
      return base("pass");
    case "rightClick":
      await locate(page, step.target!).first().click({ button: "right" });
      return base("pass");
    case "press":
      // No native AX "press" on web; a click is the closest robust equivalent.
      await locate(page, step.target!).first().click();
      return base("pass");
    case "type": {
      const loc = locate(page, step.target!).first();
      const text = step.args?.text ?? "";
      if (step.args?.clear) await loc.fill("");
      if (step.args?.focus !== false) await loc.focus();
      // Demo pacing: type char-by-char with a delay so it's watchable. In a normal
      // run the delay is 0, so this types at full speed.
      const delay = ctx.demo ? (step.args?.typeMsPerChar ?? ctx.cadence.typeMsPerChar) : 0;
      await loc.pressSequentially(text, { delay });
      if (step.args?.commit) await loc.press("Enter");
      return base("pass");
    }
    case "setValue": {
      // fill() replaces the whole value in one shot (the setValue semantics).
      await locate(page, step.target!).first().fill(step.args?.text ?? "");
      return base("pass");
    }
    case "keyPress": {
      const key = chordToPlaywright(step.args?.keys ?? "");
      await page.keyboard.press(key);
      return base("pass");
    }
    case "scroll": {
      const loc = locate(page, step.target!).first();
      const dx = step.args?.deltaX ?? 0;
      const dy = step.args?.deltaY ?? 0;
      await loc.evaluate((el, [x, y]) => { el.scrollBy(x as number, y as number); }, [dx, dy]);
      return base("pass");
    }
    case "drag": {
      const from = locate(page, step.target!).first();
      const to = step.args?.to ? locate(page, step.args.to).first() : null;
      if (!to) return base("error", { message: "drag on web requires args.to (file drag unsupported)" });
      await from.dragTo(to);
      return base("pass");
    }
    case "screenshot": {
      const path = step.args?.path;
      if (step.target) await locate(page, step.target).first().screenshot(path ? { path } : {});
      else await page.screenshot(path ? { path, fullPage: false } : {});
      return base("pass");
    }
    case "assert":
      return await runAssert(step, ctx);
    // ── Demo actions (v1.2). Render only in demo mode; otherwise passing no-ops.
    case "pace": {
      if (step.args?.typeMsPerChar != null) ctx.cadence.typeMsPerChar = Math.max(0, step.args.typeMsPerChar);
      if (step.args?.stepDelayMs != null) ctx.cadence.stepDelayMs = Math.max(0, step.args.stepDelayMs);
      return base("pass");
    }
    case "caption": {
      if (ctx.demo) await showCaption(page, step.args?.text ?? "", step.args?.position ?? "bottom", step.args?.holdMs ?? 0);
      return base("pass");
    }
    case "highlight": {
      if (ctx.demo) {
        try { await showHighlight(locate(page, step.target!).first(), step.args?.holdMs ?? 0); } catch { /* decorative */ }
      }
      return base("pass");
    }
    default:
      return base("skipped", { message: `unhandled action ${step.action}` });
  }
}

// ── Selector mapping (verified against the Playwright locator API + the TestHost) ──
// identifier -> [id="..."]; role+title -> getByRole(role,{name:title}); role alone ->
// getByRole; title alone -> by accessible name; index -> .nth(); within -> chained.
function locate(page: Page, sel: Selector): Locator {
  let loc = locateIn(page, sel);
  if (sel.within) {
    // Scope: resolve the parent first, then find the child inside it.
    const parent = locate(page, sel.within);
    loc = locateIn(parent, sel);
  }
  if (sel.index != null) loc = loc.nth(sel.index);
  return loc;
}

// Build a locator from a selector's own fields, rooted at `root` (a Page or Locator).
function locateIn(root: Page | Locator, sel: Selector): Locator {
  if (sel.identifier) return root.locator(`#${cssEscape(sel.identifier)}`);
  if (sel.role) {
    // AutoPilot roles may be native-AX style (AXButton) or plain ARIA (button).
    const role = normalizeRole(sel.role);
    return sel.title
      ? root.getByRole(role as Parameters<Page["getByRole"]>[0], { name: sel.title })
      : root.getByRole(role as Parameters<Page["getByRole"]>[0]);
  }
  if (sel.title) return root.getByText(sel.title);
  if (sel.value) return root.locator(`[value="${cssEscape(sel.value)}"]`);
  // Nothing usable — an empty locator that will simply not match.
  return root.locator(":scope >> nth=-1");
}

// Map a few common AX roles to ARIA roles; pass through anything already ARIA.
function normalizeRole(role: string): string {
  const ax: Record<string, string> = {
    AXButton: "button",
    AXTextField: "textbox",
    AXTextArea: "textbox",
    AXCheckBox: "checkbox",
    AXStaticText: "text",
    AXList: "list",
    AXRow: "listitem",
    AXLink: "link",
    AXRadioButton: "radio",
  };
  return ax[role] ?? role;
}

async function runAssert(step: Step, ctx: Ctx): Promise<StepResult> {
  const a = step.assert!;
  const base = (result: StepOutcome, extra: Partial<StepResult> = {}): StepResult =>
    ({ id: step.id, action: "assert", result, durationMs: 0, ...extra });

  // presence
  if (a.op === "exists" || a.op === "notExists") {
    const present = a.op === "exists";
    const loc = locate(ctx.page, step.target!);
    try {
      await loc.first().waitFor({ state: present ? "visible" : "hidden", timeout: ctx.timeout });
      return base("pass", { expected: a.op, actual: a.op });
    } catch {
      return base("fail", { expected: a.op, actual: present ? "notExists" : "exists" });
    }
  }
  // count
  if (a.property === "count") {
    const n = await locate(ctx.page, step.target!).count();
    return compare(base, a, String(n));
  }
  // clipboard / stdout / stderr / exitCode have no web equivalent.
  if (["clipboard", "stdout", "stderr", "exitCode"].includes(a.property)) {
    return base("skipped", { message: `assert property '${a.property}' has no web equivalent` });
  }

  const loc = locate(ctx.page, step.target!).first();
  const actual = await readProperty(loc, a.property);
  return compare(base, a, actual);
}

async function readProperty(loc: Locator, property: Assertion["property"]): Promise<string> {
  switch (property) {
    case "value": {
      // A form control's value, or the element's text for non-inputs (statusLabel).
      const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
      if (tag === "input" || tag === "textarea" || tag === "select") return (await loc.inputValue().catch(() => "")) ?? "";
      return ((await loc.textContent()) ?? "").trim();
    }
    case "title":
      return ((await loc.textContent()) ?? "").trim();
    case "enabled":
      return String(await loc.isEnabled().catch(() => false));
    case "focused":
      return String(await loc.evaluate((el) => el === document.activeElement).catch(() => false));
    case "marked": // checkbox/radio checked state
      return String(await loc.isChecked().catch(() => false));
    case "position": {
      const box = await loc.boundingBox();
      return box ? `${Math.round(box.x)},${Math.round(box.y)}` : "";
    }
    case "size": {
      const box = await loc.boundingBox();
      return box ? `${Math.round(box.width)},${Math.round(box.height)}` : "";
    }
    default:
      return "";
  }
}

function compare(
  base: (result: StepOutcome, extra?: Partial<StepResult>) => StepResult,
  a: Assertion, actual: string,
): StepResult {
  const expected = a.expected ?? "";
  let ok = false;
  switch (a.op) {
    case "equals": ok = actual === expected; break;
    case "notEquals": ok = actual !== expected; break;
    case "contains": ok = actual.includes(expected); break;
    case "matches": ok = safeRegex(expected)?.test(actual) ?? false; break;
    case "greaterThan": ok = num(actual) > num(expected); break;
    case "lessThan": ok = num(actual) < num(expected); break;
    default: ok = false;
  }
  return base(ok ? "pass" : "fail", { expected, actual });
}

// ── Demo overlays (injected into the page in demo mode) ──
async function showHighlight(loc: Locator, holdMs: number): Promise<void> {
  const box = await loc.boundingBox();
  if (!box) return;
  await loc.page().evaluate(({ b, hold }) => {
    const d = document.createElement("div");
    d.style.cssText =
      `position:fixed;left:${b.x - 4}px;top:${b.y - 4}px;width:${b.width + 8}px;height:${b.height + 8}px;` +
      "border:3px solid gold;border-radius:8px;box-shadow:0 0 12px 3px rgba(255,215,0,.8);" +
      "pointer-events:none;z-index:2147483647;transition:opacity .3s;";
    d.setAttribute("data-autopilot-overlay", "highlight");
    document.body.appendChild(d);
    setTimeout(() => { d.style.opacity = "0"; setTimeout(() => d.remove(), 300); }, Math.max(hold, 400));
  }, { b: box, hold: holdMs });
}

async function showCaption(page: Page, text: string, position: string, holdMs: number): Promise<void> {
  await page.evaluate(({ t, pos, hold }) => {
    const d = document.createElement("div");
    const vertical = pos === "top" ? "top:24px;" : pos === "center" ? "top:50%;transform:translate(-50%,-50%);" : "bottom:24px;";
    d.style.cssText =
      `position:fixed;left:50%;${pos === "center" ? "" : "transform:translateX(-50%);"}${vertical}` +
      "background:rgba(0,0,0,.8);color:#fff;font:600 20px system-ui,sans-serif;padding:12px 20px;" +
      "border-radius:12px;pointer-events:none;z-index:2147483647;max-width:70vw;text-align:center;transition:opacity .3s;";
    d.setAttribute("data-autopilot-overlay", "caption");
    d.textContent = t;
    document.body.appendChild(d);
    setTimeout(() => { d.style.opacity = "0"; setTimeout(() => d.remove(), 300); }, Math.max(hold, 400));
  }, { t: text, pos: position, hold: holdMs });
}

// ── helpers ──
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
function num(s: string): number { const n = Number(s); return Number.isNaN(n) ? NaN : n; }
function safeRegex(p: string): RegExp | null { try { return new RegExp(p); } catch { return null; } }
function cssEscape(s: string): string { return s.replace(/["\\]/g, "\\$&"); }

// Translate an AutoPilot chord ("cmd+s", "cmd+plus") to a Playwright key string
// ("Meta+s", "Meta+Shift+="). Playwright uses Meta for Cmd, Control for Ctrl.
function chordToPlaywright(chord: string): string {
  const parts = chord.split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const mods: string[] = [];
  let key = "";
  for (const p of parts) {
    switch (p) {
      case "cmd": case "command": mods.push("Meta"); break;
      case "ctrl": case "control": mods.push("Control"); break;
      case "shift": mods.push("Shift"); break;
      case "opt": case "option": case "alt": mods.push("Alt"); break;
      case "plus": mods.push("Shift"); key = "="; break; // '+' is Shift+'='
      case "enter": case "return": key = "Enter"; break;
      case "tab": key = "Tab"; break;
      case "space": key = " "; break;
      case "escape": key = "Escape"; break;
      case "delete": key = "Backspace"; break;
      default: key = p.length === 1 ? p : p.charAt(0).toUpperCase() + p.slice(1);
    }
  }
  return [...mods, key].filter(Boolean).join("+");
}
