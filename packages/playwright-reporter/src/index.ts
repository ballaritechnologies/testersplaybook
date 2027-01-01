import type { FullConfig, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import http from "node:http";
import https from "node:https";
import { cleanError, externalIdFor, isFatalIngestStatus, runRefFrom, shouldComplete, statusFor, toPayloads, type TpbResult } from "./core.js";

// The apex, not www: www redirects, and a redirect would drop the token.
const DEFAULT_URL = "https://testersplaybook.com";

export type TestersPlaybookReporterOptions = {
    /** Your TestersPlaybook URL, e.g. https://testersplaybook.com (not www: a redirect would drop the token). Defaults to TPB_URL, then https://testersplaybook.com. */
    url?: string;
    /** A CI token (Integrations → Automation → Access tokens). Defaults to TPB_TOKEN. Keep it in a CI secret. */
    token?: string;
    /** Groups all shards/batches into one run. Defaults to TPB_RUN_ID, then the CI build id. */
    runId?: string;
    /** Display name for the run. */
    runName?: string;
    /**
     * Close the run when this process finishes. Defaults to true, except in a
     * sharded run (--shard), where the run is left open so later shards can
     * still report; it closes after 24h idle, or a final step can send
     * `complete: true`.
     */
    complete?: boolean;
    /** Environment label stored on each result, e.g. "staging". */
    environment?: string;
};

/**
 * Playwright reporter for TestersPlaybook.
 *
 *   // playwright.config.ts
 *   reporter: [["list"], ["@testersplaybook/playwright-reporter"]]
 *
 * Each test reports under its externalId (see externalIdFor). Only the final
 * attempt of a retried test is sent. A reporting failure never fails the
 * test run; it is logged and the suite result stands.
 */
export default class TestersPlaybookReporter implements Reporter {
    private readonly options: TestersPlaybookReporterOptions;
    private readonly results = new Map<string, TpbResult>();
    private runRef = "";
    private complete = true;

    constructor(options: TestersPlaybookReporterOptions = {}) {
        this.options = options;
    }

    onBegin(config: FullConfig, _suite: Suite) {
        this.runRef = runRefFrom(process.env, this.options.runId);
        this.complete = shouldComplete(this.options.complete, config.shard?.total);
    }

    onTestEnd(test: TestCase, result: TestResult) {
        const externalId = externalIdFor(test.title, test.annotations);
        const status = statusFor(result.status, result.retry);
        // Later attempts overwrite earlier ones: what counts is how the test ended.
        this.results.set(test.id, {
            externalId,
            displayName: test.titlePath().slice(1).filter(Boolean).join(" › "),
            status,
            duration: Math.round(result.duration),
            error: status === "failed" ? cleanError(result.error?.message) : undefined,
            attempt: result.retry,
            idempotencyKey: `${this.runRef}|${test.id}|${result.retry}|${status}`,
            commitSha: process.env.GITHUB_SHA ?? process.env.CI_COMMIT_SHA,
            branch: process.env.GITHUB_REF_NAME ?? process.env.CI_COMMIT_REF_NAME,
            environment: this.options.environment ?? process.env.TPB_ENVIRONMENT,
        });
    }

    async onEnd() {
        const url = (this.options.url || process.env.TPB_URL || DEFAULT_URL).replace(/\/+$/, "");
        const token = this.options.token ?? process.env.TPB_TOKEN;
        if (!token) {
            console.warn("[testersplaybook] TPB_TOKEN not set — results not reported.");
            return;
        }
        // The token rides in a header. Never send it over a plain connection
        // except to a local dev server.
        if (!isSafeUrl(url)) {
            console.warn(`[testersplaybook] TPB_URL must be an https:// address (got ${url}) — results not reported.`);
            return;
        }

        const payloads = toPayloads(
            [...this.results.values()],
            {
                projectExternalRunId: this.runRef,
                runName: this.options.runName ?? process.env.TPB_RUN_NAME ?? `Playwright ${this.runRef}`,
                framework: "playwright",
            },
            { complete: this.complete }
        );

        let linked = 0;
        let unlinked = 0;
        let failedBatches = 0;
        for (const payload of payloads) {
            try {
                const res = await postJSON(`${url}/api/v1/results`, token, payload);
                const body = res.body as { linked?: number; unlinked?: number; error?: string };
                if (res.status >= 300 && res.status < 400) {
                    // Following it would drop the token, so ask for the final address instead.
                    console.warn(`[testersplaybook] ${url} redirects to ${res.location ? new URL(res.location, url).origin : "another address"}; set TPB_URL to that address — results not reported.`);
                    return;
                }
                if (res.status < 200 || res.status >= 300) {
                    console.warn(`[testersplaybook] Reporting failed (${res.status}): ${body.error ?? "no response body"}`);
                    if (isFatalIngestStatus(res.status)) return;
                    failedBatches += 1;
                    continue;
                }
                linked += body.linked ?? 0;
                unlinked += body.unlinked ?? 0;
            } catch (error) {
                console.warn(`[testersplaybook] Could not reach ${url}: ${(error as Error).message}`);
                failedBatches += 1;
            }
        }
        if (failedBatches > 0) {
            console.warn(`[testersplaybook] ${failedBatches} of ${payloads.length} batches were not reported.`);
            if (failedBatches === payloads.length) return;
        }

        console.log(
            `[testersplaybook] Reported ${linked + unlinked} results to run ${this.runRef}: ${linked} matched a test case, ${unlinked} did not.` +
                (unlinked ? " Unmatched tests need an externalId that matches a linked case." : "")
        );
    }

    printsToStdio() {
        return false;
    }
}

export { externalIdFor, statusFor, runRefFrom } from "./core.js";

function isSafeUrl(url: string): boolean {
    try {
        const { protocol, hostname } = new URL(url);
        return protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname));
    } catch {
        return false;
    }
}

// node:http rather than fetch: on Windows (seen on Node 24) a process.exit() after
// fetch aborts in libuv with exit code 127, which failed green test runs.
function postJSON(url: string, token: string, payload: unknown): Promise<{ status: number; body: unknown; location?: string }> {
    const data = JSON.stringify(payload);
    const client = url.startsWith("https:") ? https : http;
    const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), Authorization: `Bearer ${token}` };
    return new Promise((resolve, reject) => {
        const req = client.request(url, { method: "POST", headers }, (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => (text += chunk));
            res.on("end", () => {
                let body: unknown = {};
                try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
                resolve({ status: res.statusCode ?? 0, body, location: res.headers.location });
            });
        });
        req.setTimeout(10_000, () => req.destroy(new Error("request timed out")));
        req.on("error", reject);
        req.end(data);
    });
}
