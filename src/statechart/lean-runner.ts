/**
 * Runs the Lean tier: writes the Lake project to .bantay/lean/ and runs
 * `lake build` there. Only Bantay's own generated files are built; no
 * project code runs and nothing is downloaded.
 *
 * Files are rewritten only when their content changes, so Lake's own
 * build cache keeps repeat checks fast. Stale invariant modules are removed.
 */

import { mkdir, readFile, readdir, rm, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { dirname, join, relative } from "path";
import { homedir } from "os";
import type { Statechart } from "./model";
import { buildLeanProject, type LeanInvariant } from "./lean";

export interface LeanInvariantResult {
  ok: boolean;
  /** Module path inside .bantay/lean, when a theorem was written. */
  module?: string;
  message?: string;
}

export interface LeanRunResult {
  /** False when lake could not be found or the build could not start. */
  ran: boolean;
  ok: boolean;
  lake?: string;
  output: string;
  results: Map<string, LeanInvariantResult>;
}

export const LEAN_DIR = join(".bantay", "lean");
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Find lake: $BANTAY_LAKE, then PATH, then elan's default install.
 */
export function findLake(): string | null {
  const fromEnv = process.env.BANTAY_LAKE;
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const onPath = Bun.which("lake");
  if (onPath) return onPath;
  const elan = join(homedir(), ".elan", "bin", "lake");
  return existsSync(elan) ? elan : null;
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  try {
    if ((await readFile(path, "utf-8")) === content) return;
  } catch {
    // missing: write it
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function listLeanFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listLeanFiles(p)));
    else if (e.name.endsWith(".lean")) out.push(p);
  }
  return out;
}

/** Write the Lake project. Returns the invariant → module map. */
export async function writeLeanProject(
  projectPath: string,
  charts: Statechart[],
  invariants: LeanInvariant[]
): Promise<{ root: string; modules: Map<string, string> }> {
  const root = join(projectPath, LEAN_DIR);
  const project = await buildLeanProject(charts, invariants);
  const wanted = new Set<string>();
  for (const f of project.files) {
    const full = join(root, f.path);
    wanted.add(full);
    await writeIfChanged(full, f.content);
  }
  for (const dir of ["BantayCharts", "Bantay"]) {
    for (const f of await listLeanFiles(join(root, dir))) {
      if (!wanted.has(f)) await rm(f, { force: true });
    }
  }
  await writeIfChanged(join(root, ".gitignore"), ".lake/\n");
  return { root, modules: project.modules };
}

/**
 * Map Lean's error lines ("<path>:<line>:<col>: error: ...") to modules.
 */
export function errorsByModule(output: string, root: string): Map<string, string[]> {
  const byModule = new Map<string, string[]>();
  const add = (path: string, msg: string) => {
    const list = byModule.get(path) || [];
    list.push(msg);
    byModule.set(path, list);
  };
  // "error: <file>.lean:<line>:<col>: <message>" (and the older "<file>:l:c: error: <message>")
  const re = /^(?:error: )?(\S+?\.lean):(\d+):(\d+):\s*(?:error:\s*)?(.*)$/gm;
  for (const m of output.matchAll(re)) {
    let p = m[1]!.replace(/^\.\//, "");
    if (p.startsWith(root)) p = relative(root, p);
    add(p, `line ${m[2]}: ${m[4]}`);
  }
  // Targets Lake lists as failed: "- BantayCharts.chart.inv"
  const failed = output.split("Some required targets logged failures:")[1] || "";
  for (const m of failed.matchAll(/^- ([A-Za-z0-9_.«»]+)\s*$/gm)) {
    const p = m[1]!.replace(/[«»]/g, "").split(".").join("/") + ".lean";
    if (!byModule.has(p)) add(p, "failed to build");
  }
  return byModule;
}

/**
 * Generate and build the Lean project for the given invariants.
 */
export async function runLean(
  projectPath: string,
  charts: Statechart[],
  invariants: LeanInvariant[]
): Promise<LeanRunResult> {
  const results = new Map<string, LeanInvariantResult>();
  const lake = findLake();
  if (!lake) {
    const msg =
      "Lean proof requested (prover: lean) but lake was not found. Install Lean 4 with elan, or set BANTAY_LAKE.";
    for (const inv of invariants) results.set(inv.invId, { ok: false, message: msg });
    return { ran: false, ok: false, output: msg, results };
  }

  const { root, modules } = await writeLeanProject(projectPath, charts, invariants);

  let output = "";
  let exitCode = 1;
  try {
    const proc = Bun.spawn({
      cmd: [lake, "build"],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const timer = setTimeout(() => proc.kill(), BUILD_TIMEOUT_MS);
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    clearTimeout(timer);
    exitCode = code;
    output = out + err;
  } catch (e) {
    const msg = `lake build could not start: ${e instanceof Error ? e.message : e}`;
    for (const inv of invariants) results.set(inv.invId, { ok: false, message: msg });
    return { ran: false, ok: false, lake, output: msg, results };
  }

  const errors = errorsByModule(output, root);
  const invModules = new Set(modules.values());
  // Errors outside any invariant's module (the chart or the library) fail every invariant.
  const chartErrors = [...errors.entries()].filter(([p]) => !invModules.has(p));
  for (const inv of invariants) {
    const mod = modules.get(inv.invId);
    if (!mod) {
      // The rule does not hold, so there is no theorem to prove. The
      // TypeScript check reports the counterexample.
      results.set(inv.invId, { ok: false, message: "no proof: the rule does not hold" });
      continue;
    }
    const own = errors.get(mod);
    if (own && own.length) {
      results.set(inv.invId, { ok: false, module: mod, message: `Lean rejected ${mod}: ${own.join("; ")}` });
    } else if (exitCode !== 0) {
      const other = chartErrors.map(([p, l]) => `${p}: ${l.join("; ")}`).join(" | ");
      results.set(inv.invId, {
        ok: false,
        module: mod,
        message: `lake build failed${other ? `: ${other}` : `: ${lastLines(output)}`}`,
      });
    } else {
      results.set(inv.invId, { ok: true, module: mod });
    }
  }
  return { ran: true, ok: exitCode === 0, lake, output, results };
}

function lastLines(text: string, n = 5): string {
  return text.trim().split("\n").slice(-n).join(" ").slice(0, 600);
}
