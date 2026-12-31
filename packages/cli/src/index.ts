#!/usr/bin/env node
/**
 * tpb: report test results to TestersPlaybook and gate on approved behaviours.
 *
 *   tpb report <file...> [--run <id>] [--name <run name>] [--complete]
 *   tpb check [--run <id>] [--comment] [--json]
 *   tpb init [--force]
 *   tpb connect [--client claude-code|cursor|other] [--project <id>]
 *
 * Reads TPB_URL and TPB_TOKEN (a CI token) from the environment; connect
 * needs no token, it makes an agent token you approve in the browser. Sends
 * nothing anywhere else: no telemetry.
 */
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { COMMENT_MARKER, confirmCode, cursorConfig, detectFormat, detectFramework, isForkPullRequest, renderComment, runRefFrom, splitPayload, tooLarge, upsertSection, workflowFor, type Verdict } from "./core.js";

// The apex, not www: fetch drops Authorization when www redirects to it.
const DEFAULT_URL = "https://testersplaybook.com";

// Never process.exit() after a fetch: on Windows (seen on Node 24) it aborts in
// libuv with exit code 127. fail() throws; the entry point prints it and sets
// the exit code, and the process ends on its own.
function fail(message: string): never {
    throw new Error(message);
}

function config() {
    const url = (process.env.TPB_URL || DEFAULT_URL).replace(/\/+$/, "");
    const token = process.env.TPB_TOKEN;
    if (!token) fail("Set TPB_TOKEN to a CI token (Integrations → Automation → Access tokens)");
    return { url, token };
}

async function api(path: string, init: RequestInit = {}) {
    const { url, token } = config();
    const res = await fetch(`${url}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) fail(`${init.method ?? "GET"} ${path} answered ${res.status}: ${(body.error as string) ?? "no details"}`);
    return body;
}

/** True, with a warning, when there's no token because this is a pull request from a fork. */
async function skippedOnFork() {
    const path = process.env.GITHUB_EVENT_PATH;
    if (process.env.TPB_TOKEN || !path) return false;
    const event = await readFile(path, "utf8").then(JSON.parse).catch(() => null);
    if (!isForkPullRequest(event)) return false;
    console.log("::warning title=TestersPlaybook::Skipped: GitHub doesn't share secrets with pull requests from forks, so there is no TPB_TOKEN. Nothing was reported or checked.");
    return true;
}

async function report(files: string[], opts: { run?: string; name?: string; complete?: boolean }) {
    if (!files.length) fail("Usage: tpb report <results file...> [--run <id>] [--name <name>] [--complete]");
    const run = runRefFrom(process.env, opts.run);

    // Every file is read and checked before anything is sent, so a bad one can't leave half a run behind.
    const requests: { path: string; type: string; body: string }[] = [];
    const formats = new Set<string>();
    for (const [i, file] of files.entries()) {
        const content = await readFile(file, "utf8").catch(() => fail(`Can't read ${file}`));
        const format = detectFormat(content);
        formats.add(format);
        // Closing the run refuses anything sent after it, so only the last file does.
        const complete = !!opts.complete && i === files.length - 1;
        if (format === "tpb") {
            const { complete: own, ...payload } = JSON.parse(content);
            const whole = { ...payload, projectExternalRunId: run, ...(opts.name ? { runName: opts.name } : {}) };
            const closes = complete || (own === true && i === files.length - 1);
            for (const part of splitPayload(whole, closes)) {
                requests.push({ path: "/api/v1/results", type: "application/json", body: JSON.stringify(part) });
            }
            continue;
        }
        const problem = tooLarge(file, Buffer.byteLength(content));
        if (problem) fail(problem);
        const query = new URLSearchParams({ run, ...(opts.name ? { name: opts.name } : {}), ...(complete ? { complete: "true" } : {}) });
        requests.push({ path: `/api/v1/results?${query}`, type: format === "junit" ? "application/xml" : "application/json", body: content });
    }

    const total = { received: 0, linked: 0, unlinked: 0 };
    let closed = false;
    for (const { path, type, body } of requests) {
        const r = await api(path, { method: "POST", headers: { "Content-Type": type }, body });
        for (const key of ["received", "linked", "unlinked"] as const) total[key] += Number(r[key]) || 0;
        closed = !!r.completed;
    }
    console.log(`tpb: sent ${total.received} results (${[...formats].join(", ")}) to run ${run}: ${total.linked} linked to cases, ${total.unlinked} not linked${closed ? ", run closed" : ""}.`);
}

async function check(opts: { run?: string; comment?: boolean; json?: boolean }) {
    const run = runRefFrom(process.env, opts.run);
    const v = (await api(`/api/v1/runs/verdict?run=${encodeURIComponent(run)}`)) as unknown as Verdict;

    if (opts.json) console.log(JSON.stringify(v, null, 2));
    else {
        console.log(`tpb: ${v.verdict.toUpperCase()}: ${v.passed}/${v.protectedCount} protected tests passed (gate: ${v.gate.mode}).`);
        for (const [label, items] of [["failed", v.failed], ["missing or skipped", v.missing], ["changed since linked", v.stale], ["flaky", v.flaky]] as const) {
            for (const i of items) console.log(`  ${label}: ${i.title} (${i.filePath} › ${i.testName})`);
        }
        if (v.unlinked.count) console.log(`  ${v.unlinked.count} tests aren't linked to any case.`);
    }

    if (opts.comment) await postComment(renderComment(v, config().url));
    if (v.blocking) process.exitCode = 1;
}

/** Creates or updates our one comment on the pull request this workflow runs for. */
async function postComment(markdown: string) {
    const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_API_URL = "https://api.github.com" } = process.env;
    if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !GITHUB_EVENT_PATH) {
        console.log("tpb: --comment needs GITHUB_TOKEN in a GitHub Actions pull_request job; printing it instead.\n");
        console.log(markdown);
        return;
    }
    const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, "utf8")) as { pull_request?: { number: number } };
    const pr = event.pull_request?.number;
    if (!pr) return console.log("tpb: not a pull request event; no comment posted.");

    const gh = (path: string, init: RequestInit = {}) =>
        fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        });
    const comments = (await (await gh(`/issues/${pr}/comments?per_page=100`)).json()) as { id: number; body?: string }[];
    const mine = Array.isArray(comments) ? comments.find((c) => c.body?.includes(COMMENT_MARKER)) : undefined;
    const res = mine
        ? await gh(`/issues/comments/${mine.id}`, { method: "PATCH", body: JSON.stringify({ body: markdown }) })
        : await gh(`/issues/${pr}/comments`, { method: "POST", body: JSON.stringify({ body: markdown }) });
    if (!res.ok) console.warn(`tpb: couldn't post the comment (${res.status}); does the job have pull-requests: write?`);
}

/** The remote's default branch as this clone knows it; "main" when it doesn't. */
function defaultBranch() {
    const r = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf8" });
    return (r.status === 0 && r.stdout.trim().replace(/^origin\//, "")) || "main";
}

async function init(opts: { force?: boolean }) {
    const pkg = await readFile("package.json", "utf8").then(JSON.parse).catch(() => null);
    const framework = detectFramework(pkg);
    const path = ".github/workflows/testersplaybook.yml";
    if (!opts.force && (await access(path).then(() => true, () => false))) fail(`${path} exists; pass --force to overwrite`);
    await mkdir(".github/workflows", { recursive: true });
    const branch = defaultBranch();
    await writeFile(path, workflowFor(framework, (process.env.TPB_URL || DEFAULT_URL).replace(/\/+$/, ""), branch));
    console.log(`tpb: wrote ${path} for ${framework === "other" ? "your test runner (edit the test step)" : framework}. It runs on pull requests and on pushes to ${branch}.

Next:
  1. In TestersPlaybook: Integrations → Automation → Access tokens → create a CI token.
  2. In GitHub: Settings → Secrets and variables → Actions → add it as TPB_TOKEN.
  3. Name tests after their case: "TC-42: user can reset password", so results reach the case.
  4. Push a branch and open a pull request.
  5. To stop bad merges, set the gate to Block in TestersPlaybook, then in GitHub: Settings → Branches →
     add a rule for ${branch} that requires the "test" check. Without the rule, the check fails but the merge stays possible.`);
}

type ConnectInfo = { projectId: string; projectName: string; mcpUrl: string; skill: string; guide: string };
type ConnectClient = "claude-code" | "cursor" | "other";
const CLIENT_NAMES: Record<ConnectClient, string> = { "claude-code": "Claude Code", cursor: "Cursor", other: "MCP client" };

/** Opens the default browser without a shell, so the URL's `&` needs no escaping. */
function openBrowser(url: string) {
    const [cmd, args]: [string, string[]] =
        process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin" ? ["open", [url]]
        : ["xdg-open", [url]];
    try {
        spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    } catch {
        /* the URL is printed anyway */
    }
}

/** Runs the Claude Code CLI. `claude` is a .cmd shim on some Windows installs, which needs a shell. */
function claude(args: string[]) {
    const r =
        process.platform === "win32"
            ? spawnSync(["claude", ...args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a))].join(" "), { shell: true, stdio: "pipe", encoding: "utf8" })
            : spawnSync("claude", args, { stdio: "pipe", encoding: "utf8" });
    return { ok: r.status === 0, missing: !!r.error || r.status === 127 || r.status === 9009, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

async function writeFileIn(path: string, content: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    console.log(`  wrote ${path}`);
}

/**
 * `tpb connect`: approve in the browser, then the MCP server, its token and
 * the guide are set up in this repository. The token is made here and only
 * its hash goes to the browser, so it never sits in a URL, a clipboard or
 * shell history.
 */
async function connect(opts: { client?: string; project?: string }) {
    const client = (opts.client ?? "claude-code") as ConnectClient;
    if (!CLIENT_NAMES[client]) fail(`--client must be one of: ${Object.keys(CLIENT_NAMES).join(", ")}`);
    const url = (process.env.TPB_URL || DEFAULT_URL).replace(/\/+$/, "");

    const token = `tp_${randomBytes(24).toString("hex")}`;
    const hash = createHash("sha256").update(token).digest("hex");
    const label = `${CLIENT_NAMES[client]} · ${basename(process.cwd())}`.slice(0, 60);
    const approveUrl = `${url}/connect?${new URLSearchParams({ code: hash, name: label, ...(opts.project ? { project: opts.project } : {}) })}`;

    console.log(`tpb: approve this connection in your browser. Check it shows the code ${confirmCode(hash)}.\n\n  ${approveUrl}\n`);
    openBrowser(approveUrl);
    process.stdout.write("Waiting for approval");

    let info: ConnectInfo | undefined;
    for (const deadline = Date.now() + 10 * 60_000; Date.now() < deadline; ) {
        await new Promise((r) => setTimeout(r, 2_000));
        const res = await fetch(`${url}/api/v1/connect`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
        if (res?.ok) {
            info = (await res.json()) as ConnectInfo;
            break;
        }
        // 401 until approved; 429 and 5xx are passing trouble, so keep waiting.
        if (res && res.status !== 401 && res.status !== 429 && res.status < 500) fail(`\n${url}/api/v1/connect answered ${res.status}`);
        process.stdout.write(".");
    }
    if (!info) fail("\nNot approved within 10 minutes. Run tpb connect again.");
    console.log(` approved for "${info.projectName}".\n`);

    if (client === "claude-code") {
        claude(["mcp", "remove", "testersplaybook", "-s", "local"]);
        const add = ["mcp", "add", "--scope", "local", "--transport", "http", "testersplaybook", info.mcpUrl, "--header", `Authorization: Bearer ${token}`];
        const r = claude(add);
        if (r.ok) console.log("  added the testersplaybook MCP server to Claude Code (local scope: this folder, on this machine only)");
        else console.log(`  couldn't run claude (${r.missing ? "not found" : r.output}). Run this yourself:\n    claude ${add.slice(0, -1).join(" ")} "${add.at(-1)}"`);
        await writeFileIn(".claude/skills/testersplaybook/SKILL.md", info.skill);
    } else if (client === "cursor") {
        const path = ".cursor/mcp.json";
        await writeFileIn(path, cursorConfig(await readFile(path, "utf8").catch(() => null), info.mcpUrl, token));
        await writeFileIn(".cursor/rules/testersplaybook.mdc", `---\ndescription: TestersPlaybook test cases, automation and CI (tpb_ tools)\nalwaysApply: false\n---\n\n${info.guide}`);
        const ignore = await readFile(".gitignore", "utf8").catch(() => null);
        if (ignore === null) {
            await writeFile(".gitignore", `${path}\n`);
            console.log(`  created .gitignore with ${path}, since it holds the token`);
        } else if (!ignore.split(/\r?\n/).includes(path)) {
            await writeFile(".gitignore", ignore.replace(/\n*$/, "\n") + `${path}\n`);
            console.log(`  added ${path} to .gitignore, since it holds the token`);
        }
    } else {
        console.log(`  MCP endpoint: ${info.mcpUrl}\n  header:       Authorization: Bearer ${token}\n  Add both to your client's MCP config, and keep the token out of git.`);
    }
    if (client !== "claude-code") await writeFileIn("AGENTS.md", upsertSection(await readFile("AGENTS.md", "utf8").catch(() => null), info.guide));

    const restart = client === "claude-code" ? "Start a new Claude Code session in this folder" : client === "cursor" ? "Reload Cursor" : "Restart your client";
    console.log(`
Connected to "${info.projectName}". ${restart}: a session that is already running doesn't pick up new MCP servers. Then try:

  Analyze this codebase and propose a test structure in TestersPlaybook.

Revoke this agent any time in TestersPlaybook under Integrations → AI Agents ("${label}").`);
}

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        run: { type: "string" },
        name: { type: "string" },
        complete: { type: "boolean" },
        comment: { type: "boolean" },
        json: { type: "boolean" },
        force: { type: "boolean" },
        client: { type: "string" },
        project: { type: "string" },
        help: { type: "boolean", short: "h" },
    },
});

const [command, ...rest] = positionals;
const commands: Record<string, () => Promise<void>> = {
    report: async () => void ((await skippedOnFork()) || (await report(rest, values))),
    check: async () => void ((await skippedOnFork()) || (await check(values))),
    init: () => init(values),
    connect: () => connect(values),
};

if (!command || values.help || !commands[command]) {
    console.log(`Usage:
  tpb report <file...> [--run <id>] [--name <name>] [--complete]   send JUnit XML, CTRF or a TestersPlaybook payload
  tpb check [--run <id>] [--comment] [--json]                    the run's verdict; exits 1 when the gate blocks
  tpb init [--force]                                             write a GitHub Actions workflow
  tpb connect [--client claude-code|cursor|other] [--project <id>]   connect your AI agent (approve in the browser)

Environment: TPB_TOKEN (CI token, for report and check), TPB_URL (default ${DEFAULT_URL}), TPB_RUN_ID.`);
    process.exitCode = command && !values.help ? 2 : 0;
} else {
    commands[command]().catch((e: unknown) => {
        console.error(`tpb: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
    });
}
