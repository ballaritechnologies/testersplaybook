# @testersplaybook/cli

Agents write the code. Tests you approved decide if it ships.

`tpb` sends your test results to [TestersPlaybook](https://testersplaybook.com) and fails the build when an **approved behaviour** breaks: a test linked to an approved case fails, is skipped, or quietly disappears from the run.

```bash
npx -y @testersplaybook/cli connect   # connects your AI agent to a project
npx -y @testersplaybook/cli init      # writes .github/workflows/testersplaybook.yml
```

## Commands

| Command | What it does |
|---|---|
| `tpb report <file...> [--run <id>] [--name <name>] [--complete]` | Sends JUnit XML, [CTRF](https://ctrf.io) reports, or a TestersPlaybook JSON payload. The format is read from each file's content. Pass several files to send them to one run: `tpb report results/*.xml --complete`. Each JUnit or CTRF file can be up to 5 MB; a TestersPlaybook payload can be any size, and is sent in parts. |
| `tpb check [--run <id>] [--comment] [--json]` | Prints the run's verdict. Exits `1` when the project's gate is set to **block** and the verdict is fail. `--comment` posts (or updates) one comment on the pull request. |
| `tpb init [--force]` | Detects Playwright, Vitest, Jest or Cypress from `package.json` and writes a GitHub Actions workflow for pull requests and pushes to your default branch. |
| `tpb connect [--client claude-code\|cursor\|other] [--project <id>]` | Connects your AI agent to a project. Opens the browser so you can approve, then adds the MCP server and its token, and writes the test-writing guide (`.claude/skills/testersplaybook/SKILL.md`, or `.cursor/rules/` and `AGENTS.md`). Needs no `TPB_TOKEN`. |

## Environment

| Variable | |
|---|---|
| `TPB_TOKEN` | A **CI** token: Integrations → Automation → Access tokens. Required for `report` and `check`. |
| `TPB_URL` | Defaults to `https://testersplaybook.com`. |
| `TPB_RUN_ID` | Overrides the run id. In GitHub Actions it defaults to `gh-<run id>-<attempt>`, the same id the Playwright reporter uses, so both land in one run. |
| `GITHUB_TOKEN` | Only for `check --comment`; the job needs `pull-requests: write`. |

## Naming tests

Start a test's name with its case id, for example `TC-42: user can reset password`. Describe blocks around it are fine. In Jest set `JEST_JUNIT_TITLE="{title}"`, and in Cypress pass `testCaseSwitchClassnameAndName=true` to the JUnit reporter, so the report carries the test's own name. `tpb init` sets both for you.

## Pull requests from forks

GitHub doesn't give secrets to pull requests from forks, so there is no `TPB_TOKEN`. `report` and `check` print a warning and exit `0` there. The test step still fails the job when a test fails, but the gate is not applied, so run the suite on a branch of your own before merging a fork's changes if you rely on it. Anywhere else, a missing token is an error.

## The verdict

| | |
|---|---|
| **fail** | A protected test failed, was skipped, or is missing (earlier runs reported it; this one didn't) |
| **warn** | A case changed since its test was linked, or a test passed only on retry |
| **pending** | The run hasn't been closed (`--complete`) and nothing failed yet |
| **pass** | Everything else |

The gate defaults to **warn**, so `check` never fails your build until a project owner switches it to **block**.

**block** makes `check` exit `1`. For that to stop a merge, GitHub must require the check: Settings → Branches → a rule for your default branch → require status checks → pick the job (`test` in the workflow `tpb init` writes).

## GitHub Action

The repository's [`action.yml`](../../action.yml) wraps `report` and `check --comment`:

```yaml
- uses: ballaritechnologies/testersplaybook@v1
  if: always()
  with:
    results: results.xml
    token: ${{ secrets.TPB_TOKEN }}
```

## How `connect` keeps the token safe

The token is generated on your machine. Only its SHA-256 hash goes into the approval link, so the token never appears in a URL, the clipboard or shell history. The browser and the terminal show the same short code, so you can tell the request is yours. Claude Code stores the server at local scope, which keeps it on this machine and out of the repository. For Cursor, `.cursor/mcp.json` is added to `.gitignore` (which is created if the repository has none).

## Privacy

`tpb` talks to `TPB_URL` and, with `--comment`, to the GitHub API. Nothing else, and no telemetry. It sends test names, statuses, durations and error messages from the results file you give it; never your source code.

## License

MIT
