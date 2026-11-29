/**
 * Statechart model for .aide files.
 *
 * A statechart is written in the aide as plain entities, so it stays
 * diffable and editable one edge at a time:
 *
 *   chart_<id>   the chart itself. props.initial names the first state.
 *   st_<id>      a state. Its parent is the chart or another st_ entity,
 *                which makes the parent a compound state. Compound states
 *                need props.initial (one of their children). props.type
 *                may be "final". props.screen and comp_* props keep their
 *                visualizer meaning.
 *   tr_<id>      a transition. props.from, props.to, props.event are
 *                required. props.guard is a named condition ("g" or "!g").
 *                props.effect is a comma list of named effects ("send").
 *                props.action and props.trigger keep their visualizer meaning.
 *
 * Only st_ entities that sit under a chart_ entity are part of a chart.
 * Flat st_/tr_ graphs without a chart keep working as before.
 *
 * Semantics follow SCXML where they overlap: a transition on a compound
 * state applies to every state inside it, the innermost matching
 * transition wins, ties go to document order, and entering a compound
 * state enters its initial child. Final states have no outgoing
 * transitions. Parallel and history states are not supported yet.
 */

export interface AideEntityLike {
  display?: string;
  parent?: string;
  props?: Record<string, unknown>;
}

export type StateKind = "atomic" | "compound" | "final";

export interface ChartState {
  id: string;
  /** Parent state id, or null for a top-level state of the chart. */
  parent: string | null;
  kind: StateKind;
  initial?: string;
  screen?: string;
  name?: string;
  children: string[];
  componentStates: Record<string, string>;
}

export interface Guard {
  name: string;
  negated: boolean;
}

export interface ChartTransition {
  id: string;
  from: string;
  /** Target state, or null for a targetless transition (stays put, runs effects). */
  to: string | null;
  event: string;
  guard?: Guard;
  effects: string[];
  action: string;
  trigger?: string;
}

export interface Statechart {
  id: string;
  name: string;
  initial: string;
  /** States in document order. */
  states: Map<string, ChartState>;
  /** Transitions in document order. */
  transitions: ChartTransition[];
}

export interface ChartIssue {
  chart: string;
  entity: string;
  code:
    | "missing_initial"
    | "unknown_initial"
    | "compound_missing_initial"
    | "compound_bad_initial"
    | "unsupported_state_type"
    | "final_has_children"
    | "final_has_transitions"
    | "unknown_state"
    | "foreign_state"
    | "missing_event"
    | "bad_guard"
    | "parent_cycle";
  message: string;
}

const ID_PREFIX_CHART = "chart_";
const ID_PREFIX_STATE = "st_";
const ID_PREFIX_TRANSITION = "tr_";

export function hasStatecharts(entities: Record<string, AideEntityLike>): boolean {
  return Object.keys(entities).some((id) => id.startsWith(ID_PREFIX_CHART));
}

/**
 * Find the chart a state belongs to by walking st_ parents up to a chart_ entity.
 */
function findChartOf(
  id: string,
  entities: Record<string, AideEntityLike>
): string | null {
  const seen = new Set<string>();
  let cur: string | undefined = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const parent: string | undefined = entities[cur]?.parent;
    if (!parent) return null;
    if (parent.startsWith(ID_PREFIX_CHART) && entities[parent]) return parent;
    if (!parent.startsWith(ID_PREFIX_STATE)) return null;
    cur = parent;
  }
  return null;
}

export function parseGuard(raw: unknown): Guard | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim();
  const m = s.match(/^(!?)\s*([A-Za-z_][A-Za-z0-9_]*)$/);
  if (!m) return null;
  return { name: m[2]!, negated: m[1] === "!" };
}

export function guardToString(g: Guard | undefined): string {
  if (!g) return "";
  return (g.negated ? "!" : "") + g.name;
}

function splitList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  return String(raw)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

export interface ExtractResult {
  charts: Statechart[];
  issues: ChartIssue[];
}

/**
 * Read every chart_ in the aide into a Statechart, and report structural issues.
 */
export function extractStatecharts(
  entities: Record<string, AideEntityLike>
): ExtractResult {
  const charts: Statechart[] = [];
  const issues: ChartIssue[] = [];

  const chartIds = Object.keys(entities).filter((id) => id.startsWith(ID_PREFIX_CHART));
  const stateChart = new Map<string, string>();
  for (const id of Object.keys(entities)) {
    if (!id.startsWith(ID_PREFIX_STATE)) continue;
    const chart = findChartOf(id, entities);
    if (chart) stateChart.set(id, chart);
  }

  for (const chartId of chartIds) {
    const chartEntity = entities[chartId]!;
    const props = chartEntity.props || {};
    const states = new Map<string, ChartState>();

    for (const [id, entity] of Object.entries(entities)) {
      if (stateChart.get(id) !== chartId) continue;
      const p = entity.props || {};
      const componentStates: Record<string, string> = {};
      for (const [k, v] of Object.entries(p)) {
        if (k.startsWith("comp_")) componentStates[k] = String(v);
      }
      const rawType = p.type === undefined ? undefined : String(p.type);
      if (rawType !== undefined && rawType !== "final" && rawType !== "atomic" && rawType !== "compound") {
        issues.push({
          chart: chartId,
          entity: id,
          code: "unsupported_state_type",
          message: `${id}: state type "${rawType}" is not supported (use final, or nest states for compound)`,
        });
      }
      states.set(id, {
        id,
        parent: entity.parent && entity.parent !== chartId ? entity.parent : null,
        kind: rawType === "final" ? "final" : "atomic",
        initial: p.initial === undefined ? undefined : String(p.initial),
        screen: p.screen === undefined ? undefined : String(p.screen),
        name: p.name === undefined ? undefined : String(p.name),
        children: [],
        componentStates,
      });
    }

    for (const st of states.values()) {
      if (st.parent) {
        const parent = states.get(st.parent);
        if (parent) parent.children.push(st.id);
      }
    }
    for (const st of states.values()) {
      if (st.children.length > 0) {
        if (st.kind === "final") {
          issues.push({
            chart: chartId,
            entity: st.id,
            code: "final_has_children",
            message: `${st.id}: a final state cannot contain other states`,
          });
        } else {
          st.kind = "compound";
        }
        if (!st.initial) {
          issues.push({
            chart: chartId,
            entity: st.id,
            code: "compound_missing_initial",
            message: `${st.id}: compound state needs props.initial naming one of its children (${st.children.join(", ")})`,
          });
        } else if (!st.children.includes(st.initial)) {
          issues.push({
            chart: chartId,
            entity: st.id,
            code: "compound_bad_initial",
            message: `${st.id}: initial "${st.initial}" is not a child of this state`,
          });
        }
      }
    }

    const initial = props.initial === undefined ? "" : String(props.initial);
    if (!initial) {
      issues.push({
        chart: chartId,
        entity: chartId,
        code: "missing_initial",
        message: `${chartId}: chart needs props.initial naming its first state`,
      });
    } else if (!states.has(initial)) {
      issues.push({
        chart: chartId,
        entity: chartId,
        code: "unknown_initial",
        message: `${chartId}: initial "${initial}" is not a state in this chart`,
      });
    }

    const transitions: ChartTransition[] = [];
    for (const [id, entity] of Object.entries(entities)) {
      if (!id.startsWith(ID_PREFIX_TRANSITION)) continue;
      const p = entity.props || {};
      const from = p.from === undefined ? "" : String(p.from);
      const belongs =
        stateChart.get(from) === chartId ||
        entity.parent === chartId;
      if (!belongs) continue;

      const toRaw = p.to === undefined || p.to === null || p.to === "" ? null : String(p.to);
      if (!states.has(from)) {
        issues.push({
          chart: chartId,
          entity: id,
          code: stateChart.has(from) ? "foreign_state" : "unknown_state",
          message: `${id}: from "${from}" is not a state in ${chartId}`,
        });
        continue;
      }
      if (toRaw !== null && !states.has(toRaw)) {
        issues.push({
          chart: chartId,
          entity: id,
          code: stateChart.has(toRaw) ? "foreign_state" : "unknown_state",
          message: `${id}: to "${toRaw}" is not a state in ${chartId}`,
        });
        continue;
      }
      const event = p.event === undefined ? "" : String(p.event).trim();
      if (!event) {
        issues.push({
          chart: chartId,
          entity: id,
          code: "missing_event",
          message: `${id}: transition needs props.event`,
        });
        continue;
      }
      const guard = parseGuard(p.guard);
      if (guard === null) {
        issues.push({
          chart: chartId,
          entity: id,
          code: "bad_guard",
          message: `${id}: guard "${String(p.guard)}" must be a name or !name`,
        });
        continue;
      }
      if (states.get(from)!.kind === "final") {
        issues.push({
          chart: chartId,
          entity: id,
          code: "final_has_transitions",
          message: `${id}: final state ${from} cannot have outgoing transitions`,
        });
        continue;
      }
      transitions.push({
        id,
        from,
        to: toRaw,
        event,
        guard: guard || undefined,
        effects: splitList(p.effect ?? p.effects),
        action: p.action === undefined ? event : String(p.action),
        trigger: p.trigger === undefined ? undefined : String(p.trigger),
      });
    }

    charts.push({
      id: chartId,
      name: String(props.name || props.title || chartId),
      initial,
      states,
      transitions,
    });
  }

  return { charts, issues };
}
