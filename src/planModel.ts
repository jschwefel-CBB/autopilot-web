// Plan model for the web runner. Mirrors autopilot-core's schema v1.2 (the JSON
// plan is the single cross-platform contract). Like Android's PlanModel.kt and
// iOS's PlanModel.swift, this hand-mirrors the schema rather than importing the
// Swift package.

export type ActionName =
  | "launch" | "terminate"
  | "click" | "doubleClick" | "rightClick" | "press"
  | "menu" | "type" | "keyPress" | "setValue" | "scroll" | "drag"
  | "assertPixel" | "assertRegion" | "snapshot"
  | "waitFor" | "screenshot" | "assert" | "wait" | "exec"
  | "highlight" | "caption" | "pace";

export type StepLevel = "happyPath" | "integrationSuite" | "tryToBreakIt";

export interface Selector {
  role?: string;
  identifier?: string;
  title?: string;
  value?: string;
  index?: number;
  within?: Selector;
  // `vision` exists in the schema but has no web equivalent; ignored here.
}

export interface ActionArgs {
  text?: string;
  clear?: boolean;
  commit?: boolean;
  focus?: boolean;
  keys?: string;
  menuPath?: string[];
  to?: Selector;
  toFiles?: string[];
  deltaX?: number;
  deltaY?: number;
  seconds?: number;
  path?: string;
  present?: boolean;
  color?: string;
  // demo (v1.2)
  holdMs?: number;
  position?: string;
  typeMsPerChar?: number;
  stepDelayMs?: number;
}

export type AssertProperty =
  | "value" | "title" | "enabled" | "focused" | "position" | "size"
  | "marked" | "count" | "clipboard" | "stdout" | "stderr" | "exitCode";

export type AssertOp =
  | "equals" | "notEquals" | "contains" | "matches"
  | "exists" | "notExists" | "greaterThan" | "lessThan";

export interface Assertion {
  property: AssertProperty;
  op: AssertOp;
  expected?: string;
}

export interface Step {
  id: string;
  action: ActionName;
  level: StepLevel;
  target?: Selector;
  args?: ActionArgs;
  assert?: Assertion;
  timeoutMs?: number;
  captureTarget?: boolean;
}

export interface TargetApp {
  bundleId?: string;
  path?: string;
  // Web-specific: the URL to open. Falls back to the CLI --url when absent.
  url?: string;
}

export interface PlanDefaults {
  timeoutMs?: number;
  retryIntervalMs?: number;
}

export interface Plan {
  schemaVersion: string;
  name: string;
  target: TargetApp;
  defaults?: PlanDefaults;
  steps: Step[];
}

const ACCEPTED_SCHEMA_VERSIONS = new Set(["1.1", "1.2"]);
const VALID_LEVELS = new Set<StepLevel>(["happyPath", "integrationSuite", "tryToBreakIt"]);

/** Parse + validate a plan, mirroring the core parser's headline rules. Throws on
 *  anything the Swift parser would reject (unsupported version, missing level,
 *  duplicate ids, missing required per-action args). */
export function parsePlan(raw: unknown): Plan {
  if (typeof raw !== "object" || raw === null) throw new Error("plan is not an object");
  const plan = raw as Plan;
  if (!ACCEPTED_SCHEMA_VERSIONS.has(plan.schemaVersion)) {
    throw new Error(`unsupported schemaVersion '${plan.schemaVersion}' (accepted: 1.1, 1.2)`);
  }
  if (!Array.isArray(plan.steps)) throw new Error("plan.steps must be an array");

  const seen = new Set<string>();
  for (const step of plan.steps) {
    if (!step.id) throw new Error("a step is missing its id");
    if (seen.has(step.id)) throw new Error(`duplicate step id: ${step.id}`);
    seen.add(step.id);
    if (!step.level || !VALID_LEVELS.has(step.level)) {
      throw new Error(`step ${step.id}: missing/invalid level (use happyPath, integrationSuite, tryToBreakIt)`);
    }
    validateStep(step);
  }
  return plan;
}

const TARGET_REQUIRING: Set<ActionName> = new Set([
  "click", "doubleClick", "rightClick", "press", "type", "keyPress", "setValue",
  "scroll", "waitFor", "assert", "highlight",
]);

function validateStep(step: Step): void {
  if (TARGET_REQUIRING.has(step.action) && !step.target) {
    const clipboardAssert = step.action === "assert" && step.assert?.property === "clipboard";
    if (!clipboardAssert) throw new Error(`step ${step.id}: action '${step.action}' requires a target`);
  }
  switch (step.action) {
    case "type":
    case "setValue":
      if (step.args?.text == null) throw new Error(`step ${step.id}: '${step.action}' requires args.text`);
      break;
    case "keyPress":
      if (step.args?.keys == null) throw new Error(`step ${step.id}: keyPress requires args.keys`);
      break;
    case "scroll":
      if (step.args?.deltaX == null && step.args?.deltaY == null)
        throw new Error(`step ${step.id}: scroll requires args.deltaX or args.deltaY`);
      break;
    case "assert":
      if (!step.assert) throw new Error(`step ${step.id}: assert requires an assert block`);
      break;
    case "wait":
      if (step.args?.seconds == null) throw new Error(`step ${step.id}: wait requires args.seconds`);
      break;
    case "caption":
      if (step.args?.text == null) throw new Error(`step ${step.id}: caption requires args.text`);
      break;
    case "pace":
      if (step.args?.typeMsPerChar == null && step.args?.stepDelayMs == null)
        throw new Error(`step ${step.id}: pace requires args.typeMsPerChar or args.stepDelayMs`);
      break;
    default:
      break;
  }
}
