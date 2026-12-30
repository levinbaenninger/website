import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  artifact,
  cache,
  defineWorkflow,
  manual,
  pullRequest,
  push,
  setup,
} from "@tanstack-source/ci";

// pnpm installs the pinned Node (`devEngines.runtime`) and vp from the lockfile.
const install = [
  setup.pnpm(),
  { name: "Install dependencies", run: "pnpm install --frozen-lockfile" },
];
const installHosts = ["registry.npmjs.org", "nodejs.org"];

// `next build` downloads Google Fonts and the GitHub contributions.
const buildHosts = [
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "github-contributions-api.jogruber.de",
];

// Only small jobs are free CI for a public repository. A pull request run
// takes `egress` from main, so a host added here works only after the merge.
export default defineWorkflow("ci", {
  on: [
    pullRequest({ branches: ["main"] }),
    push({ branches: ["main"] }),
    manual(),
  ],
  env: { NEXT_TELEMETRY_DISABLED: "1" },
})
  .job("quality", {
    size: "small",
    timeoutMinutes: 10,
    egress: installHosts,
    steps: [
      ...install,
      {
        name: "Check formatting, lint, and types",
        run: "pnpm exec vp check",
      },
    ],
  })
  .job("architecture", {
    size: "small",
    timeoutMinutes: 10,
    checkout: { depth: 0 },
    egress: installHosts,
    steps: [
      ...install,
      {
        name: "Enforce architecture boundaries",
        run: "pnpm exec vp run architecture",
      },
      {
        name: "Enforce zero dead code",
        run: "pnpm exec fallow dead-code --format compact --fail-on-issues",
      },
      {
        name: "Report the audit of changed code",
        if: (ctx) => ctx.event === "pull_request",
        continueOnError: true,
        do: async (ctx) => {
          const { stdout } = await ctx.sh
            .nothrow`pnpm exec fallow audit --base ${ctx.base} --gate new-only --format markdown`;
          await ctx.surface.set("fallow", {
            title: "Changed code",
            markdown: stdout,
          });
        },
      },
    ],
  })
  .job("tests", {
    size: "small",
    timeoutMinutes: 15,
    egress: installHosts,
    steps: [
      ...install,
      {
        name: "Run tests with coverage",
        do: async (ctx) => {
          ctx.afterJob(
            (after) =>
              artifact({
                name: "coverage-html",
                paths: ["coverage/"],
                retentionDays: 7,
              }).do(after),
            { always: true }
          );
          await ctx.sh`pnpm exec vp test --coverage`;
        },
      },
      {
        name: "Report coverage",
        if: (ctx) => ctx.event === "pull_request",
        continueOnError: true,
        do: async (ctx) => {
          const summary = JSON.parse(
            await readFile(
              join(ctx.workspace, "coverage/coverage-summary.json"),
              "utf-8"
            )
          );
          const rows = ["lines", "statements", "functions", "branches"].map(
            (metric) => {
              const { covered, pct, total } = summary.total[metric];
              return `| ${metric} | ${pct}% | ${covered} / ${total} |`;
            }
          );
          await ctx.surface.set("coverage", {
            title: "Coverage",
            markdown: ["| | % | Covered |", "|---|---|---|", ...rows].join(
              "\n"
            ),
          });
        },
      },
    ],
  })
  .job("build", {
    size: "small",
    timeoutMinutes: 15,
    egress: [...installHosts, ...buildHosts],
    steps: [
      ...install,
      { name: "Build production site", run: "pnpm exec vp run build" },
    ],
  })
  .job("e2e", {
    // The image has the system libraries, but the browsers of another Playwright.
    image: "browser",
    size: "small",
    timeoutMinutes: 30,
    env: { PLAYWRIGHT_BROWSERS_PATH: "node_modules/.cache/ms-playwright" },
    egress: [
      ...installHosts,
      ...buildHosts,
      "cdn.playwright.dev",
      "playwright.download.prss.microsoft.com",
      "storage.googleapis.com",
    ],
    steps: [
      ...install,
      {
        name: "Restore Playwright browsers",
        do: async (ctx) => {
          const { stdout } = await ctx.sh`pnpm exec playwright --version`;
          await cache({
            key: `playwright-${stdout.trim().replace("Version ", "")}`,
            paths: ["node_modules/.cache/ms-playwright"],
          }).do(ctx);
        },
      },
      {
        name: "Install Playwright browsers",
        run: "pnpm exec playwright install chromium firefox webkit",
      },
      {
        name: "Run visitor journeys",
        do: async (ctx) => {
          const { code } = await ctx.sh.nothrow`pnpm exec vp run e2e`;
          if (code !== 0) {
            await artifact({
              name: "playwright-report",
              paths: ["playwright-report/"],
              retentionDays: 7,
            }).do(ctx);
            throw new Error(`Playwright exited with code ${code}`);
          }
        },
      },
    ],
  })
  .requireAll("checks", {
    needs: ["quality", "architecture", "tests", "build", "e2e"],
  });
