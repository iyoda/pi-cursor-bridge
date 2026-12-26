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

`npm run check` runs the type check, formatting check, tests, and build together.
Tests replace the SDK boundary with fakes and do not use the network, billing, login, or real file tools.

The procedure for trying inference with a real account is the [live validation checklist](docs/live-validation.md).
Do not share API keys, conversation logs, or temporary workspaces.

## Changes

- Add user-visible changes under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).
- Formatting uses Prettier defaults. `npm run format` applies them.
- `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` are provided by Pi. Do not add them to `dependencies`.
- Do not vendor `@cursor/sdk`. Keep it external in the build. Before changing the pin, review [SDK event compatibility](docs/live-validation.md#comparing-cursor-sdk-versions). `npm test -- architecture sdk-contract` runs the source boundary and versioned event checks.
- Run `npm run pack:check` before publishing. It checks the tarball file list, the MIT license, the `*` peer range, that `@cursor/sdk` stays external, and that required peers of runtime dependencies (such as `zod`) are direct dependencies, because `pi install npm:` uses `--legacy-peer-deps`.
- `npm run pack:check` writes its tarball under `.pack/` without deleting other archives. Run `npm run install:check -- <path-to-generated-tarball>` on the generated tarball (use the path printed by the check if the version changes). This installs into a temporary project, checks Pi's package discovery and removal, loads the package from a separate peerless `--legacy-peer-deps` install, and does not use real credentials or run inference. npm may contact the registry to resolve dependencies. Append `1.6.0` to run it against Pi 1.6.0 instead of the development version.

Do not commit secrets, auth files, or `.env` files.
