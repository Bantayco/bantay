/**
 * Statechart semantics: flattening, simulation and analysis.
 *
 * Everything here is deterministic: states, events and edges are always
 * visited in document order, so the same aide gives the same answer.
 */

import type { ChartTransition, Statechart } from "./model";
import { guardToString } from "./model";

/** One possible move between leaf states. */
export interface FlatEdge {
  src: string;
  tr: string;
  event: string;
  dst: string;
  effects: string[];
  /** Guard values this move assumes, e.g. { approved: true }. */
  guards: Record<string, boolean>;
}

export interface FlatMachine {
  chart: string;
  /** Atomic and final states, document order. */
  leaves: string[];
  init: string;
  finals: Set<string>;
  edges: FlatEdge[];
  events: string[];
}

export function ancestors(chart: Statechart, id: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = chart.states.get(cur)?.parent ?? null;
  }
  return out;
}

/** The leaf you land in when entering a state (follows initial children). */
export function entryLeaf(chart: Statechart, id: string): string {
  const seen = new Set<string>();
  let cur = id;
  while (!seen.has(cur)) {
    seen.add(cur);
    const st = chart.states.get(cur);
    if (!st || st.kind !== "compound") return cur;
    cur = st.initial && st.children.includes(st.initial) ? st.initial : st.children[0]!;
  }
  return cur;
}

export function leafStates(chart: Statechart): string[] {
  return [...chart.states.values()].filter((s) => s.kind !== "compound").map((s) => s.id);
}

function eventsOf(chart: Statechart): string[] {
  const seen: string[] = [];
  for (const t of chart.transitions) if (!seen.includes(t.event)) seen.push(t.event);
  return seen;
}

/** Transitions that could answer `event` in `leaf`, innermost source first, document order. */
function candidates(chart: Statechart, leaf: string, event: string): ChartTransition[] {
  const out: ChartTransition[] = [];
  for (const s of ancestors(chart, leaf)) {
    for (const t of chart.transitions) if (t.from === s && t.event === event) out.push(t);
  }
  return out;
}

/**
 * Every outcome of `event` in `leaf` over all guard values.
 * Each outcome is the transition taken and the guard values it assumed.
 */
function outcomes(
  chart: Statechart,
  leaf: string,
  event: string
): Array<{ t: ChartTransition; guards: Record<string, boolean> }> {
  const cands = candidates(chart, leaf, event);
  const result: Array<{ t: ChartTransition; guards: Record<string, boolean> }> = [];
  const walk = (i: number, assign: Record<string, boolean>) => {
    if (i >= cands.length) return;
    const c = cands[i]!;
    if (!c.guard) {
      result.push({ t: c, guards: assign });
      return;
    }
    const need = !c.guard.negated;
    if (c.guard.name in assign) {
      if (assign[c.guard.name] === need) result.push({ t: c, guards: assign });
      else walk(i + 1, assign);
      return;
    }
    result.push({ t: c, guards: { ...assign, [c.guard.name]: need } });
    walk(i + 1, { ...assign, [c.guard.name]: !need });
  };
  walk(0, {});
  return result;
}

/** Flatten a chart to a graph over leaf states. Guards become choices. */
export function flatten(chart: Statechart): FlatMachine {
  const leaves = leafStates(chart);
  const finals = new Set(leaves.filter((id) => chart.states.get(id)!.kind === "final"));
  const events = eventsOf(chart);
  const edges: FlatEdge[] = [];
  for (const leaf of leaves) {
    if (finals.has(leaf)) continue;
    for (const ev of events) {
      for (const { t, guards } of outcomes(chart, leaf, ev)) {
        edges.push({
          src: leaf,
          tr: t.id,
          event: ev,
          dst: t.to === null ? leaf : entryLeaf(chart, t.to),
          effects: t.effects,
          guards,
        });
      }
    }
  }
  return { chart: chart.id, leaves, init: entryLeaf(chart, chart.initial), finals, edges, events };
}

/** Does this edge match a name used in a rule (an event or an effect)? */
export function edgeMatches(edge: FlatEdge, name: string): boolean {
  return edge.event === name || edge.effects.includes(name) || edge.tr === name;
}

// ---------------------------------------------------------------------------
// Reachability

export interface ReachInfo {
  reachable: Set<string>;
  /** Shortest-path tree: the edge used to first reach each leaf. */
  pred: Map<string, FlatEdge>;
  depth: Map<string, number>;
}

export function reach(m: FlatMachine): ReachInfo {
  const reachable = new Set<string>([m.init]);
  const pred = new Map<string, FlatEdge>();
  const depth = new Map<string, number>([[m.init, 0]]);
  const queue = [m.init];
  while (queue.length) {
    const s = queue.shift()!;
    for (const e of m.edges) {
      if (e.src !== s || reachable.has(e.dst)) continue;
      reachable.add(e.dst);
      pred.set(e.dst, e);
      depth.set(e.dst, depth.get(s)! + 1);
      queue.push(e.dst);
    }
  }
  return { reachable, pred, depth };
}

export function pathTo(info: ReachInfo, leaf: string): FlatEdge[] {
  const path: FlatEdge[] = [];
  let cur = leaf;
  while (info.pred.has(cur)) {
    const e = info.pred.get(cur)!;
    path.unshift(e);
    cur = e.src;
  }
  return path;
}

export interface FinishInfo {
  /** Leaves that can reach a final state. */
  canFinish: Set<string>;
  /** First edge of a shortest path to a final state. */
  succ: Map<string, FlatEdge>;
  dist: Map<string, number>;
}

export function finishInfo(m: FlatMachine): FinishInfo {
  const canFinish = new Set<string>(m.finals);
  const succ = new Map<string, FlatEdge>();
  const dist = new Map<string, number>();
  for (const f of m.finals) dist.set(f, 0);
  let frontier = [...m.finals];
  let d = 0;
  while (frontier.length) {
    d++;
    const next: string[] = [];
    for (const e of m.edges) {
      if (canFinish.has(e.src) || !frontier.includes(e.dst)) continue;
      canFinish.add(e.src);
      succ.set(e.src, e);
      dist.set(e.src, d);
      next.push(e.src);
    }
    frontier = next;
  }
  return { canFinish, succ, dist };
}

export function pathToFinal(info: FinishInfo, leaf: string): FlatEdge[] {
  const path: FlatEdge[] = [];
  let cur = leaf;
  const seen = new Set<string>();
  while (info.succ.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const e = info.succ.get(cur)!;
    path.push(e);
    cur = e.dst;
  }
  return path;
}

// ---------------------------------------------------------------------------
// Precedence ("after" only fires once "before" has fired since the last "after")

export interface PrecedenceResult {
  holds: boolean;
  /** Reachable (leaf, flag) pairs; flag = "before" seen since last "after". */
  reachable: Set<string>;
  counterexample?: FlatEdge[];
}

export function precedenceKey(leaf: string, flag: boolean): string {
  return `${leaf}|${flag ? 1 : 0}`;
}

export function monitorNext(edge: FlatEdge, flag: boolean, before: string, after: string): boolean {
  const f1 = edgeMatches(edge, after) ? false : flag;
  return edgeMatches(edge, before) ? true : f1;
}

export function checkPrecedence(m: FlatMachine, before: string, after: string): PrecedenceResult {
  const start = precedenceKey(m.init, false);
  const reachable = new Set<string>([start]);
  const pred = new Map<string, { from: string; edge: FlatEdge }>();
  const queue: Array<[string, boolean]> = [[m.init, false]];
  while (queue.length) {
    const [s, f] = queue.shift()!;
    const key = precedenceKey(s, f);
    for (const e of m.edges) {
      if (e.src !== s) continue;
      if (edgeMatches(e, after) && !f) {
        const path: FlatEdge[] = [e];
        let cur = key;
        while (pred.has(cur)) {
          const p = pred.get(cur)!;
          path.unshift(p.edge);
          cur = p.from;
        }
        return { holds: false, reachable, counterexample: path };
      }
      const nf = monitorNext(e, f, before, after);
      const nk = precedenceKey(e.dst, nf);
      if (reachable.has(nk)) continue;
      reachable.add(nk);
      pred.set(nk, { from: key, edge: e });
      queue.push([e.dst, nf]);
    }
  }
  return { holds: true, reachable };
}

// ---------------------------------------------------------------------------
// Simulation (used by scenarios)

export interface ScenarioStep {
  event: string;
  guards: Record<string, boolean>;
}

export interface SimulatedStep {
  event: string;
  tr: string;
  from: string;
  to: string;
}

export interface SimulationResult {
  ok: boolean;
  start: string;
  steps: SimulatedStep[];
  end: string;
  error?: string;
}

/**
 * Parse a scenario's events prop.
 * "OPEN, TYPE, SEND [approved], SEND [!has_text]" or a YAML list of the same.
 */
export function parseEvents(raw: unknown): ScenarioStep[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const x of raw) items.push(String(x));
  } else if (raw !== undefined && raw !== null) {
    let depth = 0;
    let buf = "";
    for (const ch of String(raw)) {
      if (ch === "[") depth++;
      if (ch === "]") depth--;
      if (ch === "," && depth === 0) {
        items.push(buf);
        buf = "";
      } else buf += ch;
    }
    items.push(buf);
  }
  const steps: ScenarioStep[] = [];
  for (const item of items) {
    const s = item.trim();
    if (!s) continue;
    const m = s.match(/^([^\[\]]+?)\s*(?:\[([^\]]*)\])?$/);
    const event = (m?.[1] ?? s).trim();
    const guards: Record<string, boolean> = {};
    if (m && m[2]) {
      for (const g of m[2].split(",")) {
        const gs = g.trim();
        if (!gs) continue;
        if (gs.startsWith("!")) guards[gs.slice(1).trim()] = false;
        else guards[gs] = true;
      }
    }
    steps.push({ event, guards });
  }
  return steps;
}

export function simulate(chart: Statechart, steps: ScenarioStep[]): SimulationResult {
  const start = entryLeaf(chart, chart.initial);
  let cur = start;
  const out: SimulatedStep[] = [];
  for (const [i, step] of steps.entries()) {
    const st = chart.states.get(cur);
    if (st?.kind === "final") {
      return { ok: false, start, steps: out, end: cur, error: `step ${i + 1} (${step.event}): ${cur} is final, nothing can happen after it` };
    }
    let taken: ChartTransition | null = null;
    for (const c of candidates(chart, cur, step.event)) {
      if (!c.guard) {
        taken = c;
        break;
      }
      if (!(c.guard.name in step.guards)) {
        return {
          ok: false,
          start,
          steps: out,
          end: cur,
          error: `step ${i + 1} (${step.event}): ${c.id} is guarded by ${guardToString(c.guard)}; write ${step.event} [${c.guard.name}] or ${step.event} [!${c.guard.name}]`,
        };
      }
      if (step.guards[c.guard.name] === !c.guard.negated) {
        taken = c;
        break;
      }
    }
    if (!taken) {
      return { ok: false, start, steps: out, end: cur, error: `step ${i + 1} (${step.event}): nothing handles ${step.event} in ${cur}` };
    }
    const to = taken.to === null ? cur : entryLeaf(chart, taken.to);
    out.push({ event: step.event, tr: taken.id, from: cur, to });
    cur = to;
  }
  return { ok: true, start, steps: out, end: cur };
}

// ---------------------------------------------------------------------------
// Scenario derivation: a covering set of event sequences

export interface DerivedScenario {
  id: string;
  name: string;
  chart: string;
  events: string;
  path: string;
  given: string;
  when: string;
  then: string;
  states: string[];
}

function formatStep(e: FlatEdge): string {
  const gs = Object.entries(e.guards).map(([k, v]) => (v ? k : `!${k}`));
  return gs.length ? `${e.event} [${gs.join(", ")}]` : e.event;
}

/**
 * One scenario per transition not yet covered: shortest way in, the
 * transition, shortest way out to a final state.
 */
export function deriveScenarios(chart: Statechart): DerivedScenario[] {
  const m = flatten(chart);
  const r = reach(m);
  const fin = finishInfo(m);
  const covered = new Set<string>();
  const out: DerivedScenario[] = [];
  const stateName = (id: string) => chart.states.get(id)?.name || id;
  for (const t of chart.transitions) {
    if (covered.has(t.id)) continue;
    const edge = m.edges.find((e) => e.tr === t.id && r.reachable.has(e.src));
    if (!edge) continue;
    const path = [...pathTo(r, edge.src), edge, ...pathToFinal(fin, edge.dst)];
    for (const e of path) covered.add(e.tr);
    const states = [m.init, ...path.map((e) => e.dst)];
    const end = states[states.length - 1]!;
    out.push({
      id: `sc_${chart.id.replace(/^chart_/, "")}_${t.id.replace(/^tr_/, "")}`,
      name: `${t.action} (${t.id})`,
      chart: chart.id,
      events: path.map(formatStep).join(", "),
      path: path.map((e) => e.tr).join(","),
      given: `In ${stateName(m.init)}`,
      when: path.map((e) => e.event).join(", then "),
      then: `Ends in ${stateName(end)}${m.finals.has(end) ? "" : " (not final)"}`,
      states,
    });
  }
  return out;
}
