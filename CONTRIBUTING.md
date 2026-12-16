# Contributing

`npm install` at the root, then `npm run build` and `npm test`. Each package lives in `packages/`.

## @testersplaybook/cli

- `src/core.ts` holds everything testable without I/O; `src/index.ts` is the command wiring.
- Keep it dependency-free: Node 18.3+ has `fetch` and `parseArgs`.
- Don't call `process.exit()` after a `fetch`: on Windows it aborts with exit code 127. Throw, or set `process.exitCode`.
- The API it calls is `/api/v1`; a change there needs a matching change here.

## @testersplaybook/playwright-reporter

- Same split: `src/core.ts` is pure, `src/index.ts` is the Playwright reporter.
- It posts with `node:http`, not `fetch`, for the same Windows reason.

## Releasing

Bump `version` in the package's `package.json`, merge, then push a tag: `cli-v0.2.0` or `playwright-reporter-v0.2.0`. The Release workflow stages it on npm; a maintainer approves it under **Staged Packages** on npmjs.com (2FA required). After a CLI release, move the `v1` tag so `uses: ballaritechnologies/testersplaybook@v1` stays current.
