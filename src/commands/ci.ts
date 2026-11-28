/**
 * CI workflow generator
 *
 * Generates CI configuration for GitHub Actions, GitLab CI, or generic shell commands.
 */

import { readFile, writeFile, access, mkdir } from "fs/promises";
import { join } from "path";
import * as yaml from "js-yaml";
import { resolveAidePath } from "@bantay/aide/node";

export interface CiOptions {
  provider: "github-actions" | "gitlab" | "generic";
  force?: boolean;
}

export interface CiResult {
  provider: string;
  outputPath?: string;
  content: string;
  alreadyExists?: boolean;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The Lean toolchain CI installs for prover: lean invariants. Pinned so a
 * new Lean release cannot change a check's result.
 */
export const LEAN_TOOLCHAIN = "leanprover/lean4:v4.36.0";
const LEAN_TOOLCHAIN_DIR = LEAN_TOOLCHAIN.replace(/\//g, "--").replace(/:/g, "---");
const ELAN_INIT = "https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh";

/** True when any inv_ in the project's aide asks for a Lean proof. */
export async function usesLeanProver(projectPath: string): Promise<boolean> {
  try {
    const resolved = await resolveAidePath(projectPath);
    const tree = yaml.load(await readFile(resolved.path, "utf-8")) as {
      entities?: Record<string, { props?: Record<string, unknown> }>;
    };
    return Object.entries(tree?.entities || {}).some(
      ([id, e]) => id.startsWith("inv_") && e?.props?.prover === "lean"
    );
  } catch {
    return false;
  }
}

/**
 * Shell that installs the pinned toolchain into the given elan home unless
 * it is already there. elan-init only records the default toolchain and
 * leaves the download to first use through its proxy, which Bantay never
 * calls, so the toolchain is installed explicitly.
 */
function leanInstallScript(home: string): string {
  return `if [ ! -x "${home}/toolchains/${LEAN_TOOLCHAIN_DIR}/bin/lake" ]; then
  curl -sSfL ${ELAN_INIT} | sh -s -- -y --no-modify-path --default-toolchain ${LEAN_TOOLCHAIN}
  "${home}/bin/elan" toolchain install ${LEAN_TOOLCHAIN}
fi`;
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}

/**
 * Generate GitHub Actions workflow YAML
 */
function generateGitHubWorkflow(lean: boolean): string {
  const leanSteps = lean
    ? `
      # prover: lean invariants need Lean 4. The toolchain is cached.
      - name: Cache Lean toolchain
        uses: actions/cache@v4
        with:
          path: ~/.elan
          key: lean-\${{ runner.os }}-${LEAN_TOOLCHAIN_DIR}

      - name: Install Lean
        run: |
${indent(leanInstallScript("$HOME/.elan"), 10)}
`
    : "";
  return `name: Bantay Invariant Check

on:
  pull_request:
    branches: [main, master]
  push:
    branches: [main, master]

jobs:
  bantay-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Setup Bun
        uses: oven-sh/setup-bun@v1
        with:
          bun-version: latest

      - name: Install dependencies
        run: bun install
${leanSteps}
      - name: Run Bantay check
        run: bunx @bantay/cli check --json > bantay-results.json 2>&1 || true

      - name: Upload results
        uses: actions/upload-artifact@v4
        with:
          name: bantay-results
          path: bantay-results.json

      - name: Check for failures
        run: |
          if grep -q '"status":"fail"' bantay-results.json; then
            echo "Invariant violations found!"
            cat bantay-results.json
            exit 1
          fi
          echo "All invariants pass!"
`;
}

/**
 * Generate GitLab CI configuration
 */
function generateGitLabConfig(lean: boolean): string {
  // GitLab caches only paths inside the project. The toolchain is moved
  // out to ~/.elan for the check, so bantay never sees it as project files,
  // and back afterwards for the cache.
  const leanSetup = lean
    ? `  # prover: lean invariants need Lean 4. The toolchain is cached.
  cache:
    key: lean-${LEAN_TOOLCHAIN_DIR}
    paths:
      - .elan-cache/
  before_script:
    - if [ -d .elan-cache ]; then mv .elan-cache "$HOME/.elan"; fi
    - apt-get update -qq && apt-get install -y -qq curl ca-certificates > /dev/null
    - |
${indent(leanInstallScript("$HOME/.elan"), 6)}
  after_script:
    - if [ -d "$HOME/.elan" ]; then mv "$HOME/.elan" .elan-cache; fi
`
    : "";
  return `# Bantay invariant check stage
# Add this to your .gitlab-ci.yml

bantay:
  stage: test
  image: oven/bun:latest
${leanSetup}  script:
    - bun install
    - bunx @bantay/cli check --json > bantay-results.json
  artifacts:
    paths:
      - bantay-results.json
    reports:
      dotenv: bantay-results.json
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_COMMIT_BRANCH == "main"'
    - if: '$CI_COMMIT_BRANCH == "master"'
`;
}

/**
 * Generate generic CI instructions
 */
function generateGenericInstructions(lean: boolean): string {
  const leanSection = lean
    ? `
## Install Lean 4 (this project has prover: lean invariants)
# Cache ~/.elan between runs to skip the ~600 MB download.
${leanInstallScript("$HOME/.elan")}
`
    : "";
  return `# Bantay CI Integration

Run these commands in your CI pipeline:

## Install Bun (if not available)
curl -fsSL https://bun.sh/install | bash
${leanSection}
## Install dependencies
bun install

## Run invariant check
bunx @bantay/cli check

## For JSON output (recommended for CI parsing)
bunx @bantay/cli check --json > bantay-results.json

## Exit code
# - 0: All invariants pass
# - 1: One or more invariants failed
# - 2: Configuration error

## Example for common CI systems:

### CircleCI
# jobs:
#   bantay:
#     docker:
#       - image: oven/bun:latest
#     steps:
#       - checkout
#       - run: bun install
#       - run: bunx @bantay/cli check

### Jenkins (Jenkinsfile)
# stage('Bantay Check') {
#   steps {
#     sh 'curl -fsSL https://bun.sh/install | bash'
#     sh 'bun install'
#     sh 'bunx @bantay/cli check'
#   }
# }

### Azure Pipelines
# - script: |
#     curl -fsSL https://bun.sh/install | bash
#     export PATH="$HOME/.bun/bin:$PATH"
#     bun install
#     bunx @bantay/cli check
#   displayName: 'Run Bantay check'
`;
}

/**
 * Run CI generator
 */
export async function runCi(
  projectPath: string,
  options: CiOptions
): Promise<CiResult> {
  const { provider, force } = options;
  const lean = await usesLeanProver(projectPath);

  if (provider === "github-actions") {
    const workflowDir = join(projectPath, ".github", "workflows");
    const outputPath = join(workflowDir, "bantay.yml");

    // Check if file already exists
    if (await fileExists(outputPath)) {
      if (!force) {
        return {
          provider: "github-actions",
          outputPath,
          content: "",
          alreadyExists: true,
        };
      }
    }

    // Create directory if needed
    await mkdir(workflowDir, { recursive: true });

    // Generate and write workflow
    const content = generateGitHubWorkflow(lean);
    await writeFile(outputPath, content, "utf-8");

    return {
      provider: "github-actions",
      outputPath,
      content,
    };
  }

  if (provider === "gitlab") {
    const outputPath = join(projectPath, ".gitlab-ci.bantay.yml");

    // Check if file already exists
    if (await fileExists(outputPath)) {
      if (!force) {
        return {
          provider: "gitlab",
          outputPath,
          content: "",
          alreadyExists: true,
        };
      }
    }

    // Generate and write config
    const content = generateGitLabConfig(lean);
    await writeFile(outputPath, content, "utf-8");

    return {
      provider: "gitlab",
      outputPath,
      content,
    };
  }

  // Generic - just return instructions, don't write file
  return {
    provider: "generic",
    content: generateGenericInstructions(lean),
  };
}
