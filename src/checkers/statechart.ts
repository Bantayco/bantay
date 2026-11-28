/**
 * Statechart checkers.
 *
 * Structural ("Statecharts"): runs whenever the aide has a chart_ entity.
 * Every chart must be well formed, and every scenario that lists events
 * must play out on its chart (and match its path, if it also gives one).
 *
 * Category "statechart": runs for invariants under "## Statechart" in
 * invariants.md. The matching inv_ entity in the aide says which rule:
 *
 *   inv_send_needs_approval:
 *     parent: invariants
 *     props:
 *       statement: A message is only sent after the person approves it
 *       category: statechart
 *       chart: chart_chat_send
 *       rule: precedence        # all_reachable | no_dead_ends | every_transition_fires | precedence
 *       before: approve
 *       after: send
 *       prover: lean            # optional: also prove it in Lean 4
 *
 * With prover: lean the invariant passes only if TypeScript finds the rule
 * holds and `lake build` accepts the generated proof. If lake is missing
 * the invariant fails, so a requested proof never passes silently.
 */

import { readFile } from "fs/promises";
import { relative } from "path";
import * as yaml from "js-yaml";
import { resolveAidePath } from "@bantay/aide/node";
import type {
  Checker,
  CheckResult,
  CheckerContext,
  CheckViolation,
  StructuralChecker,
  StructuralCheckResult,
} from "./types";
import type { Invariant } from "../generators/invariants";
import { extractStatecharts, type AideEntityLike, type ChartIssue, type Statechart } from "../statechart/model";
import { parseEvents, simulate } from "../statechart/semantics";
import { evaluateRule, parseRuleSpec, type RuleSpec } from "../statechart/rules";
import { runLean, type LeanRunResult } from "../statechart/lean-runner";
import type { LeanInvariant } from "../statechart/lean";

interface LoadedAide {
  file: string;
  content: string;
  entities: Record<string, AideEntityLike>;
  charts: Statechart[];
  issues: ChartIssue[];
}

async function loadAide(projectPath: string): Promise<LoadedAide | null> {
  try {
    const resolved = await resolveAidePath(projectPath);
    const content = await readFile(resolved.path, "utf-8");
    const tree = yaml.load(content) as { entities?: Record<string, AideEntityLike> };
    const entities = tree?.entities || {};
    const { charts, issues } = extractStatecharts(entities);
    return { file: relative(projectPath, resolved.path) || resolved.path, content, entities, charts, issues };
  } catch {
    return null;
  }
}

/** Scenario problems: events that do not play out, or disagree with path. */
export function scenarioViolations(aide: LoadedAide): CheckViolation[] {
  const out: CheckViolation[] = [];
  const byId = new Map(aide.charts.map((c) => [c.id, c]));
  for (const [id, entity] of Object.entries(aide.entities)) {
    if (!id.startsWith("sc_")) continue;
    const p = entity.props || {};
    if (p.events === undefined) continue;
    const chart = p.chart ? byId.get(String(p.chart)) : aide.charts.length === 1 ? aide.charts[0] : undefined;
    if (!chart) {
      out.push({
        filePath: aide.file,
        message: p.chart
          ? `${id}: chart ${String(p.chart)} not found`
          : `${id}: has events but no props.chart, and the aide has ${aide.charts.length} charts`,
      });
      continue;
    }
    const sim = simulate(chart, parseEvents(p.events));
    if (!sim.ok) {
      out.push({ filePath: aide.file, message: `${id}: ${sim.error}` });
      continue;
    }
    if (p.path !== undefined) {
      const written = String(p.path).split(",").map((s) => s.trim()).filter(Boolean).join(",");
      const played = sim.steps.map((s) => s.tr).join(",");
      if (written !== played) {
        out.push({
          filePath: aide.file,
          message: `${id}: path says ${written} but its events take ${played}`,
        });
      }
    }
  }
  return out;
}

export const statechartStructuralChecker: StructuralChecker = {
  name: "Statecharts",
  description: "Every chart_ is well formed, and every scenario's events play out on its chart",

  async shouldRun(context: CheckerContext): Promise<boolean> {
    const aide = await loadAide(context.projectPath);
    return !!aide && aide.charts.length > 0;
  },

  async check(context: CheckerContext): Promise<StructuralCheckResult> {
    const aide = await loadAide(context.projectPath);
    if (!aide) return { name: "Statecharts", status: "pass", violations: [] };
    const violations: CheckViolation[] = [
      ...aide.issues.map((i) => ({ filePath: aide.file, message: i.message })),
      ...scenarioViolations(aide),
    ];
    return {
      name: "Statecharts",
      status: violations.length ? "fail" : "pass",
      violations,
      message: violations.length ? undefined : `${aide.charts.length} chart(s) well formed`,
    };
  },
};

// One Lean build per aide content, shared by every statechart invariant in a check.
const leanRuns = new Map<string, Promise<LeanRunResult>>();

function leanInvariants(aide: LoadedAide): LeanInvariant[] {
  const out: LeanInvariant[] = [];
  for (const [id, entity] of Object.entries(aide.entities)) {
    if (!id.startsWith("inv_")) continue;
    const p = entity.props || {};
    if (p.prover !== "lean") continue;
    const spec = parseRuleSpec(p);
    if (typeof spec === "string") continue;
    out.push({ invId: id, spec, statement: String(p.statement || id) });
  }
  return out;
}

function leanFor(projectPath: string, aide: LoadedAide): Promise<LeanRunResult> {
  const key = `${projectPath}\u0000${aide.content}`;
  let run = leanRuns.get(key);
  if (!run) {
    // A chart with structural issues is not exported; its invariants fail on those issues first.
    const broken = new Set(aide.issues.map((i) => i.chart));
    const charts = aide.charts.filter((c) => !broken.has(c.id));
    const invs = leanInvariants(aide).filter((i) => charts.some((c) => c.id === i.spec.chart));
    run = runLean(projectPath, charts, invs);
    leanRuns.set(key, run);
    // Keep only successful builds: a failure (lake missing, a timeout) may
    // not happen again once the environment changes.
    run.then(
      (r) => {
        if (!r.ok) leanRuns.delete(key);
      },
      () => leanRuns.delete(key)
    );
  }
  return run;
}

/** Forget cached Lean builds (for tests and long-running processes). */
export function clearLeanCache(): void {
  leanRuns.clear();
}

function fail(invariant: Invariant, file: string, messages: string[], message?: string): CheckResult {
  return {
    invariant,
    status: "fail",
    violations: messages.map((m) => ({ filePath: file, message: m })),
    message,
  };
}

export const statechartChecker: Checker = {
  category: "statechart",

  async check(invariant: Invariant, context: CheckerContext): Promise<CheckResult> {
    const aide = await loadAide(context.projectPath);
    if (!aide) {
      return fail(invariant, "bantay.aide", ["No aide file found to read the statechart from"]);
    }
    const entity = aide.entities[invariant.id];
    if (!entity) {
      return fail(invariant, aide.file, [
        `${invariant.id} is under Statechart in invariants.md but has no inv_ entity in the aide saying which chart and rule`,
      ]);
    }
    const spec = parseRuleSpec(entity.props);
    if (typeof spec === "string") return fail(invariant, aide.file, [`${invariant.id}: ${spec}`]);

    const chart = aide.charts.find((c) => c.id === spec.chart);
    if (!chart) return fail(invariant, aide.file, [`${invariant.id}: chart ${spec.chart} not found`]);
    const issues = aide.issues.filter((i) => i.chart === chart.id);
    if (issues.length) {
      return fail(
        invariant,
        aide.file,
        issues.map((i) => i.message),
        `${chart.id} is not well formed`
      );
    }

    const outcome = evaluateRule(chart, spec as RuleSpec);
    if (!outcome.holds) {
      return fail(
        invariant,
        aide.file,
        outcome.violations.map((v) => v.message),
        `${spec.rule} does not hold on ${chart.id}`
      );
    }

    if (entity.props?.prover === "lean") {
      const run = await leanFor(context.projectPath, aide);
      const res = run.results.get(invariant.id);
      if (!res || !res.ok) {
        return fail(
          invariant,
          aide.file,
          [res?.message || "Lean did not check this invariant"],
          "Lean proof failed"
        );
      }
      return {
        invariant,
        status: "pass",
        violations: [],
        message: `${spec.rule} holds on ${chart.id}; proved in Lean (${res.module})`,
      };
    }

    return { invariant, status: "pass", violations: [], message: `${spec.rule} holds on ${chart.id}` };
  },
};
