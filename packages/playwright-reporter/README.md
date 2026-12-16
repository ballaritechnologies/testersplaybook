# @testersplaybook/playwright-reporter

Sends your Playwright results to TestersPlaybook. Each run updates the test cases your tests are linked to, and closes itself when the suite finishes.

## Setup

```bash
npm install -D @testersplaybook/playwright-reporter
```

```ts
// playwright.config.ts
export default defineConfig({
  reporter: [["list"], ["@testersplaybook/playwright-reporter"]],
});
```

Set two secrets in CI:

- `TPB_URL`: your TestersPlaybook address, e.g. `https://testersplaybook.com` (not `www.`: the reporter does not follow redirects, which would drop the token)
- `TPB_TOKEN`: a **CI token** from Integrations → Automation → Access tokens (agent tokens are refused)

## How tests match test cases

A test reports under an **externalId**, picked in this order:

1. An annotation: `test("…", { annotation: { type: "tpb", description: "TC-42" } }, …)`
2. A title prefix: `test("TC-42: rejects an expired card", …)`. This is the format TestersPlaybook's drafted scripts use.
3. The full test title.

A result updates a case when the case's externalId matches exactly. Matching by title alone only works for cases with an approved automation link.

## Options

| Option | Env | Default |
|---|---|---|
| `url` | `TPB_URL` | none |
| `token` | `TPB_TOKEN` | none |
| `runId` | `TPB_RUN_ID` | the CI build id (GitHub, GitLab, Jenkins), so all shards land in one run |
| `runName` | `TPB_RUN_NAME` | `Playwright <runId>` |
| `complete` | none | `true`, which closes the run when this process ends. In a sharded run (`--shard`) it defaults to `false`, so later shards can still report; the run closes after 24h idle. |
| `environment` | `TPB_ENVIRONMENT` | none |

Retried tests report only their final attempt. Large runs are split into batches under the 1 MB request limit. If a batch fails, the reporter logs a warning, keeps sending the rest, and your test run's result is unchanged.

## JUnit alternative

No reporter package is required. Have Playwright write JUnit XML (`--reporter=junit`) and POST it to the results API with a CI token, or send it with [`tpb report`](../cli):

```bash
npx playwright test --reporter=junit
curl -sS --fail-with-body -X POST -H "Content-Type: application/xml" \
  -H "Authorization: Bearer $TPB_TOKEN" \
  --data-binary @test-results/junit.xml \
  "$TPB_URL/api/v1/results?run=$GITHUB_RUN_ID&complete=true"
```

A test named `TC-42: ...` reports against the case whose externalId is `TC-42`. See `tpb_get_ci_setup` in the MCP tools for the same instructions generated for your project.
