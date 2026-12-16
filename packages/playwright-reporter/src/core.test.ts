import { describe, it, expect } from "vitest";
import { externalIdFor, statusFor, runRefFrom, toPayloads, cleanError, shouldComplete, isFatalIngestStatus, type TpbResult } from "./core";

describe("externalIdFor", () => {
    it("prefers a tpb annotation", () => {
        expect(externalIdFor("TC-1: pays", [{ type: "tpb", description: "checkout-expired-card" }])).toBe("checkout-expired-card");
    });
    it("reads the 'id: title' prefix that drafted scripts use", () => {
        expect(externalIdFor("TC-42: rejects an expired card")).toBe("TC-42");
        expect(externalIdFor("clx9abc12: rejects an expired card")).toBe("clx9abc12");
    });
    it("falls back to the title", () => {
        expect(externalIdFor("rejects an expired card")).toBe("rejects an expired card");
        expect(externalIdFor("Login: shows an error")).toBe("Login: shows an error");
    });
});

describe("statusFor", () => {
    it("folds timeouts and interruptions into failed", () => {
        expect(statusFor("passed")).toBe("passed");
        expect(statusFor("passed", 1)).toBe("flaky");
        expect(statusFor("skipped")).toBe("skipped");
        expect(statusFor("timedOut")).toBe("failed");
        expect(statusFor("interrupted")).toBe("failed");
    });
});

describe("runRefFrom", () => {
    it("groups a GitHub Actions run, including re-run attempts", () => {
        expect(runRefFrom({ GITHUB_RUN_ID: "991", GITHUB_RUN_ATTEMPT: "2" })).toBe("gh-991-2");
    });
    it("lets an explicit id win", () => {
        expect(runRefFrom({ GITHUB_RUN_ID: "991", TPB_RUN_ID: "nightly-7" })).toBe("nightly-7");
        expect(runRefFrom({ TPB_RUN_ID: "x" }, "explicit")).toBe("explicit");
    });
});

describe("toPayloads", () => {
    const result = (i: number): TpbResult => ({
        externalId: `t${i}`, displayName: `t${i}`, status: "passed", duration: 1, attempt: 0, idempotencyKey: `k${i}`,
    });
    const base = { projectExternalRunId: "r", runName: "r", framework: "playwright" as const };

    it("marks only the last batch complete", () => {
        const payloads = toPayloads(Array.from({ length: 5 }, (_, i) => result(i)), base, { complete: true, batchSize: 2 });
        expect(payloads.map((p) => p.results.length)).toEqual([2, 2, 1]);
        expect(payloads.map((p) => p.complete ?? false)).toEqual([false, false, true]);
    });
    it("never exceeds the ingest limit", () => {
        const payloads = toPayloads(Array.from({ length: 1500 }, (_, i) => result(i)), base, { complete: false, batchSize: 5000 });
        expect(payloads.map((p) => p.results.length)).toEqual([1000, 500]);
    });
    it("sends nothing for an empty run", () => {
        expect(toPayloads([], base, { complete: true })).toEqual([]);
    });
    it("splits by size so a batch of long failures stays under the body cap", () => {
        const big = (i: number): TpbResult => ({ ...result(i), status: "failed", error: "x".repeat(4000) });
        const payloads = toPayloads(Array.from({ length: 300 }, (_, i) => big(i)), base, { complete: true });
        expect(payloads.length).toBeGreaterThan(1);
        for (const p of payloads) expect(new TextEncoder().encode(JSON.stringify(p)).length).toBeLessThan(1_000_000);
        expect(payloads.flatMap((p) => p.results)).toHaveLength(300);
        expect(payloads.map((p) => p.complete ?? false).filter(Boolean)).toHaveLength(1);
    });
});

describe("shouldComplete", () => {
    it("closes the run by default", () => {
        expect(shouldComplete(undefined, undefined)).toBe(true);
        expect(shouldComplete(undefined, 1)).toBe(true);
    });
    it("leaves a sharded run open so later shards can still report", () => {
        expect(shouldComplete(undefined, 4)).toBe(false);
    });
    it("respects an explicit choice", () => {
        expect(shouldComplete(true, 4)).toBe(true);
        expect(shouldComplete(false, undefined)).toBe(false);
    });
});

describe("isFatalIngestStatus", () => {
    it("stops on errors every batch would hit, keeps going on the rest", () => {
        expect(isFatalIngestStatus(403)).toBe(true);
        expect(isFatalIngestStatus(409)).toBe(true);
        expect(isFatalIngestStatus(500)).toBe(false);
        expect(isFatalIngestStatus(413)).toBe(false);
    });
});

describe("cleanError", () => {
    it("strips terminal colours", () => {
        expect(cleanError("\u001b[31mExpected\u001b[39m 1")).toBe("Expected 1");
    });
});
