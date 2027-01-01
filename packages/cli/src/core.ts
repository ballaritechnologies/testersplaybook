/**
 * The CLI's pure parts: how a results file is recognised, which run it goes
 * to, how a verdict reads as a pull request comment, and what `tpb init`
 * writes. No I/O here, so all of it is unit-tested directly.
 */

export type Format = "junit" | "ctrf" | "tpb";

/** Recognises a results file by its content, not its name. */
export function detectFormat(content: string): Format {
    const head = content.trimStart();
    if (head.startsWith("<")) return "junit";
    let body: unknown;
    try {
        body = JSON.parse(content);
    } catch {
        throw new Error("The file is neither XML (JUnit) nor JSON (CTRF or a TestersPlaybook payload)");
    }
    const results = (body as { results?: unknown })?.results;
    if (results && typeof results === "object" && !Array.isArray(results) && Array.isArray((results as { tests?: unknown }).tests)) return "ctrf";
    if (Array.isArray(results)) return "tpb";
    throw new Error("JSON file has no results: expected a CTRF report (results.tests) or a TestersPlaybook payload (results[])");
}

const MB = 1024 * 1024;
/** What the server accepts for one JUnit or CTRF file. */
const MAX_REPORT_BYTES = 5 * MB;

/** Why this JUnit or CTRF file is too big to send, or null when it fits. */
export function tooLarge(file: string, bytes: number): string | null {
    if (bytes <= MAX_REPORT_BYTES) return null;
    return `${file} is ${(bytes / MB).toFixed(1)} MB; the limit is ${MAX_REPORT_BYTES / MB} MB per file. Have your test runner write several files and pass them all: tpb report results/*.xml --complete`;
}

/** The server takes 1000 results and 1 MB per payload; the size leaves headroom for the fields around the results. */
const MAX_BATCH = 1000;
const MAX_BATCH_BYTES = 900_000;

/** Splits a TestersPlaybook payload into requests the server accepts. Only the last one closes the run. */
export function splitPayload(payload: { results: unknown[] }, complete: boolean): Record<string, unknown>[] {
    const { results, ...base } = payload;
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const batches: unknown[][] = [[]];
    let bytes = size(base);
    for (const result of results) {
        const batch = batches[batches.length - 1];
        const next = size(result) + 1;
        if (batch.length && (batch.length === MAX_BATCH || bytes + next > MAX_BATCH_BYTES)) {
            batches.push([result]);
            bytes = size(base) + next;
        } else {
            batch.push(result);
            bytes += next;
        }
    }
    return batches.map((batch, i) => ({ ...base, results: batch, ...(complete && i === batches.length - 1 ? { complete: true } : {}) }));
}

/**
 * Whether a GitHub event is a pull request from another repository. GitHub
 * gives those runs no secrets, so a missing token there is not a setup mistake.
 */
export function isForkPullRequest(event: unknown): boolean {
    type Side = { repo?: { full_name?: string } | null };
    const pr = (event as { pull_request?: { head?: Side; base?: Side } } | null)?.pull_request;
    // head.repo is null once the fork has been deleted.
    return !!pr?.base?.repo?.full_name && pr.head?.repo?.full_name !== pr.base.repo.full_name;
}

/**
 * The CI build the results belong to. Same rule as the Playwright reporter,
 * so a reporter and a later `tpb check` in the same job agree on the run.
 */
export function runRefFrom(env: Record<string, string | undefined>, explicit?: string): string {
    if (explicit) return explicit;
    if (env.TPB_RUN_ID) return env.TPB_RUN_ID;
    if (env.GITHUB_RUN_ID) return `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
    if (env.CI_PIPELINE_ID) return `gl-${env.CI_PIPELINE_ID}`;
    if (env.BUILD_NUMBER) return `build-${env.BUILD_NUMBER}`;
    throw new Error("No run id: pass --run <id>, or set TPB_RUN_ID (CI builds set one automatically)");
}

export type GuardItem = { testCaseId: string; title: string; filePath: string; testName: string; reason: string };
export type Verdict = {
    projectId?: string;
    testRunId: string;
    build: string | null;
    completed: boolean;
    verdict: "pass" | "warn" | "fail" | "pending";
    blocking: boolean;
    gate: { mode: "warn" | "block"; protected: "all" | "tagged" };
    protectedCount: number;
    passed: number;
    failed: GuardItem[];
    missing: GuardItem[];
    stale: GuardItem[];
    flaky: GuardItem[];
    unlinked: { count: number; sample: string[] };
};

/** Marks our comment so a re-run edits it instead of adding another. */
export const COMMENT_MARKER = "<!-- testersplaybook-verdict -->";

const HEADLINE: Record<Verdict["verdict"], string> = {
    pass: "Approved behaviours: all protected tests passed",
    warn: "Approved behaviours: passed, with warnings",
    fail: "Approved behaviours: protected tests failed or went missing",
    pending: "Approved behaviours: run still reporting",
};

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** The one pull request comment: what happened to the approved behaviours, then what's new. */
export function renderComment(v: Verdict, appUrl?: string): string {
    const rows: string[] = [];
    const add = (label: string, items: GuardItem[]) => {
        for (const i of items) rows.push(`| ${label} | ${cell(i.title)} | \`${cell(i.filePath)}\` › ${cell(i.testName)} |`);
    };
    add("Failed", v.failed);
    add("Missing or skipped", v.missing);
    add("Case changed since linked", v.stale);
    add("Flaky (passed on retry)", v.flaky);

    const lines = [
        COMMENT_MARKER,
        `### ${HEADLINE[v.verdict]}`,
        "",
        `**${v.passed}/${v.protectedCount}** protected tests passed · gate: **${v.gate.mode}**${v.blocking ? " · **this fails the check**" : ""}`,
    ];
    if (rows.length) lines.push("", "| | Behaviour | Test |", "|---|---|---|", ...rows);
    if (v.unlinked.count) {
        const sample = v.unlinked.sample.slice(0, 5).map((s) => `\`${cell(s)}\``).join(", ");
        lines.push(
            "",
            `**${v.unlinked.count} test${v.unlinked.count === 1 ? "" : "s"} not linked to any case**: ${sample}${v.unlinked.count > 5 ? ", …" : ""}. Link them, or ask your agent to propose cases for them.`
        );
    }
    if (appUrl && v.projectId) lines.push("", `[Open the run in TestersPlaybook](${appUrl.replace(/\/+$/, "")}/projects/${v.projectId}/test-runs/${v.testRunId})`);
    return lines.join("\n");
}

export type Framework = "playwright" | "vitest" | "jest" | "cypress" | "other";

/** Reads the test framework off package.json dependencies, first match wins. */
export function detectFramework(pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null): Framework {
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    if (deps["@playwright/test"]) return "playwright";
    if (deps.vitest) return "vitest";
    if (deps.cypress) return "cypress";
    if (deps.jest) return "jest";
    return "other";
}

const TEST_STEP: Record<Framework, string> = {
    playwright: `      - run: npx playwright install --with-deps
      - name: Run tests
        run: npx playwright test --reporter=line,junit
        env:
          PLAYWRIGHT_JUNIT_OUTPUT_NAME: results.xml`,
    vitest: `      - name: Run tests
        run: npx vitest run --reporter=default --reporter=junit --outputFile.junit=results.xml`,
    jest: `      - run: npm i --no-save jest-junit
      - name: Run tests
        run: npx jest --reporters=default --reporters=jest-junit
        env:
          JEST_JUNIT_OUTPUT_NAME: results.xml
          JEST_JUNIT_TITLE: "{title}"`,
    cypress: `      - name: Run tests
        # One file per spec ([hash]), and the test's own title as its name, so a "TC-42:" prefix is found.
        run: npx cypress run --reporter junit --reporter-options "mochaFile=results/[hash].xml,testCaseSwitchClassnameAndName=true"`,
    other: `      - name: Run tests
        # Write JUnit XML to results.xml, or a CTRF report and point 'tpb report' at it.
        run: npm test`,
};

/** The GitHub Actions workflow `tpb init` writes. */
export function workflowFor(framework: Framework, appUrl: string, defaultBranch = "main"): string {
    return `# Written by 'tpb init'. Reports test results to TestersPlaybook and comments
# on the pull request with what happened to the approved behaviours.
name: TestersPlaybook

on:
  pull_request:
  push:
    branches: [${JSON.stringify(defaultBranch)}]

permissions:
  contents: read
  pull-requests: write

jobs:
  test:
    runs-on: ubuntu-latest
    env:
      TPB_URL: ${appUrl}
      TPB_TOKEN: \${{ secrets.TPB_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
${TEST_STEP[framework]}
      - name: Report results
        if: always()
        run: npx -y @testersplaybook/cli report ${framework === "cypress" ? "results/*.xml" : "results.xml"} --complete
      - name: Check approved behaviours
        if: always()
        run: npx -y @testersplaybook/cli check --comment
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
}

/** The code shown in both the terminal and the browser, so the user can tell the request is theirs. */
export function confirmCode(hashHex: string): string {
    return `${hashHex.slice(0, 4)}-${hashHex.slice(4, 8)}`.toUpperCase();
}

/** Adds or replaces our server in a Cursor mcp.json, keeping the user's other servers. */
export function cursorConfig(existing: string | null, mcpUrl: string, token: string): string {
    const config = existing ? (JSON.parse(existing) as { mcpServers?: Record<string, unknown> }) : {};
    config.mcpServers = { ...config.mcpServers, testersplaybook: { url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } };
    return JSON.stringify(config, null, 2) + "\n";
}

const START = "<!-- testersplaybook:start -->";
const END = "<!-- testersplaybook:end -->";

/** Puts the guide between our markers in a shared file such as AGENTS.md: replaced on a re-run, the rest left alone. */
export function upsertSection(existing: string | null, guide: string): string {
    const block = `${START}\n${guide.trim()}\n${END}\n`;
    if (!existing) return block;
    const from = existing.indexOf(START);
    const to = existing.indexOf(END);
    if (from !== -1 && to > from) return existing.slice(0, from) + block + existing.slice(to + END.length).replace(/^\n/, "");
    return existing.replace(/\n*$/, "\n\n") + block;
}
