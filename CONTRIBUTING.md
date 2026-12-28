# Contributing to Harness Bridge

Describe the workflow that fails, the smallest way to reproduce it and the result you expect. For unexpected charges, leaked data or access that survives revocation, follow the [security policy](SECURITY.md) privately.

[Architecture](docs/ARCHITECTURE.md#source-module-map) · [中文架构](docs/ARCHITECTURE.zh-CN.md#源码模块表) · [Client guide](docs/MULTI-HARNESS-GUIDE.md) · [Verification by version](docs/VERIFICATION.md)

## Run checks from the repository root

Use Node.js `^24.22.3 || >=26.13.1` and the pnpm version pinned in [package.json](package.json). The project page check needs only Node.js. It compares the offline page with the client catalog and checks the local assets and links.

```sh
node docs/site-data.mjs --check
```

For type checks, builds and tests, install the development packages. All of them, including `@deepseek-ai/*`, are on the public npm registry. If you do not have pnpm, write `npx pnpm@11.21.0` in place of `pnpm` below. `pnpm-lock.yaml` pins the versions that the tests passed with.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm run build
pnpm test
```

Build before running Vitest. Some tests start the generated `lib/acp-host.js`. On Windows, about 25 tests are skipped because they need Linux, symbolic links or a separate bundle check. That is expected. CI runs the full set on Linux. **`pnpm run build` produces the simulation plugin. Keep it out of live DSH profiles.** Use temporary workspaces, isolated state and test agents. For a connector preview, follow [Preview from source](docs/DEPLOY.md#preview-from-source).

On **Linux**, run the separate connector check after installation. It builds its own connector in a temporary directory, starts it over MCP stdio with simulated clients and connects them to a real Desktop host with simulated model turns. This exercises settings, workspace restrictions, isolation and revocation. Testing the third-party applications themselves requires a separate run.

```sh
node scripts/check-harness-matrix.mjs
```

The [workflow](.github/workflows/ci.yml) runs repository and page checks before installing packages. To use another registry for `@deepseek-ai/*`, supply it with the `DSH_NPM_REGISTRY` repository variable and, if needed, the `DSH_NPM_TOKEN` secret. Keep credentials out of the checkout. If installation fails, **Tests did not run** appears in the summary and annotations. Only the independent checks have results. Choose `require_full_checks` on a manual run to make an installation failure fail CI.

## Repository layout

The [source map](docs/ARCHITECTURE.md#source-module-map) links user actions to code under [src/](src/). The standalone repository contains a selection of self-contained [tests](tests/). [Vitest](vitest.config.ts) collects `tests/**/*.spec.ts` and `tests/**/*.spec.tsx`. The Linux check above runs separately.

| Public scripts | Purpose |
| --- | --- |
| [build.mjs](scripts/build.mjs) and [build-connector.mjs](scripts/build-connector.mjs) | Build the simulation under `lib/` or the connector under `dist/subscription/`. |
| [check-mcp.mjs](scripts/check-mcp.mjs) and [check-harness-matrix.mjs](scripts/check-harness-matrix.mjs) | Check the built simulation with `pnpm run check:mcp` or exercise the packaged connector on Linux. |
| [doctor.mjs](scripts/doctor.mjs) and [doctor-probe.mjs](scripts/doctor-probe.mjs) | Check client settings and Desktop connections. The probe is loaded only when a command connects. Use `--report` for a redacted issue report and `--hold` to keep a read-only MCP connection open. |
| [deploy-desktop.mjs](scripts/deploy-desktop.mjs), [owner-device.mjs](scripts/owner-device.mjs) and [owner-sqlite.mjs](scripts/owner-sqlite.mjs) | Support offline installation, owner access and ledger maintenance. See [deployment](docs/DEPLOY.md). |

## Add or change a client

1. Link the client's documentation for the format and location. Update [IDs and aliases](src/client-catalog.ts), [search](src/client-search.ts), [candidate locations](src/client-locations.ts) and [preview generation](src/client-config-gen.ts) where needed. Check both languages and Windows and POSIX paths, including spaces and quotes.
2. Decide separately whether Bridge can **edit an explicit file**, **write it from the panel** and **find a likely file**. The catalog has 55 entries. 43 are in `FILE_CLIENTS`, and the panel offers **Write config** for the 39 in [client-write-support.ts](src/client-write-support.ts). Add an editor only for syntax the [format rules](src/client-config-edit.ts) can preserve. Test preview, add, repeated add, backups, exact removal and a conflicting entry in temporary files. If an environment variable moves the file, add it to [candidate locations](src/client-locations.ts). Document [manual removal](docs/MULTI-HARNESS-GUIDE.md#edit-one-file) for settings Bridge leaves intact.
3. Cover the [read-only check](src/doctor-clients.ts) separately. It checks known paths for 49 entries and gives manual guidance for six. A visible entry can be disabled. Include a case where the file cannot be read or interpreted.
4. Update the [English](docs/MULTI-HARNESS-GUIDE.md) and [Chinese](docs/MULTI-HARNESS-GUIDE.zh-CN.md) guides. Run `node docs/site-data.mjs` to refresh the generated page sections, then rerun the page check. For UI changes, exercise keyboard controls, narrow screens and both themes.

## Preserve the permission boundaries

- Keep SDK runtime imports in adapters and entry points. Probe host capabilities. Refuse execution if the worker directory, permissions or required billing policy cannot be established.
- Cover the denied path as well as success for pairing, send access, folder selection and revocation. Keep pending review intact when an interrupted job may have run.
- For [peer changes](docs/MULTI-HARNESS-GUIDE.md#optional-local-peering), keep `peer help`, `peer check` and `peer acp-template` safe to run without a receiver. Without `--billing`, the template must omit pairing, serving and sending commands. A standalone billing declaration cannot establish how the receiving program actually pays.
- Keep diagnostics redacted. Remove private paths, credentials, configuration backups, state files, logs and generated packages before submitting.

## Open a pull request

For a small fix, open a pull request directly. If you change only documentation, run `node docs/site-data.mjs --check` and delete the checklist items that do not apply. Include a regression test, the commands you ran, observed results, skipped checks and platforms exercised. Distinguish generated settings, simulated hosts and an actual client session. For user-visible changes, update both language guides and release notes. Contributions are released under the [project licence](LICENSE), which allows noncommercial use only. Preserve existing notices.
