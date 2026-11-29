/**
 * Tests for bantay ci command
 *
 * @scenario sc_ci_github
 * @scenario sc_ci_generic
 * @scenario sc_ci_existing_workflow
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, readFile, access } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import * as yaml from "js-yaml";
import { runCi, LEAN_TOOLCHAIN } from "../src/commands/ci";

const BUN_PATH = process.execPath;
const PROJECT_ROOT = join(import.meta.dir, "..");
const TEST_DIR = "/tmp/bantay-ci-test";

async function runBantay(args: string[], cwd: string = TEST_DIR): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  const proc = Bun.spawn([BUN_PATH, "run", join(PROJECT_ROOT, "src/cli.ts"), ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// sc_ci_github: Generate GitHub Actions workflow
describe("GitHub Actions Workflow Generation", () => {
  beforeEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    await mkdir(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  test("creates .github/workflows/bantay.yml", async () => {
    const { exitCode } = await runBantay(["ci", "--github-actions"]);

    expect(exitCode).toBe(0);

    const workflowPath = join(TEST_DIR, ".github/workflows/bantay.yml");
    expect(await fileExists(workflowPath)).toBe(true);
  });

  test("workflow runs bantay check on PR", async () => {
    await runBantay(["ci", "--github-actions"]);

    const workflowPath = join(TEST_DIR, ".github/workflows/bantay.yml");
    const content = await readFile(workflowPath, "utf-8");

    expect(content).toContain("pull_request");
    expect(content).toContain("bantay");
    expect(content).toContain("check");
  });

  test("workflow installs via bunx", async () => {
    await runBantay(["ci", "--github-actions"]);

    const workflowPath = join(TEST_DIR, ".github/workflows/bantay.yml");
    const content = await readFile(workflowPath, "utf-8");

    expect(content).toContain("bunx @bantay/cli");
  });

  test("workflow is valid YAML", async () => {
    await runBantay(["ci", "--github-actions"]);

    const workflowPath = join(TEST_DIR, ".github/workflows/bantay.yml");
    const content = await readFile(workflowPath, "utf-8");

    // Should have proper YAML structure
    expect(content).toContain("name:");
    expect(content).toContain("on:");
    expect(content).toContain("jobs:");
    expect(content).toContain("steps:");
  });
});

// sc_ci_generic: Generic CI instructions
describe("Generic CI Instructions", () => {
  beforeEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    await mkdir(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  test("--gitlab is not supported: prints generic instructions, writes nothing", async () => {
    const { stdout, stderr, exitCode } = await runBantay(["ci", "--gitlab"]);

    expect(exitCode).toBe(0);
    expect(stderr).toContain("GitLab CI is not supported");
    expect(stdout).toContain("bunx @bantay/cli check");
    expect(await fileExists(join(TEST_DIR, ".gitlab-ci.bantay.yml"))).toBe(false);
  });

  test("prints shell commands when no provider specified", async () => {
    const { stdout, exitCode } = await runBantay(["ci"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("bunx @bantay/cli check");
  });

  test("includes Bun installation instructions", async () => {
    const { stdout } = await runBantay(["ci"]);

    expect(stdout).toContain("bun.sh/install");
  });

  test("shows exit code documentation", async () => {
    const { stdout } = await runBantay(["ci"]);

    expect(stdout).toContain("Exit code");
    expect(stdout).toMatch(/0.*pass/i);
  });
});

// sc_ci_existing_workflow: CI generation when workflow already exists
describe("Existing Workflow Handling", () => {
  beforeEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    await mkdir(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  test("does NOT overwrite existing workflow by default", async () => {
    // Create existing workflow
    await mkdir(join(TEST_DIR, ".github/workflows"), { recursive: true });
    const existingContent = "name: My Existing Workflow\n";
    await writeFile(
      join(TEST_DIR, ".github/workflows/bantay.yml"),
      existingContent
    );

    const { exitCode, stderr } = await runBantay(["ci", "--github-actions"]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("already exists");

    // Verify content unchanged
    const content = await readFile(
      join(TEST_DIR, ".github/workflows/bantay.yml"),
      "utf-8"
    );
    expect(content).toBe(existingContent);
  });

  test("warns and suggests --force", async () => {
    await mkdir(join(TEST_DIR, ".github/workflows"), { recursive: true });
    await writeFile(
      join(TEST_DIR, ".github/workflows/bantay.yml"),
      "existing content"
    );

    const { stderr } = await runBantay(["ci", "--github-actions"]);

    expect(stderr).toContain("--force");
  });

  test("overwrites with --force flag", async () => {
    await mkdir(join(TEST_DIR, ".github/workflows"), { recursive: true });
    await writeFile(
      join(TEST_DIR, ".github/workflows/bantay.yml"),
      "old content"
    );

    const { exitCode } = await runBantay(["ci", "--github-actions", "--force"]);

    expect(exitCode).toBe(0);

    const content = await readFile(
      join(TEST_DIR, ".github/workflows/bantay.yml"),
      "utf-8"
    );
    expect(content).toContain("Bantay Invariant Check");
    expect(content).not.toContain("old content");
  });
});

describe("Lean setup for prover: lean invariants", () => {
  const LEAN_AIDE = `entities:
  chart_c:
    props: { initial: st_a }
  st_a:
    parent: chart_c
    props: { final: true }
  inv_reach:
    props: { statement: reach, chart: chart_c, rule: all_reachable, prover: lean }
`;
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bantay-ci-lean-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("no Lean steps without a prover: lean invariant", async () => {
    await writeFile(join(dir, "bantay.aide"), LEAN_AIDE.replace(", prover: lean", ""));
    for (const provider of ["github-actions", "generic"] as const) {
      const r = await runCi(dir, { provider, force: true });
      expect(r.content).not.toContain("elan");
    }
  });

  test("GitHub and generic install the pinned toolchain", async () => {
    await writeFile(join(dir, "bantay.aide"), LEAN_AIDE);
    const gh = await runCi(dir, { provider: "github-actions", force: true });
    expect(gh.content).toContain(`--default-toolchain ${LEAN_TOOLCHAIN}`);
    expect(gh.content).toContain(`"$HOME/.elan/bin/elan" toolchain install ${LEAN_TOOLCHAIN}`);
    expect(gh.content).toContain("actions/cache@v4");
    expect(gh.content).toContain("leanprover/elan/v");
    expect(gh.content).not.toContain("elan/master");
    expect(gh.content).toContain("key: lean-${{ runner.os }}-");
    expect(gh.content.indexOf("Install Lean")).toBeLessThan(gh.content.indexOf("Run Bantay check"));
    const parsed = yaml.load(gh.content) as { jobs: { "bantay-check": { steps: Array<{ name?: string }> } } };
    expect(parsed.jobs["bantay-check"].steps.some((s) => s.name === "Install Lean")).toBe(true);

    const generic = await runCi(dir, { provider: "generic" });
    expect(generic.content).toContain(`--default-toolchain ${LEAN_TOOLCHAIN}`);
  });
});
