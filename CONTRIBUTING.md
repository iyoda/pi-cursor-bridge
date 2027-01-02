# Contributing

Before reporting a bug or proposing a change, read the README and the [changelog](CHANGELOG.md).
Follow the [code of conduct](CODE_OF_CONDUCT.md).
Use the repository issue templates for bugs and proposals.
In a pull request, keep the checklist from the included template.
Do not publish vulnerabilities. Use the contact in [SECURITY.md](SECURITY.md).

## Setup

Node.js 22.19 or later is required. The development Pi version is pinned in `package.json`; update `pi-ai` and `pi-coding-agent` together. CI audits development and runtime dependencies, then checks the packed extension on both the pinned Pi version and older versions. From the repository root:

```bash
npm ci --ignore-scripts
npm run check
```

`npm run check` runs type checking (including all maintainer scripts, the round-trip probe and its budget guard), formatting, tests, build, a CLI ownership test and a temporary offline tarball check. It requires `tar` on PATH. It does not write to `.pack/` or run an audit or installation.
Tests replace the SDK boundary with fakes and do not use the network, billing, login, or real file tools. `npm run check:cli` repeats the ownership test after a build: a private Pi RPC process runs only a synthetic tool, with all Cursor SDK imports redirected to a fixture in a temporary copy of the bundle.

Tests write SDK event sequences in the short notation that batch errors print, for example `step/list:2/usage/mcp/call`. `mcp`, `start` and `call` number themselves; `mcp:ID!PROVIDER@MODEL=N` sets each part, and `call:?` has no ID. When a test plays a sequence, `~MS` pauses, `&` waits for the results so far and `finish` returns without them. `trail()` and `Turn.play()` in `tests/kit.ts` implement it.

Call `skipWaits()` from `tests/kit.ts` in a `describe` block or test file whose cases wait on deadlines or `~MS` pauses. It fakes `setTimeout`, `clearTimeout` and `performance`, and moves to the next timer once no file system or `setImmediate` work has been pending for 40 event loop turns. It does not see other real I/O, such as sockets or child processes, so do not use it for tests that depend on them. Under it, wait for a promise or a hook instead of polling with `vi.waitFor`, which can let an unrelated deadline fire first.

After `npm run check`, use `npm run rehearse` for the baseline, multi, parallel, rollover and tool-change scenarios on the built extension. `npm run rehearse -- --all` runs the same 13 offline scenarios as Node 26 CI, including stress. Neither command accepts live mode or needs credentials. CI separately runs `npm audit` and the installation matrix; those can require registry access.

The procedure for trying inference with a real account is the [live validation checklist](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/live-validation.md).
Do not share API keys, conversation logs, or temporary workspaces.

## Changes

- Add user-visible changes under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).
- Formatting uses Prettier defaults. `npm run format` applies them.
- `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` are provided by Pi. Do not add them to `dependencies`.
- `src/` follows Pi's lint rules and compiler settings, so that it can move into Pi without a rewrite. To check this, run `npm run port:check -- <path>` with a [Pi](https://github.com/earendil-works/pi) checkout in which you ran `npm ci --ignore-scripts`. It copies `src/` into the checkout for the check and removes it again. CI uses the pinned Pi version for pull requests, and Pi's `main` once a week.
- Do not vendor `@cursor/sdk`. Keep it external in the build. Before changing the pin, review [SDK event compatibility](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/live-validation.md#comparing-cursor-sdk-versions). `npm test -- architecture sdk-contract` runs the source boundary and versioned event checks.
- Run `npm run pack:check` before publishing. It runs the same checks as `npm run check` and retains the verified archive. The tarball check covers the tarball file list, the MIT license, the `*` peer range, that `@cursor/sdk` stays external, and that required peers of runtime dependencies (such as `zod`) are direct dependencies, because `pi install npm:` uses `--legacy-peer-deps`.
- `npm run pack:check` prints the exact verified path. Identical archives are reused. If `.pack/` already contains different bytes for the same version, the original stays in place and the new build goes under `.pack/candidates/<sha256>/`. Use the printed path, not a wildcard. Use a clean checkout for release checks. Run `npm run install:check -- <path-to-generated-tarball>` on the generated tarball (use the path printed by the check if the version changes). This installs into a temporary project, checks Pi's package discovery and removal, loads the package from a separate peerless `--legacy-peer-deps` install, and does not use real credentials or run inference. npm may contact the registry to resolve dependencies. Append `1.6.0` to run it against Pi 1.6.0 instead of the development version.

Do not commit secrets, auth files, or `.env` files.
