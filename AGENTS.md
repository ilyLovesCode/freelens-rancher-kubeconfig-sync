# Agent Guide

A Freelens extension that pulls the kubeconfig of every downstream Rancher cluster an account
can reach and registers them in the Freelens catalog. Multiple Ranchers, username/password only.

## Commands

```bash
pnpm install
pnpm lint:check          # Biome, via `pnpm dlx` — there is no `pnpm exec biome`
pnpm lint:fix
pnpm type:check          # four tsc programs: main, renderer, tests, tooling, environments
pnpm test:unit           # Vitest; it writes its report to stderr, so pipe 2>&1 before greping
pnpm build               # vite -> dist/main.js (mode main) + dist/renderer.js
pnpm pack                # the .tgz Freelens installs
```

`pnpm build` must run before `pnpm pack`: the published package ships only `dist/`.

All tests are Node tests of the logic (identity rules, the store, the Rancher client, the catalog
entity). The preferences page has no component test; adding one needs
`pnpm add -D jsdom @testing-library/react @testing-library/dom` and a
`// @vitest-environment jsdom` header in the test file.

## Layout

| Path                                | Role                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `src/common/`                       | Shared, no Node and no DOM: models, URL/identity rules, store                   |
| `src/common/rancher-server.ts`      | One Rancher row; ids, URL and credential-key rules                              |
| `src/common/store/rancher-store.ts` | Persisted list of servers + last-sync statuses; passwords in keychain           |
| `src/main/rancher-api.ts`           | Rancher HTTP client: login, list clusters, generate kubeconfig                  |
| `src/main/index.ts`                 | Extension entry: IPC sync handlers, catalog source, migration                   |
| `src/main/catalog.ts`               | Builds the `KubernetesCluster` entity for one cluster                           |
| `src/main/ca.ts`                    | Loads a row's extra CA file (PEM); adds trust, never relaxes verification       |
| `src/main/kubeconfig.ts`            | Writes kubeconfig (mode 0600), reads `current-context`                          |
| `src/renderer/preferences/`         | The Rancher preferences page (the extension's whole UI)                         |
| `tools/rancher-sync.mjs`            | Standalone CLI for the same flow, for debugging outside Freelens                |
| `build/vite-plugin-*.mjs`           | From the Freelens template; see "Build" below                                   |
| `environment-tests/`                | Declares which APIs each runtime exposes; compiled by `type:check:environments` |

## Constraints that are easy to get wrong

These cost real debugging time. The tests next to each file exist because of them.

**The host validates secret-store keys.** A key must match `A-Z a-z 0-9 . _ -` and be at most
128 characters. `rancher:<id>:password` threw on save and silently lost the user's password.
Everything that touches the keychain goes through `passwordCredentialKey()`.

**`RancherStore.toJSON()` must return `toJS(...)`.** The host ships the store to the renderer over
IPC, whose `structuredClone` rejects a mobx proxy: returning the observable arrays makes every
store change fail with a `DataCloneError` and no visible symptom (statuses simply never appear in
the UI). The same reason the arrays are replaced rather than mutated — the host persists and
crosses the process boundary on a `reaction` over `toJSON()`.

**Extension identity is the npm package name.** Freelens keys `extension-store/<id>/`,
`extension-credentials/<id with / replaced by -- >.json` and the extension's file folder by it.
Renaming the package therefore wipes the user's configured Ranchers and passwords; say so before
doing it.

**Only these Rancher calls are allowed.** `GET /v3-public/authProviders`, `POST` a provider's
`login` action, `GET /v3/clusters?listMembers=true`, `GET /v3/clusters/<id>`, then `POST` the
kubeconfig action advertised on that resource. Nothing else, and never a downstream cluster's API
server: the extension must stay read-only with respect to the clusters. Downstream clusters are
the ones whose id starts with `c-`; Rancher's own `local` cluster is excluded.

**Cluster identity is namespaced by server id.** A cluster id and name are unique only inside one
Rancher, hence `clusterUidSeed(serverId, clusterId)` and `kubeconfigFileName(serverId, name)`.
Dropping the prefix makes a second Rancher overwrite the first's clusters.

**The catalog uid must be 32 hex characters.** Freelens uses it as a cluster's identity in the
cluster window's id, in the record it writes to its own cluster store, and in the names of the
per-cluster files it creates under `proxy-kubeconfigs/` — where it truncates the id at its last dot.
Locally added clusters get an md5 hex id from the host; passing a raw `host.example.com--c-xxxx`
through leaves a dotted identity and a cluster page that renders empty. `clusterUid()` in
`src/main/catalog.ts` hashes the seed (node `crypto`, so the hash lives in main, never in
`src/common/`, which the renderer also bundles). Keep the human form in `metadata.name` and the
labels.

**Freelens does not unregister a catalog cluster that a source stops publishing.** Entries for uids
we no longer publish stay in `lens-cluster-store.json` as ghosts, and no extension API removes them.
Renaming a uid is therefore a user-visible migration: say so, and tell the user to remove the old
rows from the cluster list. The extension does prune its own stale kubeconfig files
(`pruneKubeconfigs`), because those carry live access keys.

**Login is provider-guessing by necessity.** Rancher will not say which provider owns an account
and answers a wrong provider with the same generic `401 authentication failed`, so `login()` tries
every enabled provider that advertises a `login` action, local first. That fallthrough is what
makes Active Directory accounts work; do not "optimise" it into a single request.

- Requests go through `Main.Util.fetch`, which is global `fetch` with a proxy dispatcher installed. Its TLS context is fixed when the process starts and **cannot take a per-request `ca`**, so a per-server CA file forces the `node:https` transport in `rancher-api.ts` (`call()` picks the transport on whether `ca` is set). That transport does not use the host's proxy dispatcher; keep it off the default path so a plain setup still honours the proxy. Certificates must only ever be _added_ to `tls.rootCertificates`, never replaced, and `rejectUnauthorized` must stay at its default.

## Build

The host provides react, mobx, `@freelensapp/extensions` and friends at runtime; `build/vite-plugin-host-modules.mjs`
maps those imports onto `globalThis.FreelensExtensionApi`, and they are `devDependencies` for their
types only. `standardDecorators()` lowers `@observable accessor` before Oxc, which passes standard
decorators through and produces code Node cannot run. Vitest aliases `@freelensapp/extensions` to
`test/freelens-extensions.ts`, because the real shim reads a global that does not exist in a test.

## Testing a build in Freelens

Freelens must be **fully quit** first (Cmd-Q, not closing the window), otherwise the previous code
stays in memory and the change appears to do nothing:

```bash
osascript -e 'tell application "Freelens" to quit'
# then copy dist/ over the installed copy, or install the freshly packed .tgz
```

Freelens will not overwrite an installed extension of the same version; for a repeated local test
either bump the version (`pnpm pack:dev`) or replace `dist/` inside
`~/Library/Application Support/Freelens/extensions/<id>/<version>-<hash>/dist/`.

## Releasing

Building and staging a release happens only in `.github/workflows/release.yaml`, triggered by a
`v<version>` tag, using npm OIDC trusted publishing (`id-token: write`, no `NPM_TOKEN` anywhere).
Keep it that way: do not add npm secrets, a `registry-url` with an auth token, or a manual
`npm publish` step. The workflow file name is part of the trusted-publisher configuration on npm,
so renaming it breaks releases.

The workflow stages the build (`npm stage publish`) and does not publish it: a maintainer approves
the staged version with 2FA. Keep the trusted publisher at its default `npm stage publish`
permission and do not enable `npm publish` for it, and do not try to automate the approval — npm
requires interactive authentication for `npm stage approve`, so a release legitimately ends as a
green run plus a pending staged version.

## Security

Never commit a Rancher URL of a real deployment, a login, a password, a token, a kubeconfig or a
root CA; use `rancher.example.com` and `example.ru` in tests and docs. `.gitignore` already covers
`.env*`, `.npmrc`, `*.pem`, `*.key`, `*.p12`. Prefer reading a secret from the environment over
placing it on a command line, so it stays out of shell history and of any log.

A password belongs to exactly one server row, and `passwordCredentialKey()` is what enforces that;
do not introduce a shared or fixed credential key.

## License headers

Files that implement the Rancher feature carry `Copyright (c) 2026 ilyLovesCode`. The template
scaffolding (`build/`, `environment-tests/`) keeps the Freelens Authors notice, and `LICENSE`
carries both. Do not strip either.
