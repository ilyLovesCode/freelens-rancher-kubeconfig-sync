#!/usr/bin/env node
/**
 * Standalone Rancher -> kubeconfig fetcher.
 *
 * Proves (and performs) the exact flow the Freelens extension needs, without
 * touching the extension code:
 *
 *   1. Log in with username/password through the *unauthenticated*
 *      /v3-public/<provider>?action=login endpoint and get a session token.
 *   2. GET /v3/clusters?listMembers=true and keep the downstream clusters.
 *   3. POST each cluster's `generateKubeconfig` action and read the `config`
 *      field of the response.
 *   4. Write one kubeconfig file per cluster.
 *
 * Usage:
 *   node tools/rancher-sync.mjs \
 *     --url https://rancher.example.com \
 *     --user someuser --password secret \
 *     --out ./kubeconfigs
 *
 * Or with a pre-existing API key instead of a password:
 *   node tools/rancher-sync.mjs --url ... --token token-xxxxx:secret --out ./kubeconfigs
 *
 * Environment variables RANCHER_URL / RANCHER_USER / RANCHER_PASSWORD /
 * RANCHER_TOKEN / RANCHER_PROVIDER / OUT_DIR are used when the matching flag
 * is absent.
 *
 * Flags:
 *   --provider <id>    Restrict login to this auth provider (default: try every
 *                      enabled provider, starting with "local", so both local and
 *                      Active Directory accounts work).
 *   --include-local    Keep the Rancher "local" cluster as well.
 *   --ca <file>        PEM file with the CA that issued the Rancher certificate.
 *                      Needed when Rancher uses an internal CA: Node verifies
 *                      against its own bundled CA store, not the OS keychain, so
 *                      an enterprise root is unknown to it. Equivalent to
 *                      starting Node with NODE_EXTRA_CA_CERTS.
 *   --insecure         Skip TLS certificate verification (last resort).
 *   --quiet            Only print the final summary.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (!arg.startsWith("--")) {
      continue;
    }

    const key = arg.slice(2);

    if (["include-local", "insecure", "quiet", "help"].includes(key)) {
      out[key] = true;
      continue;
    }

    out[key] = argv[i + 1];
    i += 1;
  }

  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(
    [
      "Usage: node tools/rancher-sync.mjs --url <rancher> (--user <u> --password <p> | --token <id:secret>) [--out ./kubeconfigs]",
      "",
      "Flags: --provider <id> --include-local --ca <ca.pem> --insecure --quiet --help",
      "Env:   RANCHER_URL RANCHER_USER RANCHER_PASSWORD RANCHER_TOKEN RANCHER_PROVIDER OUT_DIR",
    ].join("\n"),
  );
  process.exit(0);
}

const rancherUrl = (args.url ?? process.env.RANCHER_URL ?? "").replace(/\/+$/, "");
const username = args.user ?? process.env.RANCHER_USER ?? "";
const password = args.password ?? process.env.RANCHER_PASSWORD ?? "";
const providedToken = args.token ?? process.env.RANCHER_TOKEN ?? "";
const providerHint = args.provider ?? process.env.RANCHER_PROVIDER ?? "";
const outDir = resolve(args.out ?? process.env.OUT_DIR ?? "./kubeconfigs");
const includeLocal = Boolean(args["include-local"]);
const quiet = Boolean(args.quiet);
const caFile = args.ca ?? process.env.RANCHER_CA_FILE ?? "";

if (!rancherUrl) {
  fail("No Rancher URL. Pass --url or set RANCHER_URL.");
}

if (!providedToken && !(username && password)) {
  fail("Provide either --token <id:secret> or both --user and --password.");
}

function fail(message) {
  console.error(`rancher-sync: ${message}`);
  process.exit(1);
}

function log(...parts) {
  if (!quiet) {
    console.log(...parts);
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/**
 * TLS context for the Rancher API.
 *
 * Node verifies certificates against its own bundled CA store rather than the
 * macOS keychain, so a corporate root CA that curl accepts is rejected here with
 * SELF_SIGNED_CERT_IN_CHAIN. `--ca` adds that root explicitly; `--insecure` turns
 * verification off entirely.
 */
function tlsOptions() {
  if (caFile) {
    return { ca: readFileSync(caFile) };
  }

  if (args.insecure) {
    return { rejectUnauthorized: false };
  }

  return {};
}

/**
 * Thin wrapper around node:https that keeps the status code next to the parsed
 * body so callers can produce errors that actually say what Rancher replied.
 *
 * Uses node:https instead of global fetch so an explicit `--ca` can be applied;
 * fetch would require an undici dispatcher, which Node does not expose.
 */
function request(url, { method = "GET", token, body, expectJson = true } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers = {};

    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let payload;

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const transport = url.startsWith("https:") ? https : http;
    const req = transport.request(url, { method, headers, ...tlsOptions() }, (response) => {
      const chunks = [];

      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;

        if (expectJson) {
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
        }

        const status = response.statusCode ?? 0;

        resolvePromise({ ok: status >= 200 && status < 300, status, json, text });
      });
    });

    req.on("error", (error) => {
      const hint =
        error.code === "SELF_SIGNED_CERT_IN_CHAIN" || error.code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"
          ? " Rancher uses a certificate from an internal CA that Node does not trust. Pass --ca <root-ca.pem>, start Node with NODE_EXTRA_CA_CERTS, or use --insecure."
          : "";

      rejectPromise(new Error(`Cannot reach ${url}: ${error.message}.${hint}`));
    });

    if (payload !== undefined) {
      req.write(payload);
    }

    req.end();
  });
}

function describe(url, res) {
  const snippet = res.text ? res.text.slice(0, 300).replace(/\s+/g, " ") : "";

  return `${res.status} for ${url}${snippet ? ` — ${snippet}` : ""}`;
}

// ---------------------------------------------------------------------------
// Step 1: obtain a token
// ---------------------------------------------------------------------------

/**
 * Rancher exposes the login endpoints under `/v3-public`, which — unlike `/v3` —
 * do not require credentials. Exchanging a password at the *authenticated*
 * `/v3/token` is impossible before you already have a token, so `/v3-public` is
 * the only working entry point for username/password auth.
 *
 * Which provider owns an account cannot be asked first, and Rancher refuses a
 * wrong password, an unknown user and a user belonging to another provider with
 * the same `401 authentication failed`. So every provider that offers a login
 * action is a candidate, ordered like the extension orders them: `local` first
 * (a local account then needs one request, and a mistyped password is not handed
 * to Active Directory first, where a domain lockout policy would count it), then
 * the directory providers, which is what lets AD accounts in.
 */
async function discoverLoginCandidates() {
  const url = `${rancherUrl}/v3-public/authProviders`;
  const res = await request(url);

  if (!res.ok) {
    throw new Error(`Could not list auth providers: ${describe(url, res)}`);
  }

  const providers = res.json?.data ?? [];

  if (providers.length === 0) {
    throw new Error("Rancher reported no auth providers.");
  }

  if (providerHint && !providers.some((p) => p.id === providerHint)) {
    throw new Error(`Provider "${providerHint}" is not enabled. Available: ${providers.map((p) => p.id).join(", ")}`);
  }

  const usable = providers.filter((p) => p.actions?.login);

  if (usable.length === 0) {
    throw new Error(`No enabled provider exposes a login action (${providers.map((p) => p.id).join(", ")}).`);
  }

  const isLocal = (p) => p.id === "local" || p.type === "localProvider";
  const ordered = [...usable.filter(isLocal), ...usable.filter((p) => !isLocal(p))];
  const candidates = providerHint ? ordered.filter((p) => p.id === providerHint) : ordered;

  log(`• auth providers to try: ${candidates.map((p) => p.id).join(", ")}`);

  const domain = candidates.find((p) => p.defaultLoginDomain)?.defaultLoginDomain;

  if (domain) {
    log(`  (directory default login domain "${domain}"; a plain username is sent as typed — Rancher prepends it)`);
  }

  return candidates;
}

/**
 * Rancher's "these credentials did not work for this provider" answers, for which
 * the next provider is still worth trying. Any other status is a real fault.
 */
function isCredentialRejection(status) {
  return status === 401 || status === 403 || status === 422;
}

async function login() {
  const candidates = await discoverLoginCandidates();
  const attempts = [];

  for (const provider of candidates) {
    const loginUrl = `${provider.actions.login}&description=freelens-rancher-sync`;
    const res = await request(loginUrl, { method: "POST", body: { username, password } });

    if (res.ok) {
      const token = res.json?.token;

      if (!token) {
        attempts.push(`${provider.id}: accepted but returned no token: ${res.text.slice(0, 200)}`);
        continue;
      }

      log(
        `• login ok via "${provider.id}", session token ${token.split(":")[0]}${res.json?.ttl ? ` (ttl ${res.json.ttl} ms)` : ""}`,
      );

      return token;
    }

    attempts.push(`${provider.id}: ${describe(loginUrl, res)}`);

    if (!isCredentialRejection(res.status)) {
      break;
    }
  }

  const domain = candidates.find((p) => p.defaultLoginDomain)?.defaultLoginDomain;

  if (domain && !/[@\\]/.test(username)) {
    attempts.push(`try "--user ${domain}\\${username}" to force the directory provider`);
  }

  throw new Error(`Login rejected for user "${username}" — ${attempts.join(" | ")}`);
}

// ---------------------------------------------------------------------------
// Step 2: list downstream clusters
// ---------------------------------------------------------------------------

async function listClusters(token) {
  const url = `${rancherUrl}/v3/clusters?listMembers=true`;
  const res = await request(url, { token });

  if (!res.ok) {
    throw new Error(`Could not list clusters: ${describe(url, res)}`);
  }

  const all = res.json?.data ?? [];
  // Downstream clusters have generated `c-…` ids; the Rancher management plane
  // itself appears as "local" and has no downloadable kubeconfig worth adding.
  const downstream = all.filter((c) => includeLocal || (c.id?.startsWith("c-") && c.id !== "local"));

  log(`• clusters visible: ${all.length}, downstream kept: ${downstream.length}`);

  return downstream;
}

// ---------------------------------------------------------------------------
// Step 3: kubeconfigs
// ---------------------------------------------------------------------------

/**
 * Reads the action href Rancher advertises on the cluster resource instead of
 * hardcoding a path, then posts to it. The reply is
 * `{ type: "generateKubeconfigOutput", config: "<yaml>" }`.
 */
async function fetchKubeconfig(token, cluster) {
  const url = `${rancherUrl}/v3/clusters/${encodeURIComponent(cluster.id)}`;
  const res = await request(url, { token });

  if (!res.ok) {
    throw new Error(`Could not read cluster ${cluster.id}: ${describe(url, res)}`);
  }

  const actions = res.json?.actions ?? {};
  const actionUrl =
    actions.generateKubeconfig ??
    Object.entries(actions).find(([name, href]) => `${name}${href}`.toLowerCase().includes("kubeconfig"))?.[1];

  if (!actionUrl) {
    throw new Error(
      `Cluster ${cluster.id} exposes no kubeconfig action (actions: ${Object.keys(actions).join(", ") || "none"})`,
    );
  }

  const absolute = actionUrl.startsWith("http") ? actionUrl : `${rancherUrl}${actionUrl}`;
  const generated = await request(absolute, { method: "POST", token, body: {} });

  if (!generated.ok) {
    throw new Error(`generateKubeconfig failed for ${cluster.id}: ${describe(absolute, generated)}`);
  }

  // Documented field is `config`; older/forked builds have been seen using
  // `kubeConfig`, so accept either.
  const yaml = generated.json?.config ?? generated.json?.kubeConfig ?? generated.json?.kubeconfig;

  if (!yaml || typeof yaml !== "string") {
    throw new Error(`generateKubeconfig returned no config for ${cluster.id}: ${generated.text.slice(0, 200)}`);
  }

  return yaml;
}

function safeFileName(name) {
  return (
    String(name)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "cluster"
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

try {
  const token = providedToken || (await login());

  mkdirSync(outDir, { recursive: true });

  const clusters = await listClusters(token);
  const written = [];
  const failed = [];

  for (const cluster of clusters) {
    try {
      const yaml = await fetchKubeconfig(token, cluster);
      const file = join(outDir, `${safeFileName(cluster.name || cluster.id)}.yaml`);

      writeFileSync(file, yaml.endsWith("\n") ? yaml : `${yaml}\n`, { mode: 0o600 });
      written.push({ id: cluster.id, name: cluster.name, state: cluster.state, file });
      log(`• wrote ${file}`);
    } catch (error) {
      failed.push({ id: cluster.id, name: cluster.name, error: error.message });
      console.error(`! ${cluster.name ?? cluster.id}: ${error.message}`);
    }
  }

  console.log(
    JSON.stringify(
      {
        rancherUrl,
        clustersVisible: clusters.length,
        written: written.length,
        failed: failed.length,
        files: written.map((w) => w.file),
        failures: failed,
      },
      null,
      2,
    ),
  );

  if (written.length === 0) {
    process.exitCode = 1;
  }
} catch (error) {
  fail(error.message);
}
