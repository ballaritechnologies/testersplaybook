# Security

Report a vulnerability privately to security@testersplaybook.com, or through GitHub's
"Report a vulnerability" on this repository. Please don't open a public issue.

What these packages handle: your CI token (read from `TPB_TOKEN`, sent only as an
Authorization header to `TPB_URL`; the reporter refuses plain HTTP except to localhost)
and, with `tpb check --comment`, the job's `GITHUB_TOKEN` (sent only to the GitHub API).
Neither is ever logged. `tpb connect` makes an agent token on your machine and sends
only its SHA-256 hash to the browser.
