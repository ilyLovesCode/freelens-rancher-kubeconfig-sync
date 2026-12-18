# Freelens Rancher kubeconfig sync

`@ilylovescode/freelens-rancher-kubeconfig-sync`

A [Freelens](https://github.com/freelensapp/freelens) extension that downloads the kubeconfig of every downstream Kubernetes cluster your Rancher account can reach and registers them in the Freelens catalog. One Rancher URL, a login and a password are enough — no API token to mint, and no cluster to add by hand.

![CI](https://github.com/ilyLovesCode/freelens-rancher-kubeconfig-sync/actions/workflows/ci.yaml/badge.svg)

## What it does

1. You add a Rancher instance in the extension's preferences: URL, login, password.
2. The extension logs in through Rancher's public API and lists the clusters where your account holds a role (`GET /v3/clusters?listMembers=true`, downstream clusters only).
3. For each cluster it reads the cluster resource and calls the kubeconfig action Rancher advertises on it, so the exact path may differ between Rancher versions without breaking anything.
4. Each kubeconfig is written to the extension's own folder (mode `0600`) and registered as a Freelens Kubernetes cluster.
5. The preferences page shows one row per Rancher: login, URL, how many kubeconfigs it contributed, when it was last synced, and any errors. **Sync** refreshes one row, **Sync all** refreshes every row.

Clusters appear in the catalog named `<cluster name> @ <rancher host>`, so the sidebar says where each one came from.

## Requirements

- Freelens `^2.0.0`.
- A Rancher 2.x whose API you can reach from your machine.
- An account that can log in with a username and password, either local or from a configured directory provider (Active Directory, LDAP, Keycloak, and so on).

## Install

**From npm.** In Freelens open Preferences → Extensions → Install, paste the package name and install:

```text
@ilylovescode/freelens-rancher-kubeconfig-sync
```

**From a file**, when the machine cannot reach npm:

```bash
npm pack @ilylovescode/freelens-rancher-kubeconfig-sync
```

then point the same install page at the resulting `.tgz`. If your network needs a mirror instead of `registry.npmjs.org`, set it in Preferences under _Extension install registry_.

Restart Freelens after installing.

## Configure

Preferences → **Rancher**. Fill in _Rancher URL_, _login_ and _password_, then press **Add a Rancher**. The row is added and synced immediately, so a wrong URL or password shows up on the spot rather than at the next start.

- Use the **`https://`** URL. Rancher serves this API over TLS; an `http://` address usually just times out, and the error says so.
- For a directory account the login works as `DOMAIN\user` too, if your Rancher expects the domain prefix.
- **Edit** changes a row's URL or login without minting a new id, so the stored password survives the correction. **Password** replaces the password. Both sync the row right away.
- A second Rancher — or the same Rancher under a second account — is just another row.
- **CA certificate file** is only for a Rancher served by an internal certificate authority: give it the path to a PEM file holding that root. Its certificates are trusted _in addition to_ the ones already trusted, so nothing that verified before stops verifying. Leave it empty and verification is exactly as strict as it was. Each row has its own, because configured instances are usually unrelated.

## Certificate authorities

By default the extension does what any HTTPS client does: it requires the server's certificate to chain to an authority the runtime already trusts, and it fails otherwise. If your Rancher sits behind a corporate CA, you have two ways to make it trusted.

**Per Rancher (recommended).** Put the root — and the issuing CA if the server does not send the whole chain — in one PEM file and enter that path in the row's **CA certificate file**. A Windows export has to be converted first:

```sh
openssl x509 -inform der -in corporate-root.cer -out corporate-root.pem
```

This is extra trust, not a bypass: the file is added to the runtime's own roots, verification stays on, and the effect is limited to the one row it is set on. Note that a request made this way is issued directly rather than through an HTTP proxy configured for Freelens, so a Rancher reachable only via a proxy should use the machine-wide option below instead.

**Machine-wide.** Two environment variables do the same thing for every instance, and both are read once when the process starts, so Freelens has to be restarted afterwards:

```bat
NODE_USE_SYSTEM_CA=1                      REM also trust the operating system's own store
NODE_EXTRA_CA_CERTS=C:\path\corp-root.pem  REM also trust one specific file
```

On Windows, set them with `setx NODE_USE_SYSTEM_CA 1` and sign out and back in. Recent Electron releases consult the operating system store by default already, so check that before chasing a missing root: if a browser on the machine reaches the Rancher over HTTPS but Freelens does not, the difference is which store each one reads, not the network.

**If the error is `CERT_HAS_EXPIRED`**, the chain the client was handed contains a certificate whose validity has already ended, and adding trust for a CA that is not in that chain will not help. When the issuer of the leaf is not your Rancher's CA but something like a filtering corporate proxy, it is that proxy's own root that has expired. `openssl s_client -connect <rancher-host>:443 -servername <rancher-host> -showcerts` prints the chain a machine is actually being given, so comparing it between a working and a failing machine says in a minute whether the problem is a missing root (fix it with either option above) or an expired one (only a renewed certificate fixes it).

There is deliberately no "ignore certificate errors" option. The kubeconfigs this extension downloads carry a long-lived access key, and handing one to an unverified host is precisely what certificate verification exists to prevent.

## Multiple Ranchers

Each row is one instance and one account, identified by an id created when the row was added. Editing the URL or login never orphans the password and never duplicates the clusters.

A cluster id and a cluster name are unique only _within_ one Rancher, so both are namespaced by that id:

| Thing                | Name                                    |
| -------------------- | --------------------------------------- |
| catalog entry uid    | `<serverId>--<clusterId>`               |
| kubeconfig file      | `<serverId>--<cluster name>.kubeconfig` |
| catalog display name | `<cluster name> @ <rancher host>`       |

Without the namespacing, a second instance holding a cluster called `prod` would overwrite the first one's `prod`.

Every row syncs independently: one unreachable Rancher does not cost you the others, and its failures are reported under its own host name. A failed login leaves the clusters that are already registered in place, because their kubeconfigs carry their own credentials.

## What it does to your clusters

Nothing. The extension only ever reads:

- `GET /v3-public/authProviders` and `POST …?action=login` on Rancher's public API,
- `GET /v3/clusters` and `GET /v3/clusters/<id>` on Rancher's management API,
- one `POST` of the cluster's advertised kubeconfig action.

It sends no `PUT`, `PATCH` or `DELETE` anywhere, and it never talks to a downstream cluster's API server at all — it only stores the kubeconfig that lets you. Two side effects are worth knowing about, because they are real state:

- Rancher mints an access key behind the kubeconfig it generates, as it does for `kubectl` download in its own UI. Revoking it is a Rancher administration task.
- Locally it writes files into the extension's own folder and adds catalog entries in Freelens. Removing the extension or a row removes those entries.

## Authentication

Username and password only, and deliberately so. The extension logs in through the _unauthenticated_ public API (`POST /v3-public/<provider>?action=login`), which returns a short-lived Rancher session token used for the rest of that sync. No long-lived secret is ever stored.

Rancher does not say which provider owns an account, and a wrong provider answers with the same generic `401 authentication failed`. The extension therefore offers the credentials to each enabled provider that advertises a login action, starting with the local one, and only reports failure after all of them refused — which is what makes Active Directory accounts work without any configuration.

There is no token field. The authenticated `/v3/token` endpoint cannot bootstrap a session (it rejects the very request that would create the credentials it demands), and a hand-made API key would add a secret to rotate and a scope to get wrong.

## Where the data lives

| Data                                   | Location                                                          | Encrypted |
| -------------------------------------- | ----------------------------------------------------------------- | --------- |
| Rancher URLs and logins, sync statuses | `extension-store/@ilylovescode/freelens-rancher-kubeconfig-sync/` | no        |
| Passwords, one entry per server id     | `extension-credentials/` (the OS keychain)                        | yes       |
| Kubeconfigs                            | the extension's own file folder (`kubeconfigs/`), mode `0600`     | no        |

The login is kept in the plain config, not in the keychain: it is not a secret, and the list has to show it on every row without waiting on an asynchronous keychain read. On a shared machine, keep that in mind. Passwords never leave the keychain, and each password is stored under a key that names its own server id, so a password can only ever be sent to the Rancher it belongs to.

## Troubleshooting

**`Cannot reach <url>` with `UND_ERR_CONNECT_TIMEOUT`** — almost always `http://` where Rancher speaks `https://`. Edit the row and use the HTTPS URL.

**Certificate errors** (`CERT_HAS_EXPIRED`, `UNABLE_TO_GET_ISSUER_CERT`, `self-signed certificate in certificate chain`) — the Rancher is served by a CA the runtime does not trust, most often a corporate one. Set the row's **CA certificate file** to a PEM holding that root, or set `NODE_USE_SYSTEM_CA=1` for the whole machine; see [Certificate authorities](#certificate-authorities). Note that `CERT_HAS_EXPIRED` can also mean the root in your own trust store really has expired, which neither option can fix — that certificate has to be renewed. There is no "ignore certificate errors" option, on purpose.

**`Rancher rejected the credentials for user "…"`** — lists the providers it tried. If the list is empty, no auth provider on that instance accepts username/password. If your directory needs a domain, try `DOMAIN\user`.

**`None of the enabled Rancher auth providers …`** — the instance has username/password login switched off (SSO-only). Use its own login flow; this extension cannot help there.

**`No downstream clusters are accessible to this Rancher account.`** — login worked, but `listMembers=true` returned nothing: the account holds no role on a downstream cluster.

**A single cluster fails while the others work** — the per-cluster error is reported on its own, and the rest still register. Rancher refuses to generate a kubeconfig for a cluster the account may list but has no `generateKubeconfig` permission on.

**Clusters from an older version of this extension stay in the list after an upgrade** — earlier versions registered each cluster under an id that carried the Rancher host name (`rancher.example.com--c-abcde`), while Freelens identifies a cluster by a 32-character hash and passes its own ids that way to the cluster page and to the files it derives from them. A cluster opened under such an id showed an empty page. Clusters are now registered the same way Freelens registers a manually added one, so upgrading leaves the old rows behind: Freelens does not unregister a cluster an extension stops publishing, and no extension can. Remove the old rows from the cluster list by hand (right-click a cluster → Remove); they are the ones whose name still carries the Rancher host, and nothing else is affected. Sync again to get the working set.

## Development

```bash
pnpm install
pnpm lint:check      # Biome
pnpm type:check      # tsc, one program per runtime environment
pnpm test:unit       # Vitest
pnpm build           # vite: dist/main.js + dist/renderer.js
```

To try a build against your own Freelens without publishing:

```bash
pnpm pack            # writes a .tgz
```

and install that file, as above. `pnpm pack:dev` additionally bumps the prerelease version so Freelens accepts the new build over an installed one.

`tools/rancher-sync.mjs` is a standalone CLI that runs the same Rancher flow outside Freelens, which is the quickest way to tell an extension problem from an API or network problem:

```bash
node tools/rancher-sync.mjs --url https://rancher.example.com --user me --password secret --out ./kubeconfigs
```

## Releasing

Building and staging a release runs entirely on GitHub: no npm token lives on any machine, and no
release tarball is ever built on a laptop. Push a tag named after the version and
`.github/workflows/release.yaml` builds it and stages it on npm through OIDC trusted publishing,
with provenance so the install can be traced back to that run:

```bash
pnpm version patch                 # writes package.json, commits, and tags v<version>
git push && git push origin v<version>
```

The workflow refuses a tag that disagrees with the version in `package.json`.

The tag has to be pushed by name: `git push --follow-tags` only pushes annotated tags, and a
lightweight tag silently never reaches the remote, so no release is triggered.

Staging is not publishing. `npm stage publish` puts the build in npm's staging area, and a
maintainer then approves it with 2FA — on npmjs.com under **Staged Packages**, or with
`npm stage approve <stage-id>`, which the run prints. Until it is approved, the version is not
available to anyone. The approval step cannot move into CI: npm requires interactive
authentication for it, so the human in the loop is deliberate, not an oversight.

This needs the publisher registered once, in the npm UI: the package page → **Publishing → Trusted
publishing → GitHub Actions**, with repository `ilyLovesCode/freelens-rancher-kubeconfig-sync`,
workflow `release.yaml`, and no environment. Leave its "Allowed actions" at the default `npm stage
publish`. Until that entry exists, the workflow fails at `npm stage publish`.

## Credits

Built on [freelens-example-extension](https://github.com/freelensapp/freelens-example-extension); the project scaffolding and the Vite build tooling come from it. The Rancher client, the sync, the catalog integration and the preferences UI are this project's own.

## License

MIT — see [LICENSE](LICENSE), which carries both the Freelens Authors notice for the template-derived parts and this project's notice.
