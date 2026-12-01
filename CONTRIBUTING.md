# Contributing

Thanks for helping. This is a small package, so the process is short.

## Set up

Node 22.22.1 or newer to work on the code: the pre-commit hook runs lint-staged 17, which needs it (`.nvmrc` says 24, what CI
uses for lint and packaging). The package itself runs on Node 20 and newer, and CI tests it there.

```bash
npm install          # also installs the Husky git hooks
npm run lint
npm run typecheck
npm run build        # the tests run against dist/
npm test
npm run verify:package   # the tarball holds only what it should, and its binary answers initialize
```

The pre-commit hook runs lint-staged, typecheck, build and the whole test suite. CI runs the same checks, the tests on Node
20, 22, 24 and 26, and the package check, then one `CI gate` job stands for all of them. The ruleset on `main` requires that
check by name, so a new CI job goes into the gate's `needs`, and the gate keeps `if: always()`: GitHub reports a skipped job
as passed, even a required one. `tests/test_ci_gate.test.mjs` fails otherwise.

## Pull requests

- One concern per pull request. Open an issue first for anything large.
- The title is a Conventional Commit: `fix(acp): ...`, `feat(telemetry): ...`, `ci: ...`, `docs: ...`. Pull requests are
  squash-merged, so the title becomes the commit message.
- The description follows the template: Why, What, Tests, Compatibility.
- A change in behaviour comes with a test that fails without it. The tests use Node's built-in runner (`tests/*.test.mjs`);
  `npm test` picks up every new file by itself and runs the files side by side. CI and `npm publish` run them one at a time
  (`npm run test:ci`): a few tests race a 300-400 ms deadline, which a busy machine can miss with the files side by side.
  If one of those fails on your machine, rerun with `npm run test:ci` before suspecting your change.
- Leave the version alone. The maintainer bumps `package.json` in the pull request that is meant to release; a merge to
  `main` publishes a version that is not on npm yet, and publishes nothing otherwise. Nothing else holds the version:
  `initialize`, the MCP handshake and the trace spans read it from `package.json` at start-up (`src/package-info.ts`).
- A workflow that uses an action pins it to a full commit SHA with the release in a comment
  (`uses: owner/repo@<40 hex characters> # v1.2.3`); the repository rejects unpinned actions.

## Security

Do not report vulnerabilities in public issues; see [SECURITY.md](SECURITY.md).
