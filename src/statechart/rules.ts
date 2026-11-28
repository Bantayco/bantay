/**
 * Statechart rules: the properties an inv_ entity can ask Bantay to enforce.
 *
 *   rule: all_reachable          every state can be reached from the start
 *   rule: no_dead_ends           from every reachable state, a final state can still be reached
 *   rule: every_transition_fires every transition can fire from some reachable state
 *   rule: precedence             `after` only fires once `before` has fired since the last `after`
 *                                (before/after name an event, an effect or a transition id)
 */

import type { Statechart } from "./model";
import {
  checkPrecedence,
  edgeMatches,
  finishInfo,
  flatten,
  pathTo,
  reach,
  type FlatEdge,
} from "./semantics";

export const RULES = ["all_reachable", "no_dead_ends", "every_transition_fires", "precedence"] as const;
export type RuleName = (typeof RULES)[number];

export interface RuleSpec {
  chart: string;
  rule: RuleName;
  before?: string;
  after?: string;
}

export interface RuleViolation {
  entity: string;
  message: string;
}

export interface RuleOutcome {
  holds: boolean;
  violations: RuleViolation[];
}

export function parseRuleSpec(props: Record<string, unknown> | undefined): RuleSpec | string {
  const p = props || {};
  const chart = p.chart === undefined ? "" : String(p.chart);
  const rule = p.rule === undefined ? "" : String(p.rule);
  if (!chart) return "needs props.chart naming a chart_ entity";
  if (!(RULES as readonly string[]).includes(rule)) {
    return `needs props.rule, one of ${RULES.join(", ")}`;
  }
  const spec: RuleSpec = { chart, rule: rule as RuleName };
  if (rule === "precedence") {
    if (!p.before || !p.after) return "precedence needs props.before and props.after";
    spec.before = String(p.before);
    spec.after = String(p.after);
  }
  return spec;
}

export function describePath(path: FlatEdge[]): string {
  if (path.length === 0) return "(at start)";
  return path.map((e) => `${e.event}${guardNote(e)} → ${e.dst}`).join(", ");
}

function guardNote(e: FlatEdge): string {
  const gs = Object.entries(e.guards).map(([k, v]) => (v ? k : `!${k}`));
  return gs.length ? ` [${gs.join(", ")}]` : "";
}

export function evaluateRule(chart: Statechart, spec: RuleSpec): RuleOutcome {
  const m = flatten(chart);
  const r = reach(m);
  const violations: RuleViolation[] = [];

  switch (spec.rule) {
    case "all_reachable": {
      for (const st of chart.states.values()) {
        const ok =
          st.kind === "compound"
            ? m.leaves.some((l) => r.reachable.has(l) && isInside(chart, l, st.id))
            : r.reachable.has(st.id);
        if (!ok) violations.push({ entity: st.id, message: `${st.id} can never be reached from ${chart.initial}` });
      }
      break;
    }
    case "no_dead_ends": {
      const fin = finishInfo(m);
      if (m.finals.size === 0) {
        violations.push({ entity: chart.id, message: `${chart.id} has no final state, so nothing can finish` });
        break;
      }
      for (const leaf of m.leaves) {
        if (!r.reachable.has(leaf) || fin.canFinish.has(leaf)) continue;
        violations.push({
          entity: leaf,
          message: `${leaf} is a dead end: no final state is reachable from it. Reached by: ${describePath(pathTo(r, leaf))}`,
        });
      }
      break;
    }
    case "every_transition_fires": {
      const fired = new Set(m.edges.filter((e) => r.reachable.has(e.src)).map((e) => e.tr));
      for (const t of chart.transitions) {
        if (fired.has(t.id)) continue;
        violations.push({
          entity: t.id,
          message: `${t.id} (${t.event} from ${t.from}) can never fire: its state is unreachable or an earlier transition always wins`,
        });
      }
      break;
    }
    case "precedence": {
      const before = spec.before!;
      const after = spec.after!;
      if (!m.edges.some((e) => edgeMatches(e, after))) {
        violations.push({ entity: chart.id, message: `no transition in ${chart.id} matches "${after}"` });
        break;
      }
      const res = checkPrecedence(m, before, after);
      if (!res.holds) {
        const ce = res.counterexample!;
        const last = ce[ce.length - 1]!;
        violations.push({
          entity: last.tr,
          message: `${after} can happen without ${before} first. Path: ${describePath(ce)}`,
        });
      }
      break;
    }
  }
  return { holds: violations.length === 0, violations };
}

function isInside(chart: Statechart, leaf: string, ancestor: string): boolean {
  let cur: string | null = leaf;
  while (cur) {
    if (cur === ancestor) return true;
    cur = chart.states.get(cur)?.parent ?? null;
  }
  return false;
}
