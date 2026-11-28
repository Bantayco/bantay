import { describe, test, expect, afterAll } from "bun:test";
import { cp, mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { computeGraphLayout, shutdownLayout, NODE_WIDTH, NODE_HEIGHT } from "../src/commands/visualize/layout";
import type { GraphTransition, ScreenState } from "../src/commands/visualize/types";

const EXAMPLE = join(import.meta.dir, "..", "examples", "chat-send");

const st = (id: string, parent?: string): ScreenState => ({ id, screen: "s", componentStates: {}, ...(parent ? { parent } : {}) });
const tr = (id: string, from: string, to: string, action = id): GraphTransition => ({ id, from, to, action });

afterAll(() => shutdownLayout());

describe("ELK layout", () => {
  const states = [st("st_a"), st("st_group"), st("st_b", "st_group"), st("st_c", "st_group"), st("st_d")];
  const transitions = [
    tr("tr_ab", "st_a", "st_group"),
    tr("tr_bc", "st_b", "st_c"),
    tr("tr_cb", "st_c", "st_b", "back"), // a cycle
    tr("tr_cd", "st_c", "st_d"),
    tr("tr_da", "st_d", "st_a", "again"), // a cycle across the group
    tr("tr_dd", "st_d", "st_d", "stay"), // a self loop
  ];

  test("places every state and routes every edge", async () => {
    const l = await computeGraphLayout(states, transitions);
    expect([...l.nodes.keys()].sort()).toEqual(["st_a", "st_b", "st_c", "st_d", "st_group"]);
    for (const t of transitions) {
      const e = l.edges.get(t.id);
      expect(e).toBeDefined();
      expect(e!.d.startsWith("M")).toBe(true);
    }
    expect(l.nodes.get("st_a")!.width).toBe(NODE_WIDTH);
    expect(l.nodes.get("st_a")!.height).toBe(NODE_HEIGHT);
  });

  test("draws a compound state as a box around its children", async () => {
    const l = await computeGraphLayout(states, transitions);
    const g = l.nodes.get("st_group")!;
    expect(g.isGroup).toBe(true);
    for (const id of ["st_b", "st_c"]) {
      const n = l.nodes.get(id)!;
      expect(n.depth).toBe(1);
      expect(n.x).toBeGreaterThanOrEqual(g.x);
      expect(n.y).toBeGreaterThanOrEqual(g.y);
      expect(n.x + n.width).toBeLessThanOrEqual(g.x + g.width);
      expect(n.y + n.height).toBeLessThanOrEqual(g.y + g.height);
    }
  });

  test("cards do not overlap", async () => {
    const l = await computeGraphLayout(states, transitions);
    const cards = [...l.nodes.values()].filter((n) => !n.isGroup);
    for (const a of cards)
      for (const b of cards) {
        if (a.id >= b.id) continue;
        const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
        expect(apart).toBe(true);
      }
  });

  test("the same input gives the same layout", async () => {
    const a = await computeGraphLayout(states, transitions);
    const b = await computeGraphLayout(states, transitions);
    expect([...a.nodes.values()]).toEqual([...b.nodes.values()]);
    expect([...a.edges.values()]).toEqual([...b.edges.values()]);
  });
});

describe("visualize a statechart", () => {
  test("renders compound states, ELK routes and chart steps, then exits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bantay-viz-chart-"));
    try {
      await cp(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes(".bantay") && !src.endsWith("visualizer.html") });
      const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "..", "src", "cli.ts"), "visualize"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), 60_000);
      const code = await proc.exited;
      clearTimeout(timer);
      expect(code).toBe(0);

      const html = await readFile(join(dir, "visualizer.html"), "utf-8");
      expect(html).toContain('class="graph-group" id="graph-node-st_agent"');
      expect(html).toContain('class="graph-group" id="graph-node-st_channel"');
      expect(html).toContain('class="graph-node" id="graph-node-st_needs_you"');

      const layouts = JSON.parse(html.match(/const elkLayouts = (.*);\n/)![1]!);
      expect(Object.keys(layouts.cuj).sort()).toEqual(["cuj_hold_back", "cuj_send"]);
      expect(layouts.cuj.cuj_send.edges.tr_approve.d).toMatch(/^M\d+,\d+/);

      const cujs = JSON.parse(html.match(/const cujs = (.*);\n/)![1]!);
      const approved = cujs.cuj_send.scenarios.find((s: { id: string }) => s.id === "sc_send_approved");
      expect(approved.path).toBe("tr_type,tr_submit,tr_draft_ready,tr_approve,tr_delivered");
      expect(approved.steps.map((s: { to: string }) => s.to)).toEqual([
        "st_drafting",
        "st_working",
        "st_needs_you",
        "st_sending",
        "st_sent",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
