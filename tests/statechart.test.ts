import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as yaml from "js-yaml";
import { extractStatecharts, type AideEntityLike, type Statechart } from "../src/statechart/model";
import { deriveScenarios, flatten, parseEvents, reach, simulate } from "../src/statechart/semantics";
import { evaluateRule, parseRuleSpec } from "../src/statechart/rules";
import { buildLeanProject } from "../src/statechart/lean";
import { errorsByModule, findLake, leanRoot, resultsFromBuild, runLean, writeLeanProject } from "../src/statechart/lean-runner";
import { clearLeanCache, scenarioViolations } from "../src/checkers/statechart";
import { runCheck } from "../src/commands/check";

const EXAMPLE = join(import.meta.dir, "..", "examples", "chat-send");

async function exampleEntities(): Promise<Record<string, AideEntityLike>> {
  const tree = yaml.load(await readFile(join(EXAMPLE, "bantay.aide"), "utf-8")) as {
    entities: Record<string, AideEntityLike>;
  };
  return tree.entities;
}

function chartOf(entities: Record<string, AideEntityLike>): Statechart {
  const { charts, issues } = extractStatecharts(entities);
  expect(issues).toEqual([]);
  expect(charts.length).toBe(1);
  return charts[0]!;
}

/** Copy the example aide and apply edits to a cloned entity map. */
async function mutate(
  edit: (e: Record<string, AideEntityLike>) => void
): Promise<Record<string, AideEntityLike>> {
  const e = structuredClone(await exampleEntities());
  edit(e);
  return e;
}

function tr(from: string, to: string | undefined, event: string, extra: Record<string, unknown> = {}): AideEntityLike {
  return { parent: "chart_chat_send", props: { from, ...(to ? { to } : {}), event, ...extra } };
}

describe("statechart model", () => {
  test("reads the example chart with compound states", async () => {
    const chart = chartOf(await exampleEntities());
    expect(chart.initial).toBe("st_channel");
    expect(chart.states.get("st_channel")!.kind).toBe("compound");
    expect(chart.states.get("st_agent")!.children).toEqual(["st_working", "st_needs_you", "st_editing", "st_sending"]);
    expect(chart.states.get("st_sent")!.kind).toBe("final");
    expect(chart.states.get("st_idle")!.parent).toBe("st_channel");
    const submitEmpty = chart.transitions.find((t) => t.id === "tr_submit_empty")!;
    expect(submitEmpty.to).toBeNull();
    expect(submitEmpty.guard).toEqual({ name: "has_text", negated: true });
    expect(chart.transitions.find((t) => t.id === "tr_delivered")!.effects).toEqual(["send"]);
  });

  test("flat st_/tr_ graphs without a chart are not statecharts", () => {
    const { charts } = extractStatecharts({
      st_a: { props: { screen: "x" } },
      st_b: { props: { screen: "y" } },
      tr_ab: { props: { from: "st_a", to: "st_b", action: "go" } },
    });
    expect(charts).toEqual([]);
  });

  test("reports structural problems", async () => {
    const e = await mutate((e) => {
      delete e.st_agent!.props!.initial;
      e.chart_chat_send!.props!.initial = "st_nowhere";
      e.tr_bad_target = tr("st_idle", "st_nowhere", "GO");
      e.tr_no_event = tr("st_idle", "st_drafting", "");
      e.tr_bad_guard = tr("st_idle", "st_drafting", "GO", { guard: "a && b" });
      e.tr_from_final = tr("st_sent", "st_idle", "AGAIN");
    });
    const codes = extractStatecharts(e).issues.map((i) => `${i.entity}:${i.code}`).sort();
    expect(codes).toEqual(
      [
        "chart_chat_send:unknown_initial",
        "st_agent:compound_missing_initial",
        "tr_bad_guard:bad_guard",
        "tr_bad_target:unknown_state",
        "tr_from_final:final_has_transitions",
        "tr_no_event:missing_event",
      ].sort()
    );
  });
});

describe("statechart semantics", () => {
  test("every example scenario plays out", async () => {
    const e = await exampleEntities();
    const chart = chartOf(e);
    for (const [id, ent] of Object.entries(e)) {
      if (!id.startsWith("sc_")) continue;
      const sim = simulate(chart, parseEvents(ent.props!.events));
      expect({ id, ok: sim.ok, error: sim.error }).toEqual({ id, ok: true, error: undefined });
    }
  });

  test("entering a compound state enters its initial child", async () => {
    const chart = chartOf(await exampleEntities());
    const sim = simulate(chart, parseEvents("TYPE, SUBMIT [has_text]"));
    expect(sim.start).toBe("st_idle");
    expect(sim.steps.map((s) => s.to)).toEqual(["st_drafting", "st_working"]);
  });

  test("a transition on a compound state applies inside it", async () => {
    const chart = chartOf(await exampleEntities());
    const sim = simulate(chart, parseEvents("TYPE, SUBMIT [has_text], DRAFT_READY, EDIT, CANCEL"));
    expect(sim.ok).toBe(true);
    expect(sim.steps.at(-1)).toEqual({ event: "CANCEL", tr: "tr_cancel", from: "st_editing", to: "st_idle" });
  });

  test("the innermost transition wins over its parent's", async () => {
    const e = await mutate((e) => {
      e.tr_edit_cancel = tr("st_editing", "st_needs_you", "CANCEL");
    });
    const chart = chartOf(e);
    const sim = simulate(chart, parseEvents("TYPE, SUBMIT [has_text], DRAFT_READY, EDIT, CANCEL"));
    expect(sim.steps.at(-1)!.tr).toBe("tr_edit_cancel");
    expect(sim.steps.at(-1)!.to).toBe("st_needs_you");
  });

  test("a targetless transition stays put", async () => {
    const chart = chartOf(await exampleEntities());
    const sim = simulate(chart, parseEvents("TYPE, SUBMIT [!has_text]"));
    expect(sim.steps.at(-1)).toEqual({ event: "SUBMIT", tr: "tr_submit_empty", from: "st_drafting", to: "st_drafting" });
  });

  test("a guarded event must say which way the guard goes", async () => {
    const chart = chartOf(await exampleEntities());
    const sim = simulate(chart, parseEvents("TYPE, SUBMIT"));
    expect(sim.ok).toBe(false);
    expect(sim.error).toContain("SUBMIT [has_text]");
  });

  test("nothing happens after a final state", async () => {
    const chart = chartOf(await exampleEntities());
    const sim = simulate(chart, parseEvents("TYPE, SUBMIT [has_text], DRAFT_READY, DECLINE, TYPE"));
    expect(sim.ok).toBe(false);
    expect(sim.error).toContain("final");
  });

  test("flattening branches on guards and keeps leaves only", async () => {
    const chart = chartOf(await exampleEntities());
    const m = flatten(chart);
    expect(m.leaves).not.toContain("st_agent");
    const submits = m.edges.filter((x) => x.src === "st_drafting" && x.event === "SUBMIT");
    expect(submits.map((x) => [x.tr, x.dst, x.guards])).toEqual([
      ["tr_submit", "st_working", { has_text: true }],
      ["tr_submit_empty", "st_drafting", { has_text: false }],
    ]);
    // CANCEL on st_agent becomes one edge per state inside it.
    expect(m.edges.filter((x) => x.tr === "tr_cancel").map((x) => x.src).sort()).toEqual(
      ["st_editing", "st_needs_you", "st_sending", "st_working"]
    );
  });

  test("derived scenarios cover every transition and play out", async () => {
    const chart = chartOf(await exampleEntities());
    const derived = deriveScenarios(chart);
    const covered = new Set(derived.flatMap((d) => d.path.split(",")));
    for (const t of chart.transitions) expect(covered.has(t.id)).toBe(true);
    for (const d of derived) {
      const sim = simulate(chart, parseEvents(d.events));
      expect(sim.ok).toBe(true);
      expect(sim.steps.map((s) => s.tr).join(",")).toBe(d.path);
    }
  });
});

describe("statechart rules", () => {
  const rules = [
    { rule: "all_reachable" },
    { rule: "no_dead_ends" },
    { rule: "every_transition_fires" },
    { rule: "precedence", before: "approve", after: "send" },
  ];

  test("all four rules hold on the example", async () => {
    const chart = chartOf(await exampleEntities());
    for (const r of rules) {
      const spec = parseRuleSpec({ chart: "chart_chat_send", ...r });
      if (typeof spec === "string") throw new Error(spec);
      expect({ rule: r.rule, ...evaluateRule(chart, spec) }).toEqual({ rule: r.rule, holds: true, violations: [] });
    }
  });

  test("precedence fails with the path that skips approval", async () => {
    const chart = chartOf(
      await mutate((e) => {
        e.tr_retry!.props!.from = "st_working";
      })
    );
    const out = evaluateRule(chart, { chart: chart.id, rule: "precedence", before: "approve", after: "send" });
    expect(out.holds).toBe(false);
    expect(out.violations[0]!.message).toContain("RETRY → st_sending, DELIVERED → st_sent");
  });

  test("precedence is reset by the after event", async () => {
    // A second send after one approval is a violation.
    const chart = chartOf(
      await mutate((e) => {
        e.st_sent!.props!.type = undefined;
        delete e.st_sent!.props!.type;
        e.tr_again = tr("st_sent", "st_sending", "AGAIN");
      })
    );
    const out = evaluateRule(chart, { chart: chart.id, rule: "precedence", before: "approve", after: "send" });
    expect(out.holds).toBe(false);
    expect(out.violations[0]!.message).toContain("AGAIN");
  });

  test("no_dead_ends names the stuck state", async () => {
    const chart = chartOf(
      await mutate((e) => {
        delete e.tr_retry;
        delete e.tr_give_up;
      })
    );
    const out = evaluateRule(chart, { chart: chart.id, rule: "no_dead_ends" });
    expect(out.violations.map((v) => v.entity)).toEqual(["st_failed"]);
  });

  test("all_reachable names the orphan", async () => {
    const chart = chartOf(
      await mutate((e) => {
        e.st_orphan = { parent: "chart_chat_send", props: { screen: "screen_channel" } };
      })
    );
    const out = evaluateRule(chart, { chart: chart.id, rule: "all_reachable" });
    expect(out.violations.map((v) => v.entity)).toEqual(["st_orphan"]);
  });

  test("every_transition_fires catches a shadowed transition", async () => {
    const chart = chartOf(
      await mutate((e) => {
        // Same state, same event, no guard, later in the document: never wins.
        e.tr_type_twice = tr("st_idle", "st_idle", "TYPE");
      })
    );
    const out = evaluateRule(chart, { chart: chart.id, rule: "every_transition_fires" });
    expect(out.violations.map((v) => v.entity)).toEqual(["tr_type_twice"]);
  });

  test("bad rule specs are explained", () => {
    expect(parseRuleSpec({ rule: "all_reachable" })).toContain("chart");
    expect(parseRuleSpec({ chart: "c", rule: "always_works" })).toContain("one of");
    expect(parseRuleSpec({ chart: "c", rule: "precedence", before: "x" })).toContain("after");
  });
});

describe("scenario checks", () => {
  test("a scenario whose events do not play out is reported", async () => {
    const e = await mutate((e) => {
      e.sc_send_retry!.props!.events = "TYPE, SUBMIT [has_text], RETRY";
      e.sc_decline!.props!.path = "tr_type,tr_submit";
    });
    const { charts, issues } = extractStatecharts(e);
    const v = scenarioViolations({ file: "bantay.aide", content: "", entities: e, charts, issues });
    expect(v.map((x) => x.message)).toEqual([
      "sc_send_retry: step 3 (RETRY): nothing handles RETRY in st_working",
      "sc_decline: path says tr_type,tr_submit but its events take tr_type,tr_submit,tr_draft_ready,tr_decline",
    ]);
  });
});

describe("Lean export", () => {
  test("writes one module per chart and per invariant", async () => {
    const chart = chartOf(await exampleEntities());
    const spec = { chart: chart.id, rule: "precedence" as const, before: "approve", after: "send" };
    const p = await buildLeanProject([chart], [{ invId: "inv_x", spec, statement: "x" }]);
    const paths = p.files.map((f) => f.path).sort();
    expect(paths).toEqual([
      "Bantay.lean",
      "Bantay/Graph.lean",
      "BantayCharts.lean",
      "BantayCharts/chart_chat_send.lean",
      "BantayCharts/chart_chat_send/inv_x.lean",
      "lakefile.toml",
    ]);
    const inv = p.files.find((f) => f.path.endsWith("inv_x.lean"))!.content;
    expect(inv).toContain("theorem inv_x");
    expect(inv).toContain("precedence_of_cert");
    expect(inv).not.toContain("sorry");
    expect(p.files.find((f) => f.path === "Bantay/Graph.lean")!.content).not.toContain("sorry");
  });

  test("no theorem is written for a rule that does not hold", async () => {
    const chart = chartOf(
      await mutate((e) => {
        e.tr_retry!.props!.from = "st_working";
      })
    );
    const spec = { chart: chart.id, rule: "precedence" as const, before: "approve", after: "send" };
    const p = await buildLeanProject([chart], [{ invId: "inv_x", spec, statement: "x" }]);
    expect(p.modules.has("inv_x")).toBe(false);
  });

  test("maps Lean errors to modules", () => {
    const out = [
      "✖ [5/9] Building BantayCharts.c.inv_a",
      "error: ./BantayCharts/c/inv_a.lean:12:4: type mismatch",
      "BantayCharts/c.lean:3:0: error: unknown identifier 'x'",
    ].join("\n");
    const m = errorsByModule(out, "/root");
    expect(m.get("BantayCharts/c/inv_a.lean")).toEqual(["line 12: type mismatch"]);
    expect(m.get("BantayCharts/c.lean")).toEqual(["line 3: unknown identifier 'x'"]);
  });

  test("a requested proof fails when lake is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bantay-lean-missing-"));
    const saved = process.env.BANTAY_LAKE;
    process.env.BANTAY_LAKE = join(dir, "no-such-lake");
    try {
      const chart = chartOf(await exampleEntities());
      const res = await runLean(dir, [chart], [
        { invId: "inv_x", spec: { chart: chart.id, rule: "all_reachable" }, statement: "x" },
      ]);
      expect(res.ran).toBe(false);
      expect(res.results.get("inv_x")!.ok).toBe(false);
      expect(res.results.get("inv_x")!.message).toContain("lake was not found");
    } finally {
      if (saved === undefined) delete process.env.BANTAY_LAKE;
      else process.env.BANTAY_LAKE = saved;
      await rm(dir, { recursive: true, force: true });
    }
  });

  const lake = findLake();
  const withLake = lake ? test : test.skip;

  withLake(
    "lake build proves the example, and rejects a forged certificate",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "bantay-lean-"));
      try {
        const chart = chartOf(await exampleEntities());
        const invs = [
          { invId: "inv_reach", spec: { chart: chart.id, rule: "all_reachable" as const }, statement: "r" },
          { invId: "inv_finish", spec: { chart: chart.id, rule: "no_dead_ends" as const }, statement: "f" },
          { invId: "inv_fire", spec: { chart: chart.id, rule: "every_transition_fires" as const }, statement: "t" },
          {
            invId: "inv_approve",
            spec: { chart: chart.id, rule: "precedence" as const, before: "approve", after: "send" },
            statement: "a",
          },
        ];
        const ok = await runLean(dir, [chart], invs);
        expect(ok.output).not.toContain("error");
        expect(ok.ok).toBe(true);
        for (const i of invs) expect(ok.results.get(i.invId)!.ok).toBe(true);

        // Forge the certificate: claim sending is possible before approval
        // was given. Lean's kernel must reject it.
        const { root, modules } = await writeLeanProject(dir, [chart], invs);
        const file = join(root, modules.get("inv_approve")!);
        const src = await readFile(file, "utf-8");
        await writeFile(file, src.replace("| .st_sending, true => true", "| .st_sending, _ => true"));
        const proc = Bun.spawn([lake!, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
        const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
        expect(code).not.toBe(0);
        expect([...errorsByModule(out, root).keys()]).toContain(modules.get("inv_approve")!);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000
  );
});

describe("bantay check on the example", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "bantay-chat-send-"));
    await cp(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes(".bantay") && !src.endsWith("visualizer.html") });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const lake = findLake();
  const withLake = lake ? test : test.skip;

  withLake(
    "every statechart invariant passes, with Lean proofs",
    async () => {
      clearLeanCache();
      const summary = await runCheck(dir);
      expect(summary.failed).toBe(0);
      const statechart = summary.results.filter((r) => r.invariant.category === "statechart");
      expect(statechart.length).toBe(4);
      for (const r of statechart) {
        expect(r.status).toBe("pass");
        expect(r.message).toContain("proved in Lean");
      }
      expect(summary.structuralResults.find((r) => r.name === "Statecharts")!.status).toBe("pass");
    },
    120_000
  );

  test("a chart that can send without approval fails the check", async () => {
    clearLeanCache();
    const saved = process.env.BANTAY_LAKE;
    // The rule fails in TypeScript before Lean is needed, so lake is irrelevant here.
    process.env.BANTAY_LAKE = join(dir, "no-such-lake");
    const aidePath = join(dir, "bantay.aide");
    const original = await readFile(aidePath, "utf-8");
    try {
      await writeFile(
        aidePath,
        original.replace("{ from: st_failed, to: st_sending, event: RETRY }", "{ from: st_working, to: st_sending, event: RETRY }")
      );
      const summary = await runCheck(dir, { id: "inv_send_needs_approval" });
      const r = summary.results[0]!;
      expect(r.status).toBe("fail");
      expect(r.violations[0]!.message).toContain("send can happen without approve first");
    } finally {
      await writeFile(aidePath, original);
      if (saved === undefined) delete process.env.BANTAY_LAKE;
      else process.env.BANTAY_LAKE = saved;
    }
  });

  test("an invariant under Statechart with no rule in the aide fails", async () => {
    clearLeanCache();
    const invPath = join(dir, "invariants.md");
    const original = await readFile(invPath, "utf-8");
    try {
      await writeFile(invPath, original + "- [ ] **inv_missing**: Something about the chart\n");
      const summary = await runCheck(dir, { id: "inv_missing" });
      expect(summary.results[0]!.status).toBe("fail");
    } finally {
      await writeFile(invPath, original);
    }
  });
});

describe("reach", () => {
  test("every example leaf is reachable", async () => {
    const chart = chartOf(await exampleEntities());
    const m = flatten(chart);
    const r = reach(m);
    expect(m.leaves.every((l) => r.reachable.has(l))).toBe(true);
  });
});

describe("bantay statechart command", () => {
  test("validate, scenarios and xstate on the example", async () => {
    const { runStatechart, toXState } = await import("../src/commands/statechart");
    const v = await runStatechart(EXAMPLE, "validate");
    expect(v.exitCode).toBe(0);
    expect(v.output).toContain("11 states, 14 transitions");

    const s = await runStatechart(EXAMPLE, "scenarios");
    const derived = yaml.load(s.output) as Record<string, { props: { events: string } }>;
    expect(Object.keys(derived).length).toBeGreaterThan(0);

    const chart = chartOf(await exampleEntities());
    const x = toXState(chart);
    expect(x.initial).toBe("st_channel");
    expect(x.states!.st_agent!.on!.CANCEL).toEqual([{ target: "#st_channel" }]);
    expect(x.states!.st_agent!.states!.st_sending!.on!.DELIVERED).toEqual([{ target: "#st_sent", actions: ["send"] }]);
    expect(x.states!.st_sent!.type).toBe("final");

    const bad = await runStatechart(EXAMPLE, "xstate", { chart: "chart_nope" });
    expect(bad.exitCode).toBe(1);
  });
});

describe("Lean runner hardening", () => {
  const saved: Record<string, string | undefined> = {};
  let cache = "";
  beforeAll(async () => {
    cache = await mkdtemp(join(tmpdir(), "bantay-cache-"));
    for (const k of ["BANTAY_CACHE_DIR", "BANTAY_LAKE", "ELAN_HOME", "PATH"]) saved[k] = process.env[k];
    process.env.BANTAY_CACHE_DIR = cache;
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(cache, { recursive: true, force: true });
  });

  const fire = (chart: Statechart) => [
    { invId: "inv_a", spec: { chart: chart.id, rule: "all_reachable" as const }, statement: "a" },
    { invId: "inv_b", spec: { chart: chart.id, rule: "no_dead_ends" as const }, statement: "b" },
  ];

  test("builds outside the project and removes files Bantay did not write", async () => {
    const project = await mkdtemp(join(tmpdir(), "bantay-proj-"));
    try {
      const chart = chartOf(await exampleEntities());
      const root = leanRoot(project);
      expect(root.startsWith(cache)).toBe(true);
      await Bun.write(join(root, "lakefile.lean"), "-- planted");
      await Bun.write(join(root, "Evil", "X.lean"), "-- planted");
      await Bun.write(join(root, ".lake", "keep"), "cache");
      const { root: written } = await writeLeanProject(project, [chart], fire(chart));
      expect(written).toBe(root);
      expect(existsSync(join(root, "lakefile.lean"))).toBe(false);
      expect(existsSync(join(root, "Evil"))).toBe(false);
      expect(existsSync(join(root, "lakefile.toml"))).toBe(true);
      expect(existsSync(join(root, ".lake", "keep"))).toBe(true);
      expect(await readdir(project)).toEqual([]);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  test("refuses to build in a symlinked directory", async () => {
    const project = await mkdtemp(join(tmpdir(), "bantay-proj-"));
    const elsewhere = await mkdtemp(join(tmpdir(), "bantay-elsewhere-"));
    const lake = join(elsewhere, "lake");
    await Bun.write(lake, "#!/bin/sh\nexit 0\n");
    await chmod(lake, 0o755);
    process.env.BANTAY_LAKE = lake;
    try {
      const chart = chartOf(await exampleEntities());
      const root = leanRoot(project);
      await mkdir(join(root, ".."), { recursive: true });
      await symlink(elsewhere, root);
      const res = await runLean(project, [chart], fire(chart));
      expect(res.ok).toBe(false);
      expect(res.results.get("inv_a")!.message).toContain("symlink");
      await rm(root);
    } finally {
      delete process.env.BANTAY_LAKE;
      await rm(project, { recursive: true, force: true });
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  test("one rejected proof does not fail its siblings; a chart error fails all", async () => {
    const project = await mkdtemp(join(tmpdir(), "bantay-proj-"));
    const bin = await mkdtemp(join(tmpdir(), "bantay-fakelake-"));
    try {
      const chart = chartOf(await exampleEntities());
      const invs = fire(chart);
      const { modules } = await writeLeanProject(project, [chart], invs);
      const modA = modules.get("inv_a")!;
      const target = (p: string) => p.replace(/\.lean$/, "").split("/").join(".");
      const lake = join(bin, "lake");
      const run = async (body: string) => {
        await Bun.write(lake, `#!/bin/sh\ncat <<'OUT'\n${body}\nOUT\nexit 1\n`);
        await chmod(lake, 0o755);
        process.env.BANTAY_LAKE = lake;
        return runLean(project, [chart], invs);
      };

      const one = await run(
        `error: ././././${modA}:3:2: decide failed\nSome required targets logged failures:\n- ${target(modA)}`
      );
      expect(one.results.get("inv_a")!.ok).toBe(false);
      expect(one.results.get("inv_a")!.message).toContain("line 3: decide failed");
      expect(one.results.get("inv_b")!.ok).toBe(true);

      const chartMod = `BantayCharts/${modA.split("/")[1]}.lean`;
      const all = await run(
        `error: ./${chartMod}:1:0: unknown identifier\nSome required targets logged failures:\n- ${target(chartMod)}`
      );
      expect(all.results.get("inv_a")!.ok).toBe(false);
      expect(all.results.get("inv_b")!.ok).toBe(false);

      const unparsed = await run("something went wrong");
      expect(unparsed.results.get("inv_b")!.ok).toBe(false);
    } finally {
      delete process.env.BANTAY_LAKE;
      await rm(project, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("findLake uses a toolchain's own lake, never elan's proxy", async () => {
    const home = await mkdtemp(join(tmpdir(), "bantay-elan-"));
    delete process.env.BANTAY_LAKE;
    process.env.ELAN_HOME = home;
    try {
      await Bun.write(join(home, "bin", "lake"), "#!/bin/sh\n");
      await chmod(join(home, "bin", "lake"), 0o755);
      process.env.PATH = join(home, "bin");
      expect(findLake()).toBeNull();

      for (const t of ["leanprover--lean4---v4.1.0", "leanprover--lean4---v4.9.0"]) {
        await Bun.write(join(home, "toolchains", t, "bin", "lake"), "#!/bin/sh\n");
      }
      await Bun.write(join(home, "settings.toml"), 'default_toolchain = "leanprover/lean4:v4.1.0"\n');
      expect(findLake()).toBe(join(home, "toolchains", "leanprover--lean4---v4.1.0", "bin", "lake"));
    } finally {
      process.env.PATH = saved.PATH;
      delete process.env.ELAN_HOME;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("Lean export edge cases", () => {
  test("a chart with no transitions still emits a valid precedence match", async () => {
    const { charts } = extractStatecharts({
      chart_e: { props: { initial: "st_only" } },
      st_only: { parent: "chart_e", props: { final: true } },
    });
    const chart = charts[0]!;
    expect(chart.transitions.length).toBe(0);
    const spec = { chart: chart.id, rule: "precedence" as const, before: "approve", after: "send" };
    const p = await buildLeanProject([chart], [{ invId: "inv_p", spec, statement: "p" }]);
    const inv = p.files.find((f) => f.path.endsWith("inv_p.lean"))!.content;
    expect(inv).toContain("def isBefore : Tr → Bool := fun t => nomatch t");
    expect(inv).toContain("def isAfter : Tr → Bool := fun t => nomatch t");
  });
});

describe("statechart --chart filtering", () => {
  test("validate --chart ignores other charts' problems", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bantay-two-charts-"));
    try {
      const tree = yaml.load(await readFile(join(EXAMPLE, "bantay.aide"), "utf-8")) as {
        entities: Record<string, AideEntityLike>;
      };
      tree.entities.chart_broken = { props: { name: "Broken" } };
      tree.entities.st_lonely = { parent: "chart_broken", props: {} };
      tree.entities.sc_broken = { props: { chart: "chart_broken", events: "NOPE" } };
      await writeFile(join(dir, "bantay.aide"), yaml.dump(tree));
      const { runStatechart } = await import("../src/commands/statechart");
      const all = await runStatechart(dir, "validate");
      expect(all.exitCode).toBe(1);
      const one = await runStatechart(dir, "validate", { chart: "chart_chat_send" });
      expect(one.output).not.toContain("chart_broken");
      expect(one.exitCode).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("statechart invariants under --diff", () => {
  test("an aide change selects statechart invariants even beside other files", async () => {
    const { getGitDiff } = await import("../src/diff");
    const dir = await mkdtemp(join(tmpdir(), "bantay-diff-"));
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir });
    try {
      git("init", "-q");
      await writeFile(join(dir, "bantay.aide"), "entities: {}\n");
      await writeFile(join(dir, "schema.prisma"), "model A {}\n");
      git("add", ".");
      git("commit", "-qm", "init");
      await writeFile(join(dir, "bantay.aide"), "entities: { x: {} }\n");
      await writeFile(join(dir, "schema.prisma"), "model B {}\n");
      const d = await getGitDiff(dir);
      expect(d.categories.has("statechart")).toBe(true);
      expect(d.categories.has("schema")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Lean runner against real lake", () => {
  const lake = findLake();
  const withLake = lake ? test : test.skip;
  let saved: string | undefined;
  let cache = "";
  beforeAll(async () => {
    saved = process.env.BANTAY_CACHE_DIR;
    cache = await mkdtemp(join(tmpdir(), "bantay-cache-"));
    process.env.BANTAY_CACHE_DIR = cache;
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.BANTAY_CACHE_DIR;
    else process.env.BANTAY_CACHE_DIR = saved;
    await rm(cache, { recursive: true, force: true });
  });

  withLake(
    "a chart with no transitions proves a precedence rule (nomatch compiles)",
    async () => {
      const project = await mkdtemp(join(tmpdir(), "bantay-empty-"));
      try {
        const { charts } = extractStatecharts({
          chart_e: { props: { initial: "st_only" } },
          st_only: { parent: "chart_e", props: { final: true } },
        });
        const spec = { chart: "chart_e", rule: "precedence" as const, before: "approve", after: "send" };
        const res = await runLean(project, charts, [{ invId: "inv_p", spec, statement: "p" }]);
        expect(res.output).not.toContain("error");
        expect(res.ok).toBe(true);
        expect(res.results.get("inv_p")!.ok).toBe(true);
      } finally {
        await rm(project, { recursive: true, force: true });
      }
    },
    120_000
  );

  withLake(
    "a forged proof fails only its own invariant",
    async () => {
      const project = await mkdtemp(join(tmpdir(), "bantay-sibling-"));
      try {
        const chart = chartOf(await exampleEntities());
        const invs = [
          { invId: "inv_reach", spec: { chart: chart.id, rule: "all_reachable" as const }, statement: "r" },
          {
            invId: "inv_approve",
            spec: { chart: chart.id, rule: "precedence" as const, before: "approve", after: "send" },
            statement: "a",
          },
        ];
        const { root, modules } = await writeLeanProject(project, [chart], invs);
        const file = join(root, modules.get("inv_approve")!);
        const src = await readFile(file, "utf-8");
        await writeFile(file, src.replace("| .st_sending, true => true", "| .st_sending, _ => true"));
        const proc = Bun.spawn([lake!, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
        const [exitCode, out, err] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(exitCode).not.toBe(0);
        const results = resultsFromBuild(invs, modules, root, { output: out + err, exitCode });
        expect(results.get("inv_approve")!.ok).toBe(false);
        expect(results.get("inv_approve")!.message).toContain("Lean rejected");
        expect(results.get("inv_reach")!.ok).toBe(true);
      } finally {
        await rm(project, { recursive: true, force: true });
      }
    },
    120_000
  );
});

describe("review fixes", () => {
  test("module names never collide, even ignoring case", async () => {
    const { leanModuleName } = await import("../src/statechart/lean");
    expect(leanModuleName("inv_send_approval")).toBe("inv_send_approval");
    const names = ["inv_send-approval", "inv_send_approval", "inv_Send_approval", "inv_send.approval"].map(leanModuleName);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]*$/);

    const chart = chartOf(await exampleEntities());
    const spec = { chart: chart.id, rule: "all_reachable" as const };
    const p = await buildLeanProject([chart], [
      { invId: "inv_send-approval", spec, statement: "a" },
      { invId: "inv_send_approval", spec, statement: "b" },
    ]);
    const a = p.modules.get("inv_send-approval")!;
    const b = p.modules.get("inv_send_approval")!;
    expect(a).not.toBe(b);
    expect(p.files.filter((f) => f.path === a || f.path === b).length).toBe(2);
  });

  test("warnings and info lines are not errors, in either format", () => {
    const out = [
      "BantayCharts/c/inv_a.lean:12:4: warning: unused variable",
      "warning: ././BantayCharts/c/inv_b.lean:3:1: unused variable",
      "BantayCharts/c/inv_c.lean:1:0: info: note",
      "BantayCharts/c/inv_d.lean:7:2: error: type mismatch",
    ].join("\n");
    const m = errorsByModule(out, "/root");
    expect([...m.keys()]).toEqual(["BantayCharts/c/inv_d.lean"]);
  });

  test("findLake falls back to the newest toolchain by version number", async () => {
    const home = await mkdtemp(join(tmpdir(), "bantay-elan-"));
    const saved = { lake: process.env.BANTAY_LAKE, elan: process.env.ELAN_HOME };
    delete process.env.BANTAY_LAKE;
    process.env.ELAN_HOME = home;
    try {
      for (const t of ["leanprover--lean4---v4.9.0", "leanprover--lean4---v4.36.0", "leanprover--lean4---nightly"]) {
        await Bun.write(join(home, "toolchains", t, "bin", "lake"), "#!/bin/sh\n");
      }
      await Bun.write(join(home, "settings.toml"), 'default_toolchain = "stable"\n');
      expect(findLake()).toBe(join(home, "toolchains", "leanprover--lean4---v4.36.0", "bin", "lake"));
    } finally {
      if (saved.lake === undefined) delete process.env.BANTAY_LAKE;
      else process.env.BANTAY_LAKE = saved.lake;
      if (saved.elan === undefined) delete process.env.ELAN_HOME;
      else process.env.ELAN_HOME = saved.elan;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("Lean run cache", () => {
  const lake = findLake();
  const withLake = lake ? test : test.skip;

  withLake(
    "a failed run is not reused once lake is available",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "bantay-leancache-"));
      const cache = await mkdtemp(join(tmpdir(), "bantay-cache-"));
      const saved = { lake: process.env.BANTAY_LAKE, cache: process.env.BANTAY_CACHE_DIR };
      process.env.BANTAY_CACHE_DIR = cache;
      try {
        await cp(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes(".bantay") && !src.endsWith("visualizer.html") });
        clearLeanCache();
        process.env.BANTAY_LAKE = join(dir, "no-such-lake");
        const missing = await runCheck(dir);
        expect(missing.results.some((r) => r.invariant.category === "statechart" && r.status === "fail")).toBe(true);

        process.env.BANTAY_LAKE = lake!;
        const found = await runCheck(dir);
        const statechart = found.results.filter((r) => r.invariant.category === "statechart");
        expect(statechart.every((r) => r.status === "pass")).toBe(true);
      } finally {
        if (saved.lake === undefined) delete process.env.BANTAY_LAKE;
        else process.env.BANTAY_LAKE = saved.lake;
        if (saved.cache === undefined) delete process.env.BANTAY_CACHE_DIR;
        else process.env.BANTAY_CACHE_DIR = saved.cache;
        await rm(dir, { recursive: true, force: true });
        await rm(cache, { recursive: true, force: true });
      }
    },
    120_000
  );
});
