/**
 * Lean 4 export for statecharts.
 *
 * Bantay writes a small Lake project to a cache directory it owns
 * (see leanRoot in lean-runner.ts):
 *
 *   Bantay/Graph.lean                 generic definitions and soundness proofs
 *   BantayCharts/<chart>.lean         the flattened chart: states, transitions, edges
 *   BantayCharts/<chart>/<inv>.lean   one theorem per statechart invariant,
 *                                     proved from a certificate by `decide`
 *
 * TypeScript finds the answer (and the counterexample when there is one);
 * Lean's kernel re-checks it. No Mathlib and no dependencies, and lake is
 * run from an installed toolchain rather than elan's proxy, so a build
 * never downloads anything.
 */

// Bundled as text so `bun build` output carries it.
import graphLean from "../templates/lean/Graph.lean" with { type: "text" };
import { createHash } from "crypto";
import type { Statechart } from "./model";
import {
  checkPrecedence,
  edgeMatches,
  finishInfo,
  flatten,
  precedenceKey,
  reach,
  type FlatEdge,
  type FlatMachine,
} from "./semantics";
import type { RuleSpec } from "./rules";

export async function leanGraphLibrary(): Promise<string> {
  return graphLean;
}

/** A Lean identifier for an aide id. Plain when safe, «quoted» otherwise. */
export function leanIdent(id: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) return id;
  return `«${id.replace(/[«»\n\r]/g, "_")}»`;
}

/**
 * A Lean module/file name component for an aide id. Ids made only of
 * lowercase letters, digits and _ are used as they are; any other id gets
 * a hash of the raw id appended, so two ids never share a file, even on a
 * case-insensitive filesystem ("inv_a-b" vs "inv_a_b", "inv_A" vs "inv_a").
 */
export function leanModuleName(id: string): string {
  if (/^[a-z][a-z0-9_]*$/.test(id)) return id;
  const s = id.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 8);
  return `${/^[a-z]/.test(s) ? s : `m_${s}`}_${hash}`;
}

function leanComment(text: string): string {
  return text.replace(/-\//g, "- /").replace(/\/-/g, "/ -");
}

function edgeLit(e: FlatEdge): string {
  return `⟨.${leanIdent(e.src)}, .${leanIdent(e.tr)}, .${leanIdent(e.dst)}⟩`;
}

/** A Bool-valued match. Lean rejects a redundant wildcard, so it is added only when needed. */
function boolMatch(name: string, type: string, trues: string[], all: string[]): string {
  // A type with no constructors has no arms to match: Lean wants `nomatch`.
  if (all.length === 0) return `def ${name} : ${type} → Bool := fun t => nomatch t`;
  const lines = [`def ${name} : ${type} → Bool`];
  const set = new Set(trues);
  for (const t of all) if (set.has(t)) lines.push(`  | .${leanIdent(t)} => true`);
  if (all.some((t) => !set.has(t))) lines.push(`  | _ => false`);
  return lines.join("\n");
}

export interface LeanFile {
  /** Path relative to the Lake project root. */
  path: string;
  content: string;
}

const HEADER = "-- Written by Bantay from the .aide. Do not edit: regenerated on every `bantay check`.";

/** The per-chart module: data only, plus the theorems every chart gets. */
export function chartModule(chart: Statechart, m: FlatMachine = flatten(chart)): LeanFile {
  const mod = leanModuleName(chart.id);
  const trIds = chart.transitions.map((t) => t.id);
  const lines: string[] = [];
  lines.push(HEADER);
  lines.push(`import Bantay.Graph`);
  lines.push(``);
  lines.push(`set_option maxRecDepth 100000`);
  lines.push(``);
  lines.push(`/-! ${leanComment(chart.name)} (${leanComment(chart.id)}), flattened to leaf states. -/`);
  lines.push(`namespace BantayCharts.${mod}`);
  lines.push(`open Bantay`);
  lines.push(``);
  lines.push(`inductive State where`);
  for (const s of m.leaves) lines.push(`  | ${leanIdent(s)}`);
  lines.push(`deriving DecidableEq, Repr`);
  lines.push(``);
  lines.push(`inductive Tr where`);
  for (const t of trIds) lines.push(`  | ${leanIdent(t)}`);
  lines.push(`deriving DecidableEq, Repr`);
  lines.push(``);
  lines.push(`def all : List State := [${m.leaves.map((s) => "." + leanIdent(s)).join(", ")}]`);
  lines.push(`theorem all_complete : ∀ s, s ∈ all := by intro s; cases s <;> decide`);
  lines.push(``);
  lines.push(`def allTr : List Tr := [${trIds.map((s) => "." + leanIdent(s)).join(", ")}]`);
  lines.push(
    trIds.length > 0
      ? `theorem allTr_complete : ∀ t, t ∈ allTr := by intro t; cases t <;> decide`
      : `theorem allTr_complete : ∀ t, t ∈ allTr := by intro t; cases t`
  );
  lines.push(``);
  lines.push(`def init : State := .${leanIdent(m.init)}`);
  lines.push(``);
  lines.push(boolMatch("final", "State", [...m.finals], m.leaves));
  lines.push(``);
  lines.push(`/-- Every move a transition can make, one edge per guard outcome. -/`);
  lines.push(`def edges : List (Edge State Tr) := [`);
  lines.push(m.edges.map((e) => `  ${edgeLit(e)}`).join(",\n"));
  lines.push(`]`);
  lines.push(``);
  lines.push(`/-- Final states have no way out. -/`);
  lines.push(`theorem finals_have_no_exits : ∀ e ∈ edges, final e.src = false := by decide`);
  lines.push(``);
  lines.push(`end BantayCharts.${mod}`);
  return { path: `BantayCharts/${mod}.lean`, content: lines.join("\n") + "\n" };
}

function rankFn(name: string, m: FlatMachine, values: Map<string, number>): string {
  const lines = [`def ${name} : State → Nat`];
  for (const s of m.leaves) if (values.has(s)) lines.push(`  | .${leanIdent(s)} => ${values.get(s)}`);
  if (m.leaves.some((s) => !values.has(s))) lines.push(`  | _ => 0`);
  return lines.join("\n");
}

function edgeFn(name: string, m: FlatMachine, values: Map<string, FlatEdge>): string {
  const lines = [`def ${name} : State → Option (Edge State Tr)`];
  for (const s of m.leaves) if (values.has(s)) lines.push(`  | .${leanIdent(s)} => some ${edgeLit(values.get(s)!)}`);
  if (m.leaves.some((s) => !values.has(s))) lines.push(`  | _ => none`);
  return lines.join("\n");
}

/**
 * The per-invariant module. Returns null when the rule does not hold:
 * there is no certificate to give, and TypeScript already reports why.
 */
export function invariantModule(
  chart: Statechart,
  invId: string,
  spec: RuleSpec,
  statement: string,
  m: FlatMachine = flatten(chart)
): LeanFile | null {
  const cmod = leanModuleName(chart.id);
  const imod = leanModuleName(invId);
  const r = reach(m);
  const trIds = chart.transitions.map((t) => t.id);
  const lines: string[] = [];
  lines.push(HEADER);
  lines.push(`import BantayCharts.${cmod}`);
  lines.push(``);
  lines.push(`set_option maxRecDepth 100000`);
  lines.push(``);
  lines.push(`namespace BantayCharts.${cmod}.${imod}`);
  lines.push(`open Bantay BantayCharts.${cmod}`);
  lines.push(``);
  const doc = `/-- ${leanComment(invId)}: ${leanComment(statement)} -/`;
  const thm = leanIdent(invId);

  switch (spec.rule) {
    case "all_reachable": {
      if (m.leaves.some((l) => !r.reachable.has(l))) return null;
      lines.push(edgeFn("pred", m, r.pred));
      lines.push(``);
      lines.push(rankFn("rank", m, r.depth));
      lines.push(``);
      lines.push(doc);
      lines.push(`theorem ${thm} : ∀ s, Reachable init edges s :=`);
      lines.push(`  all_reachable_of_cert all all_complete init edges pred rank (by decide)`);
      break;
    }
    case "no_dead_ends": {
      const fin = finishInfo(m);
      if (m.finals.size === 0) return null;
      if ([...r.reachable].some((s) => !fin.canFinish.has(s))) return null;
      lines.push(boolMatch("inv", "State", [...r.reachable], m.leaves));
      lines.push(``);
      lines.push(edgeFn("succ", m, fin.succ));
      lines.push(``);
      lines.push(rankFn("dist", m, fin.dist));
      lines.push(``);
      lines.push(doc);
      lines.push(`theorem ${thm} : ∀ s, Reachable init edges s → CanFinish edges final s :=`);
      lines.push(`  no_dead_ends_of_cert all all_complete init edges final inv succ dist (by decide) (by decide)`);
      break;
    }
    case "every_transition_fires": {
      const wit = new Map<string, FlatEdge>();
      for (const t of chart.transitions) {
        const e = m.edges.find((x) => x.tr === t.id && r.reachable.has(x.src));
        if (!e) return null;
        wit.set(t.id, e);
      }
      lines.push(boolMatch("inv", "State", [...r.reachable], m.leaves));
      lines.push(``);
      lines.push(edgeFn("pred", m, r.pred));
      lines.push(``);
      lines.push(rankFn("rank", m, r.depth));
      lines.push(``);
      if (chart.transitions.length === 0) {
        lines.push(`def wit : Tr → Edge State Tr := fun t => nomatch t`);
      } else {
        lines.push(`def wit : Tr → Edge State Tr`);
        for (const t of chart.transitions) lines.push(`  | .${leanIdent(t.id)} => ${edgeLit(wit.get(t.id)!)}`);
      }
      lines.push(``);
      lines.push(doc);
      lines.push(`theorem ${thm} : ∀ t, ∃ e ∈ edges, e.tr = t ∧ Reachable init edges e.src :=`);
      lines.push(
        `  every_transition_fires_of_cert all all_complete allTr allTr_complete init edges inv pred rank wit (by decide) (by decide)`
      );
      break;
    }
    case "precedence": {
      const before = spec.before!;
      const after = spec.after!;
      const res = checkPrecedence(m, before, after);
      if (!res.holds) return null;
      const matching = (name: string) =>
        chart.transitions
          .filter((t) => edgeMatches({ src: "", tr: t.id, event: t.event, dst: "", effects: t.effects, guards: {} }, name))
          .map((t) => t.id);
      lines.push(`/-- Transitions that count as "${leanComment(before)}". -/`);
      lines.push(boolMatch("isBefore", "Tr", matching(before), trIds));
      lines.push(``);
      lines.push(`/-- Transitions that count as "${leanComment(after)}". -/`);
      lines.push(boolMatch("isAfter", "Tr", matching(after), trIds));
      lines.push(``);
      const invLines = [`def inv : State → Bool → Bool`];
      let covered = 0;
      for (const s of m.leaves) {
        for (const f of [false, true]) {
          if (res.reachable.has(precedenceKey(s, f))) {
            invLines.push(`  | .${leanIdent(s)}, ${f} => true`);
            covered++;
          }
        }
      }
      if (covered < m.leaves.length * 2) invLines.push(`  | _, _ => false`);
      lines.push(invLines.join("\n"));
      lines.push(``);
      lines.push(doc);
      lines.push(`theorem ${thm} : ∀ s f, PrecReach init edges isBefore isAfter s f →`);
      lines.push(`    ∀ e ∈ edges, e.src = s → isAfter e.tr = true → f = true :=`);
      lines.push(`  precedence_of_cert init edges isBefore isAfter inv (by decide)`);
      break;
    }
  }
  lines.push(``);
  lines.push(`end BantayCharts.${cmod}.${imod}`);
  return { path: `BantayCharts/${cmod}/${imod}.lean`, content: lines.join("\n") + "\n" };
}

export interface LeanInvariant {
  invId: string;
  statement: string;
  spec: RuleSpec;
}

export interface LeanProject {
  files: LeanFile[];
  /** invariant id → module path, for invariants that got a certificate */
  modules: Map<string, string>;
}

export async function buildLeanProject(
  charts: Statechart[],
  invariants: LeanInvariant[]
): Promise<LeanProject> {
  const files: LeanFile[] = [];
  const modules = new Map<string, string>();
  files.push({ path: "Bantay/Graph.lean", content: await leanGraphLibrary() });
  files.push({ path: "Bantay.lean", content: `${HEADER}\nimport Bantay.Graph\n` });
  files.push({
    path: "lakefile.toml",
    content: `# Written by Bantay. Do not edit.\nname = "bantay_charts"\ndefaultTargets = ["BantayCharts"]\n\n[[lean_lib]]\nname = "Bantay"\n\n[[lean_lib]]\nname = "BantayCharts"\n`,
  });
  const imports: string[] = [];
  for (const chart of charts) {
    const m = flatten(chart);
    const cm = chartModule(chart, m);
    files.push(cm);
    imports.push(`BantayCharts.${leanModuleName(chart.id)}`);
    for (const inv of invariants.filter((i) => i.spec.chart === chart.id)) {
      const im = invariantModule(chart, inv.invId, inv.spec, inv.statement, m);
      if (!im) continue;
      files.push(im);
      modules.set(inv.invId, im.path);
      imports.push(`BantayCharts.${leanModuleName(chart.id)}.${leanModuleName(inv.invId)}`);
    }
  }
  files.push({
    path: "BantayCharts.lean",
    content: `${HEADER}\n${imports.map((i) => `import ${i}`).join("\n")}\n`,
  });
  return { files, modules };
}
