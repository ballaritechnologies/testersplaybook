/**
 * Framework-independent pieces of the reporter: how a test is identified,
 * how outcomes map to TestersPlaybook statuses, and how results are batched.
 * Kept free of Playwright types so they can be unit-tested directly.
 */

export type TpbStatus = "passed" | "failed" | "skipped" | "flaky";

export type TpbResult = {
    externalId: string;
    displayName: string;
    status: TpbStatus;
    duration: number;
    error?: string;
    attempt: number;
    idempotencyKey: string;
    commitSha?: string;
    branch?: string;
    environment?: string;
};

export type TpbPayload = {
    projectExternalRunId: string;
    runName: string;
    framework: "playwright";
    complete?: boolean;
    results: TpbResult[];
};

/** The ingest endpoint accepts at most this many results per request. */
export const MAX_BATCH = 1000;

/**
 * The ingest endpoint refuses bodies over 1 MB. A full batch of failures with
 * long error text can pass that, so batches are also capped by size, with
 * headroom for the run fields around the results.
 */
export const MAX_PAYLOAD_BYTES = 900_000;

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * The id a test reports under, in priority order:
 * 1. a `tpb` annotation: test('...', { annotation: { type: 'tpb', description: 'TC-42' } }, ...)
 * 2. a title prefix "TC-42: rejects an expired card" — the format TestersPlaybook's
 *    script drafts and tpb_propose_automation_link use
 * 3. the test title itself
 */
export function externalIdFor(title: string, annotations: { type: string; description?: string }[] = []): string {
    const annotated = annotations.find((a) => a.type === "tpb" && a.description?.trim());
    if (annotated) return annotated.description!.trim();

    // Only an id-looking prefix counts ("TC-42", "clx9abc12", "auth.otp_expired"),
    // so a plain title such as "Login: shows an error" is not cut to "Login".
    const prefixed = title.match(/^\s*([A-Za-z0-9][\w.-]*)\s*:\s+\S/);
    if (prefixed && /[\d._-]/.test(prefixed[1])) return prefixed[1];

    return title.trim();
}

/** Playwright's outcomes folded into TestersPlaybook's; a pass on a retry is flaky. */
export function statusFor(playwrightStatus: string, retry = 0): TpbStatus {
    if (playwrightStatus === "passed") return retry > 0 ? "flaky" : "passed";
    if (playwrightStatus === "skipped") return "skipped";
    // failed, timedOut, interrupted
    return "failed";
}

/**
 * A stable run reference so every batch (and every shard of a sharded CI
 * job) lands in the same TestersPlaybook run.
 */
export function runRefFrom(env: Record<string, string | undefined>, explicit?: string): string {
    if (explicit) return explicit;
    if (env.TPB_RUN_ID) return env.TPB_RUN_ID;
    if (env.GITHUB_RUN_ID) return `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
    if (env.CI_PIPELINE_ID) return `gl-${env.CI_PIPELINE_ID}`;
    if (env.BUILD_NUMBER) return `build-${env.BUILD_NUMBER}`;
    return `local-${new Date().toISOString().replace(/[:.]/g, "-")}`;
}

/**
 * Splits results into ingest-sized payloads: at most MAX_BATCH results and
 * MAX_PAYLOAD_BYTES per request. Only the last one is marked complete, so the
 * run closes once everything has arrived.
 */
export function toPayloads(
    results: TpbResult[],
    base: Omit<TpbPayload, "results" | "complete">,
    options: { complete: boolean; batchSize?: number; maxBytes?: number }
): TpbPayload[] {
    const size = Math.min(options.batchSize ?? MAX_BATCH, MAX_BATCH);
    const maxBytes = options.maxBytes ?? MAX_PAYLOAD_BYTES;
    if (results.length === 0) return [];

    const batches: TpbResult[][] = [];
    let current: TpbResult[] = [];
    let currentBytes = byteLength(base);
    for (const result of results) {
        const bytes = byteLength(result) + 1;
        if (current.length > 0 && (current.length >= size || currentBytes + bytes > maxBytes)) {
            batches.push(current);
            current = [];
            currentBytes = byteLength(base);
        }
        current.push(result);
        currentBytes += bytes;
    }
    batches.push(current);

    return batches.map((batch, i) => ({
        ...base,
        results: batch,
        ...(i === batches.length - 1 && options.complete ? { complete: true } : {}),
    }));
}

/**
 * Whether this process should close the run. An explicit option wins.
 * Otherwise a sharded run (shard.total > 1) leaves it open: every shard shares
 * the CI build id, so the first shard to finish would close the run and the
 * others would be refused with a 409. The run closes itself after 24h idle, or
 * a final CI step can send `complete: true`.
 */
export function shouldComplete(explicit: boolean | undefined, shardTotal?: number | null): boolean {
    if (explicit !== undefined) return explicit;
    return !(shardTotal && shardTotal > 1);
}

/**
 * After a failed request, whether the remaining batches are worth sending.
 * A bad token, a closed run or a missing project fails every batch the same
 * way; anything else (a timeout, a 5xx) may only affect this one.
 */
export function isFatalIngestStatus(status: number): boolean {
    return status === 401 || status === 403 || status === 404 || status === 409;
}

/** Trims Playwright's ANSI-coloured error text to something readable in a result note. */
export function cleanError(message: string | undefined): string | undefined {
    if (!message) return undefined;
    return message.replace(/\u001b\[[0-9;]*m/g, "").slice(0, 4000);
}
