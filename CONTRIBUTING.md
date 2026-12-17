# Contributing to DiffFox

Target [thuythihoa1970/diff-fox](https://github.com/thuythihoa1970/diff-fox) for contributions. Use Node.js 20+ and Git. Start with `npm ci`, then run `npm run build`, `npm test` and `npm start`. The static viewer runs at http://127.0.0.1:4173. Run `npm run format` before sending a change. Keep sample fixtures small, synthetic and safe to execute.

## Where changes belong

| Area | Files |
| --- | --- |
| Git object reads and input limits | `src/git.mjs`, `src/input.mjs` |
| Compiler host, symbol index and revision comparison | `src/analyze.mjs` |
| Traceability, human decisions and Markdown | `src/advice.mjs`, `src/review.mjs`, `src/coverage.mjs` |
| CI scope, comparisons and human verification | `src/evidence.mjs`, `src/behavior.mjs`, `src/decisions.mjs` |
| Local migration, portable reports and evidence UI | `src/session.mjs`, `web/evidence.js` |
| Browser worker and viewer | `web/worker.js`, `web/main.js`, `web/graph.js` |
| Model preferences, context and citation checks | `src/models.mjs`, `src/ai.mjs`, `web/ai.js` |
| Provider calls and loopback service | `src/providers.mjs`, `src/server.mjs`, `bin/serve.mjs` |
| CLI and portable build | `bin/`, `scripts/build.mjs` |

Add the smallest before/after case that reproduces the behavior. Cover a false positive and a missed edge when changing symbol resolution. Confirm both revision views. Test that a requirement remains pending after an automatic match. Keep network calls opt-in and server-side. Use injected mock responses in tests. Never run reviewed code or add telemetry. Document new analysis limits.

When changing sample data, inspect the sample before running `npm run sample`. Rebuild and include the generated static assets. For UI changes, try a one-file PR, a new file, a deleted function and an empty task. Verify keyboard navigation and Markdown output.

For decision changes, run `node scripts/baseline.mjs` and compare with `fixtures/baseline-030.json`. Reproduce a missing observation, a real mismatch and an intentional change. Check CLI output, the browser, the portable build, and the Markdown preview against the same reviewer state. Preserve open issues when exporting and reopening JSON. Do not infer provenance, policy or reviewer consent from a test result. See [the acceptance cases](docs/DiffFox-v0.4-Backlog.vi.md) and [release validation](docs/RELEASE-0.4.vi.md).

Suitable first contributions include internationalizing the viewer, improving indirect-call fixtures, and an adapter for a second language. Discuss new parsers in an issue before adding a large runtime dependency.
