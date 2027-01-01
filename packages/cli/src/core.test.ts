import { describe, it, expect } from "vitest";
import { COMMENT_MARKER, confirmCode, cursorConfig, detectFormat, detectFramework, isForkPullRequest, renderComment, runRefFrom, splitPayload, tooLarge, upsertSection, workflowFor, type Verdict } from "./core";

describe("detectFormat", () => {
    it("tells JUnit, CTRF and our payload apart by content", () => {
        expect(detectFormat('  <?xml version="1.0"?><testsuites/>')).toBe("junit");
        expect(detectFormat(JSON.stringify({ results: { tool: { name: "x" }, tests: [] } }))).toBe("ctrf");
        expect(detectFormat(JSON.stringify({ results: [{ externalId: "a", status: "passed" }] }))).toBe("tpb");
        expect(() => detectFormat("{}")).toThrow(/no results/);
        expect(() => detectFormat("not a report")).toThrow(/neither XML/);
    });
});

describe("tooLarge", () => {
    it("allows a report up to the server's limit, and says what to do past it", () => {
        const MB = 1024 * 1024;
        expect(tooLarge("results.xml", 5 * MB)).toBeNull();
        expect(tooLarge("results.xml", 11.7 * MB)).toMatch(/^results\.xml is 11\.7 MB; the limit is 5 MB per file.*results\/\*\.xml --complete$/);
    });
});

describe("splitPayload", () => {
    const results = (count: number, error = "") => Array.from({ length: count }, (_, i) => ({ externalId: `t${i}`, status: "failed", error }));

    it("sends a small payload whole", () => {
        expect(splitPayload({ results: results(2) }, true)).toEqual([{ results: results(2), complete: true }]);
        expect(splitPayload({ results: results(2) }, false)).toEqual([{ results: results(2) }]);
    });

    it("splits by count, keeps the run fields and closes the run only on the last part", () => {
        const parts = splitPayload({ projectExternalRunId: "r", results: results(2001) } as { results: unknown[] }, true);
        expect(parts.map((p) => (p.results as unknown[]).length)).toEqual([1000, 1000, 1]);
        expect(parts.map((p) => p.complete)).toEqual([undefined, undefined, true]);
        expect(parts.every((p) => p.projectExternalRunId === "r")).toBe(true);
    });

    it("keeps every part under the server's 1 MB limit, losing nothing", () => {
        const parts = splitPayload({ results: results(700, "é".repeat(2000)) }, true);
        expect(parts.length).toBeGreaterThan(1);
        for (const p of parts) expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(1024 * 1024);
        expect(parts.flatMap((p) => p.results as unknown[])).toHaveLength(700);
    });
});

describe("isForkPullRequest", () => {
    const pr = (head: unknown) => ({ pull_request: { head: { repo: head }, base: { repo: { full_name: "acme/shop" } } } });

    it("is true only for a pull request whose branch lives in another repository", () => {
        expect(isForkPullRequest(pr({ full_name: "someone/shop" }))).toBe(true);
        expect(isForkPullRequest(pr(null))).toBe(true);
        expect(isForkPullRequest(pr({ full_name: "acme/shop" }))).toBe(false);
        expect(isForkPullRequest({ ref: "refs/heads/main" })).toBe(false);
        expect(isForkPullRequest(null)).toBe(false);
    });
});

describe("runRefFrom", () => {
    it("matches the Playwright reporter's run id so both land in one run", () => {
        expect(runRefFrom({ GITHUB_RUN_ID: "9", GITHUB_RUN_ATTEMPT: "2" })).toBe("gh-9-2");
        expect(runRefFrom({ TPB_RUN_ID: "mine", GITHUB_RUN_ID: "9" })).toBe("mine");
        expect(runRefFrom({}, "explicit")).toBe("explicit");
        expect(() => runRefFrom({})).toThrow(/No run id/);
    });
});

const verdict = (overrides: Partial<Verdict> = {}): Verdict => ({
    projectId: "p1",
    testRunId: "r1",
    build: "gh-9-1",
    completed: true,
    verdict: "fail",
    blocking: true,
    gate: { mode: "block", protected: "all" },
    protectedCount: 3,
    passed: 1,
    failed: [{ testCaseId: "c1", title: "Expired card | refused", filePath: "e2e/pay.spec.ts", testName: "TC-1: refuses", reason: "Failed." }],
    missing: [{ testCaseId: "c2", title: "Refund", filePath: "e2e/refund.spec.ts", testName: "TC-2: refunds", reason: "" }],
    stale: [],
    flaky: [],
    unlinked: { count: 7, sample: ["a", "b", "c", "d", "e", "f"] },
    ...overrides,
});

describe("renderComment", () => {
    it("lists what happened to each approved behaviour, then the unlinked tests", () => {
        const md = renderComment(verdict(), "https://app.example/");
        expect(md.startsWith(COMMENT_MARKER)).toBe(true);
        expect(md).toContain("**1/3** protected tests passed · gate: **block** · **this fails the check**");
        expect(md).toContain("| Failed | Expired card \\| refused | `e2e/pay.spec.ts` › TC-1: refuses |");
        expect(md).toContain("| Missing or skipped | Refund |");
        expect(md).toContain("**7 tests not linked to any case**: `a`, `b`, `c`, `d`, `e`, …");
        expect(md).toContain("(https://app.example/projects/p1/test-runs/r1)");
    });

    it("stays short for a clean run", () => {
        const md = renderComment(verdict({ verdict: "pass", blocking: false, passed: 3, failed: [], missing: [], unlinked: { count: 0, sample: [] } }));
        expect(md).not.toContain("| Behaviour |");
        expect(md).toContain("all protected tests passed");
    });
});

describe("init", () => {
    it("detects the framework and writes a workflow that reports and checks", () => {
        expect(detectFramework({ devDependencies: { "@playwright/test": "1" , vitest: "1" } })).toBe("playwright");
        expect(detectFramework({ devDependencies: { jest: "29" } })).toBe("jest");
        expect(detectFramework(null)).toBe("other");
        const yml = workflowFor("vitest", "https://app.example");
        expect(yml).toContain("--outputFile.junit=results.xml");
        expect(yml).toContain("npx -y @testersplaybook/cli report results.xml --complete");
        expect(yml).toContain("npx -y @testersplaybook/cli check --comment");
        expect(yml).toContain("pull-requests: write");
        expect(yml).toContain("TPB_URL: https://app.example");
        expect(yml).toContain('branches: ["main"]');
        expect(workflowFor("vitest", "https://app.example", "master")).toContain('branches: ["master"]');
    });

    it("has Cypress write one file per spec, named by the test's own title, and sends them all", () => {
        const yml = workflowFor("cypress", "https://app.example");
        expect(yml).toContain("mochaFile=results/[hash].xml,testCaseSwitchClassnameAndName=true");
        expect(yml).toContain("npx -y @testersplaybook/cli report results/*.xml --complete");
    });
});

describe("connect helpers", () => {
    it("shows the first 8 hex digits as the confirm code", () => {
        expect(confirmCode("ab12cd34ef")).toBe("AB12-CD34");
    });

    it("adds our server to Cursor's config and keeps the others", () => {
        const out = JSON.parse(cursorConfig(JSON.stringify({ mcpServers: { other: { url: "x" } } }), "https://t/api/mcp/mcp", "tp_1"));
        expect(out.mcpServers.other).toEqual({ url: "x" });
        expect(out.mcpServers.testersplaybook).toEqual({ url: "https://t/api/mcp/mcp", headers: { Authorization: "Bearer tp_1" } });
        expect(JSON.parse(cursorConfig(null, "u", "t")).mcpServers.testersplaybook.url).toBe("u");
    });

    it("replaces our section on a re-run and leaves the rest of the file alone", () => {
        const first = upsertSection("# My rules\n", "guide v1");
        expect(first).toContain("# My rules\n\n<!-- testersplaybook:start -->\nguide v1\n");
        const second = upsertSection(first + "more\n", "guide v2");
        expect(second).not.toContain("guide v1");
        expect(second).toContain("guide v2");
        expect(second.startsWith("# My rules")).toBe(true);
        expect(second.endsWith("more\n")).toBe(true);
    });
});
