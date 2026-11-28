/**
 * bantay statechart <validate|scenarios|xstate|lean> [--chart <id>]
 *
 *   validate   check every chart_ is well formed and every scenario's events play out
 *   scenarios  print scenarios that cover every transition, ready to paste into the aide
 *   xstate     print a chart as XState-style machine JSON
 *   lean       write the Lean project to Bantay's cache and build it
 */

import { readFile } from "fs/promises";
import { relative } from "path";
import * as yaml from "js-yaml";
import { resolveAidePath } from "@bantay/aide/node";
import { extractStatecharts, guardToString, type AideEntityLike, type Statechart } from "../statechart/model";
import { deriveScenarios } from "../statechart/semantics";
import { parseRuleSpec } from "../statechart/rules";
import { leanRoot, runLean } from "../statechart/lean-runner";
import type { LeanInvariant } from "../statechart/lean";
import { scenarioViolations } from "../checkers/statechart";

export interface StatechartCommandResult {
  output: string;
  exitCode: number;
}

export async function runStatechart(
  projectPath: string,
  sub: string,
  opts: { chart?: string; aide?: string } = {}
): Promise<StatechartCommandResult> {
  const resolved = await resolveAidePath(projectPath, opts.aide);
  const content = await readFile(resolved.path, "utf-8");
  const tree = yaml.load(content) as { entities?: Record<string, AideEntityLike> };
  const entities = tree?.entities || {};
  const { charts, issues } = extractStatecharts(entities);
  const file = relative(projectPath, resolved.path) || resolved.path;

  if (charts.length === 0) {
    return { output: `No chart_ entities in ${file}.`, exitCode: 1 };
  }
  const picked = opts.chart ? charts.filter((c) => c.id === opts.chart) : charts;
  if (picked.length === 0) {
    return { output: `Chart ${opts.chart} not found. Charts: ${charts.map((c) => c.id).join(", ")}`, exitCode: 1 };
  }

  // With --chart, report only that chart's issues and scenarios.
  const pickedIds = new Set(picked.map((c) => c.id));
  const pickedIssues = issues.filter((i) => pickedIds.has(i.chart));
  const pickedEntities = opts.chart
    ? Object.fromEntries(
        Object.entries(entities).filter(([id, e]) => {
          if (!id.startsWith("sc_")) return true;
          const chart = e.props?.chart;
          return chart ? pickedIds.has(String(chart)) : charts.length === 1;
        })
      )
    : entities;

  switch (sub) {
    case "validate": {
      const problems = [
        ...pickedIssues.map((i) => i.message),
        ...scenarioViolations({ file, content, entities: pickedEntities, charts, issues }).map((v) => v.message),
      ];
      const lines = picked.map(
        (c) => `${c.id}: ${c.states.size} states, ${c.transitions.length} transitions`
      );
      if (problems.length) lines.push("", ...problems.map((p) => `✗ ${p}`));
      else lines.push("", "✓ well formed; every scenario's events play out");
      return { output: lines.join("\n"), exitCode: problems.length ? 1 : 0 };
    }
    case "scenarios": {
      const out: Record<string, AideEntityLike> = {};
      for (const c of picked) {
        for (const d of deriveScenarios(c)) {
          out[d.id] = {
            props: { name: d.name, given: d.given, when: d.when, then: d.then, chart: d.chart, events: d.events },
          };
        }
      }
      const header = "# Scenarios that cover every reachable transition. Set each parent to a cuj_ before pasting.\n";
      return { output: header + yaml.dump(out, { lineWidth: 120 }), exitCode: 0 };
    }
    case "xstate": {
      const machines = picked.map(toXState);
      return { output: JSON.stringify(machines.length === 1 ? machines[0] : machines, null, 2), exitCode: 0 };
    }
    case "lean": {
      if (pickedIssues.length) {
        return { output: pickedIssues.map((i) => `✗ ${i.message}`).join("\n"), exitCode: 1 };
      }
      const invs: LeanInvariant[] = [];
      for (const [id, e] of Object.entries(entities)) {
        if (!id.startsWith("inv_")) continue;
        const spec = parseRuleSpec(e.props);
        if (typeof spec === "string" || !picked.some((c) => c.id === spec.chart)) continue;
        invs.push({ invId: id, spec, statement: String(e.props?.statement || id) });
      }
      const res = await runLean(projectPath, picked, invs);
      const lines = [`Lean project: ${res.root || leanRoot(projectPath)}${res.lake ? ` (lake: ${res.lake})` : ""}`];
      for (const inv of invs) {
        const r = res.results.get(inv.invId)!;
        lines.push(`${r.ok ? "✓" : "✗"} ${inv.invId} (${inv.spec.rule})${r.ok ? "" : `: ${r.message}`}`);
      }
      if (invs.length === 0) lines.push("No statechart invariants found; built the chart modules only.");
      return { output: lines.join("\n"), exitCode: res.ok && [...res.results.values()].every((r) => r.ok) ? 0 : 1 };
    }
    default:
      return {
        output: "Usage: bantay statechart <validate|scenarios|xstate|lean> [--chart <chart_id>]",
        exitCode: 1,
      };
  }
}

interface XStateNode {
  id: string;
  type?: "final";
  initial?: string;
  states?: Record<string, XStateNode>;
  on?: Record<string, Array<{ target?: string; guard?: string; actions?: string[] }>>;
}

/**
 * XState-style JSON. Every state gets its aide id, and targets use "#id".
 * A guard written "!name" needs a not() guard where the machine is used.
 */
export function toXState(chart: Statechart): XStateNode & { initial: string } {
  const build = (id: string): XStateNode => {
    const st = chart.states.get(id)!;
    const node: XStateNode = { id };
    if (st.kind === "final") node.type = "final";
    if (st.children.length) {
      node.initial = st.initial;
      node.states = Object.fromEntries(st.children.map((c) => [c, build(c)]));
    }
    const on: XStateNode["on"] = {};
    for (const t of chart.transitions.filter((t) => t.from === id)) {
      const entry: { target?: string; guard?: string; actions?: string[] } = {};
      if (t.to) entry.target = `#${t.to}`;
      if (t.guard) entry.guard = guardToString(t.guard);
      if (t.effects.length) entry.actions = t.effects;
      (on[t.event] ||= []).push(entry);
    }
    if (Object.keys(on).length) node.on = on;
    return node;
  };
  const top = [...chart.states.values()].filter((s) => !s.parent).map((s) => s.id);
  return {
    id: chart.id,
    initial: chart.initial,
    states: Object.fromEntries(top.map((id) => [id, build(id)])),
  };
}
