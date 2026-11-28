/**
 * Runs the Lean tier: writes the Lake project to a cache directory that
 * Bantay owns (outside the project, see leanRoot) and runs `lake build`
 * there. Only Bantay's own generated files are built: anything else in
 * that directory, apart from Lake's .lake build cache, is removed first,
 * so no project code runs. lake is called from an installed toolchain,
 * never through elan's proxy, so nothing is downloaded.
 *
 * Files are rewritten only when their content changes, so Lake's own
 * build cache keeps repeat checks fast. Stale files are removed.
 */

import { lstat, mkdir, readFile, readdir, rm, writeFile } from "fs/promises";
import { existsSync, readdirSync, readFileSync, realpathSync } from "fs";
import { createHash } from "crypto";
import { basename, delimiter, dirname, join, relative, resolve } from "path";
import { homedir } from "os";
import type { Statechart } from "./model";
import { buildLeanProject, type LeanInvariant } from "./lean";

export interface LeanInvariantResult {
  ok: boolean;
  /** Module path inside the Lean project, when a theorem was written. */
  module?: string;
  message?: string;
}

export interface LeanRunResult {
  /** False when lake could not be found or the build could not start. */
  ran: boolean;
  ok: boolean;
  lake?: string;
  /** The Lake project directory, when it was written. */
  root?: string;
  output: string;
  results: Map<string, LeanInvariantResult>;
}

const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const FAILED_TARGETS = "Some required targets logged failures:";

/**
 * Where the Lake project for a project lives: $BANTAY_CACHE_DIR, else
 * $XDG_CACHE_HOME/bantay, else ~/.cache/bantay, then lean/<hash of the
 * project path>. Outside the project, so a repo cannot plant files in it
 * and bantay check writes nothing into the project.
 */
export function leanRoot(projectPath: string): string {
  const base =
    process.env.BANTAY_CACHE_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "bantay");
  let abs = resolve(projectPath);
  try {
    abs = realpathSync(abs);
  } catch {
    // keep the resolved path
  }
  const id = createHash("sha256").update(abs).digest("hex").slice(0, 16);
  return join(base, "lean", id);
}

function elanHome(): string {
  return process.env.ELAN_HOME || join(homedir(), ".elan");
}

/** elan names the directory for "leanprover/lean4:v4.9.0" "leanprover--lean4---v4.9.0". */
function toolchainDir(name: string): string {
  return name.replace(/\//g, "--").replace(/:/g, "---");
}

/** lake from an installed elan toolchain: the default one, else the last by name. */
function installedToolchainLake(home: string): string | null {
  const dir = join(home, "toolchains");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => existsSync(join(dir, n, "bin", "lake")));
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  try {
    const settings = readFileSync(join(home, "settings.toml"), "utf-8");
    const def = settings.match(/^\s*default_toolchain\s*=\s*"([^"]+)"/m)?.[1];
    if (def && names.includes(toolchainDir(def))) return join(dir, toolchainDir(def), "bin", "lake");
  } catch {
    // no settings: fall through
  }
  names.sort(compareToolchains);
  return join(dir, names[names.length - 1]!, "bin", "lake");
}

/** Order toolchain dirs by version number (v4.9.0 before v4.36.0); unversioned names first. */
function compareToolchains(a: string, b: string): number {
  const version = (n: string) => n.match(/v(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  const va = version(a);
  const vb = version(b);
  if (!va || !vb) return va ? 1 : vb ? -1 : a.localeCompare(b);
  for (let i = 0; i < 3; i++) if (va[i] !== vb[i]) return va[i]! - vb[i]!;
  return a.localeCompare(b);
}

/** elan's proxies read lean-toolchain files and download what they name. */
function isElanProxy(path: string, home: string): boolean {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // keep the path
  }
  return dirname(real) === join(home, "bin") || dirname(path) === join(home, "bin") || basename(real).startsWith("elan");
}

/**
 * Find lake: $BANTAY_LAKE, then an installed elan toolchain's own lake,
 * then a lake on PATH that is not elan's proxy.
 */
export function findLake(): string | null {
  const fromEnv = process.env.BANTAY_LAKE;
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const home = elanHome();
  const fromElan = installedToolchainLake(home);
  if (fromElan) return fromElan;
  const onPath = Bun.which("lake");
  if (onPath && !isElanProxy(onPath, home)) return onPath;
  return null;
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

/** Remove everything under dir that is not wanted, keeping Lake's .lake cache at the root. */
async function prune(dir: string, root: string, wanted: Set<string>): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (dir === root && e.name === ".lake" && e.isDirectory()) continue;
    if (e.isDirectory()) {
      await prune(p, root, wanted);
      if ((await readdir(p)).length === 0) await rm(p, { recursive: true, force: true });
    } else if (!(e.isFile() && wanted.has(p))) {
      await rm(p, { force: true });
    }
  }
}

/** Write the Lake project. Returns the invariant → module map. */
export async function writeLeanProject(
  projectPath: string,
  charts: Statechart[],
  invariants: LeanInvariant[]
): Promise<{ root: string; modules: Map<string, string> }> {
  const root = leanRoot(projectPath);
  try {
    if ((await lstat(root)).isSymbolicLink()) throw new Error(`${root} is a symlink; refusing to build there`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const project = await buildLeanProject(charts, invariants);
  const wanted = new Set(project.files.map((f) => join(root, f.path)));
  await prune(root, root, wanted);
  for (const f of project.files) await writeIfChanged(join(root, f.path), f.content);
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
  // Only errors: warning: and info: lines (in either format) are not failures.
  const formats = [
    /^error: (\S+?\.lean):(\d+):(\d+):\s*(.*)$/gm,
    /^(\S+?\.lean):(\d+):(\d+):\s*error:\s*(.*)$/gm,
  ];
  for (const re of formats) {
    for (const m of output.matchAll(re)) {
      let p = m[1]!;
      if (p.startsWith(root)) p = relative(root, p);
      p = p.replace(/^(\.\/)+/, "");
      add(p, `line ${m[2]}: ${m[4]}`);
    }
  }
  // Targets Lake lists as failed: "- BantayCharts.chart.inv"
  const failed = output.split(FAILED_TARGETS)[1] || "";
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

  let root: string;
  let modules: Map<string, string>;
  try {
    ({ root, modules } = await writeLeanProject(projectPath, charts, invariants));
  } catch (e) {
    const msg = `could not write the Lean project: ${e instanceof Error ? e.message : e}`;
    for (const inv of invariants) results.set(inv.invId, { ok: false, message: msg });
    return { ran: false, ok: false, lake, output: msg, results };
  }

  let output = "";
  let exitCode = 1;
  let timedOut = false;
  try {
    const proc = Bun.spawn({
      cmd: [lake, "build"],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: buildEnv(lake),
    });
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, BUILD_TIMEOUT_MS);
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
    return { ran: false, ok: false, lake, root, output: msg, results };
  }

  resultsFromBuild(invariants, modules, root, { output, exitCode, timedOut }, results);
  return { ran: true, ok: exitCode === 0, lake, root, output, results };
}

/**
 * Turn a finished lake build into one result per invariant. Exported so
 * tests can feed it real Lake output.
 */
export function resultsFromBuild(
  invariants: LeanInvariant[],
  modules: Map<string, string>,
  root: string,
  build: { output: string; exitCode: number; timedOut?: boolean },
  results: Map<string, LeanInvariantResult> = new Map()
): Map<string, LeanInvariantResult> {
  const { output, exitCode, timedOut = false } = build;
  const errors = errorsByModule(output, root);
  const invModules = new Set(modules.values());
  // Errors outside any invariant's module (the chart or the library) fail every invariant.
  const chartErrors = [...errors.entries()].filter(([p]) => !invModules.has(p));
  // When Lake names the failed targets and none is a chart or the library,
  // an invariant whose module is not among them was built: only its
  // siblings failed. Otherwise (timeout, unparsed output) every one fails.
  const onlySiblingsFailed =
    !timedOut && chartErrors.length === 0 && errors.size > 0 && output.includes(FAILED_TARGETS);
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
    } else if (exitCode !== 0 && !onlySiblingsFailed) {
      const other = chartErrors.map(([p, l]) => `${p}: ${l.join("; ")}`).join(" | ");
      results.set(inv.invId, {
        ok: false,
        module: mod,
        message: timedOut
          ? `lake build timed out after ${BUILD_TIMEOUT_MS / 60000} minutes`
          : `lake build failed${other ? `: ${other}` : `: ${lastLines(output)}`}`,
      });
    } else {
      results.set(inv.invId, { ok: true, module: mod });
    }
  }
  return results;
}

/**
 * Run lake with its own toolchain first on PATH, so the lean it calls is
 * the one installed next to it rather than elan's proxy.
 */
function buildEnv(lake: string): Record<string, string | undefined> {
  const bin = dirname(lake);
  const env: Record<string, string | undefined> = { ...process.env, PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter) };
  if (existsSync(join(bin, "lean"))) env.LEAN_SYSROOT = dirname(bin);
  return env;
}

function lastLines(text: string, n = 5): string {
  return text.trim().split("\n").slice(-n).join(" ").slice(0, 600);
}
