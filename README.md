# TestersPlaybook packages

Open-source tools that connect your codebase, your CI and your AI agents to [TestersPlaybook](https://testersplaybook.com).

| Package | What it does |
|---|---|
| [`@testersplaybook/cli`](packages/cli) | `tpb`: connect an AI agent to a project, send test results from CI, and fail the build when an approved behaviour breaks |
| [`@testersplaybook/playwright-reporter`](packages/playwright-reporter) | A Playwright reporter that sends each run's results to the test cases they cover |
| [GitHub Action](action.yml) | `uses: ballaritechnologies/testersplaybook@v1`: report results and comment on the pull request |

## Quick start

```bash
npx -y @testersplaybook/cli connect   # connect Claude Code or Cursor to a project
npx -y @testersplaybook/cli init      # write a GitHub Actions workflow
```

Neither package sends anything anywhere except your TestersPlaybook address (and, for `tpb check --comment`, the GitHub API). No telemetry.

## Development

```bash
npm install
npm run build
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how releases work and [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

[MIT](LICENSE)
