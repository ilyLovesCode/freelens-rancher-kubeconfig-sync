/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { type RequestOptions as HttpRequestOptions, request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { Main } from "@freelensapp/extensions";

/**
 * A Rancher cluster as listed by `/v3/clusters`.
 */
export interface RancherCluster {
  id: string;
  name: string;
  state?: string;
}

interface RancherAuthProvider {
  id: string;
  type?: string;
  actions?: Record<string, string>;
  defaultLoginDomain?: string;
}

interface RancherAuthProviderCollection {
  data?: RancherAuthProvider[];
}

interface RancherLoginResponse {
  token?: string;
}

/**
 * A cluster resource carries the actions Rancher actually supports for it, so the
 * kubeconfig endpoint is read from here instead of guessed.
 */
interface RancherClusterResource {
  actions?: Record<string, string>;
}

/**
 * `generateKubeconfig` replies `{ type: "generateKubeconfigOutput", config }`.
 * The field is `config`; the `kubeConfig` spellings are accepted defensively for
 * older or patched Rancher builds.
 */
interface RancherKubeconfigResponse {
  config?: string;
  kubeConfig?: string;
  kubeconfig?: string;
}

/**
 * Every response, already drained. The body is read exactly once, because a
 * `Response` cannot be consumed twice — reading `json()` then `text()` throws.
 */
interface RancherResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
  json: unknown;
}

/**
 * Strips trailing slashes so paths can be appended without doubling separators.
 */
function baseUrl(rancherUrl: string): string {
  return rancherUrl.replace(/\/+$/, "");
}

/**
 * Rancher advertises absolute hrefs, but older builds hand back relative ones;
 * both are accepted so no path has to be guessed.
 */
function absoluteUrl(href: string, base: string): string {
  return href.startsWith("http") ? href : `${base}${href}`;
}

/**
 * A response reduced to what every caller here needs, so the two transports below
 * can be interchangeable.
 */
interface RawResponse {
  status: number;
  statusText: string;
  text: string;
}

/** How far the node transport will follow a redirect, matching fetch's own default. */
const MAX_REDIRECTS = 5;

/** Longest a single Rancher request may take before it is given up on. */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Performs a Rancher request through `node:https`/`node:http`.
 *
 * This exists only for the case where extra certificate authorities have to be
 * trusted for one Rancher. The host's own request helper is global `fetch`, whose
 * TLS context is fixed at startup and cannot take a per-request `ca`, so the only
 * way to honour a per-server CA file is to do the TLS handshake ourselves.
 *
 * The tradeoff is that this path bypasses the proxy dispatcher the host installs on
 * global `fetch`, which is why it is used only when a CA file is actually set.
 */
function nodeRequest(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  ca: string[],
  redirectsLeft: number,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let target: URL;

    try {
      target = new URL(url);
    } catch {
      reject(new Error(`Not a valid URL: ${url}`));

      return;
    }

    const isHttps = target.protocol === "https:";
    const payload = body === undefined ? undefined : Buffer.from(body, "utf8");
    const options = {
      method,
      headers: payload ? { ...headers, "content-length": String(payload.byteLength) } : headers,
      // `ca` exists on the TLS options, which only the https transport accepts.
      ...(isHttps ? { ca } : {}),
    } as RequestOptions;

    const onResponse = (response: IncomingMessage): void => {
      const location = response.headers.location;
      const status = response.statusCode ?? 0;

      // Drain before following, or the socket is left half-read.
      response.resume();

      if (location && status >= 300 && status < 400) {
        if (redirectsLeft <= 0) {
          reject(new Error(`Too many redirects reaching ${url}.`));

          return;
        }

        const next = new URL(location, target).toString();
        // Rancher answers its API without redirecting; this only covers a proxy
        // that sends an http:// address to https://.
        const followGet = status === 301 || status === 302 || status === 303;

        nodeRequest(
          next,
          followGet ? "GET" : method,
          headers,
          followGet ? undefined : body,
          ca,
          redirectsLeft - 1,
        ).then(resolve, reject);

        return;
      }

      const chunks: Buffer[] = [];

      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status, statusText: response.statusMessage ?? "", text: Buffer.concat(chunks).toString("utf8") }),
      );
      response.on("error", reject);
    };

    // Not a conditional around one call: the two `request` overloads do not form a
    // callable union.
    const request = isHttps
      ? httpsRequest(target, options, onResponse)
      : httpRequest(target, options as HttpRequestOptions, onResponse);

    request.setTimeout(REQUEST_TIMEOUT_MS, () =>
      request.destroy(new Error(`Timed out after ${REQUEST_TIMEOUT_MS} ms.`)),
    );
    request.on("error", reject);

    if (payload) {
      request.write(payload);
    }

    request.end();
  });
}

/**
 * Drains a `Response` into the shared shape.
 */
async function rawFromFetch(response: Response): Promise<RawResponse> {
  return {
    status: response.status,
    statusText: response.statusText,
    text: await response.text(),
  };
}

/**
 * Performs a Rancher request, authenticating with a bearer token.
 *
 * Rancher accepts a token as `Authorization: Bearer <id>:<secret>` (equivalently
 * HTTP Basic over the pair); one form is enough, and password auth always yields
 * a token in that shape.
 *
 * `ca`, when given, is the list of trusted authorities for this request and moves
 * it onto the node transport described above.
 */
async function call(url: string, options: RequestInit = {}, token?: string, ca?: string[]): Promise<RancherResponse> {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const method = options.method ?? "GET";
  const body = typeof options.body === "string" ? options.body : undefined;

  let raw: RawResponse;

  try {
    if (ca) {
      raw = await nodeRequest(url, method, headers, body, ca, MAX_REDIRECTS);
    } else {
      raw = await rawFromFetch(await Main.Util.fetch(url, { ...options, headers }));
    }
  } catch (error) {
    throw new Error(describeFetchFailure(url, error), { cause: error });
  }

  let json: unknown;

  try {
    json = JSON.parse(raw.text);
  } catch {
    json = undefined;
  }

  return {
    ok: raw.status >= 200 && raw.status < 300,
    status: raw.status,
    statusText: raw.statusText,
    text: raw.text,
    json,
  };
}

/** Hosts a plain-HTTP Rancher is plausible on; everything else has to be reached over TLS. */
const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Turns a request that never reached Rancher into something the user can act on.
 *
 * A failed connection rejects with a bare `fetch failed`, whose reason sits in
 * `cause`, so on its own the message says nothing. The most common case by a wide
 * margin is an `http://` address for an instance that only serves HTTPS, which
 * fails exactly this way, so it is called out.
 */
function describeFetchFailure(url: string, error: unknown): string {
  const failure = error instanceof Error ? error : new Error(String(error));
  const cause = failure.cause;
  const details: string[] = [];

  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;

    if (typeof code === "string") {
      details.push(code);
    }

    if (cause.message) {
      details.push(cause.message);
    }
  } else if (typeof cause === "string" && cause) {
    details.push(cause);
  }

  if (details.length === 0) {
    details.push(failure.message || String(error));
  }

  let isPlainHttp = false;

  try {
    const parsed = new URL(url);

    isPlainHttp = parsed.protocol === "http:" && !LOCAL_HTTP_HOSTS.has(parsed.hostname);
  } catch {
    isPlainHttp = false;
  }

  const hint = isPlainHttp
    ? " Rancher serves this API over HTTPS, so an http:// address will not answer it — use the https:// one."
    : "";

  return `Cannot reach ${url}: ${details.join(" ")}.${hint}`;
}

/**
 * Pulls Rancher's own explanation out of an error body. Rancher reports the real
 * reason (`message`) instead of relying on the bare status code, which for its
 * API layer is the same `401 must authenticate` for a good token, a bad token and
 * no token at all.
 */
function describeFailure(url: string, response: RancherResponse): string {
  const message = (response.json as { message?: string } | undefined)?.message;
  const detail = message ?? response.text.slice(0, 200).replace(/\s+/g, " ").trim();

  return `${response.status} ${response.statusText} for ${url}${detail ? `: ${detail}` : ""}`;
}

/**
 * Rancher answers a wrong password, an unknown user and a user owned by a
 * different auth provider with the same `401 authentication failed`, so no status
 * code can say *why* a login failed. Each provider's own answer is therefore kept
 * as a separate line, which lets the preferences page list them.
 */
export class RancherLoginError extends Error {
  readonly attempts: string[];

  constructor(headline: string, attempts: string[]) {
    super([headline, ...attempts].join(" "));
    this.name = "RancherLoginError";
    this.attempts = attempts;
  }
}

function isLocalProvider(provider: RancherAuthProvider): boolean {
  return provider.id === "local" || provider.type === "localProvider";
}

/**
 * Providers that accept a username and password, in the order they are tried.
 *
 * `local` goes first on purpose. A local account then still needs exactly one
 * request, and a mistyped password is not offered to Active Directory first,
 * where every refusal counts toward the domain lockout policy. The directory
 * providers follow, and that fallthrough is what lets AD accounts sign in.
 */
function loginCandidates(available: RancherAuthProvider[]): RancherAuthProvider[] {
  const usable = available.filter((provider) => Boolean(provider.actions?.login));

  return [...usable.filter(isLocalProvider), ...usable.filter((provider) => !isLocalProvider(provider))];
}

/**
 * Rancher's "these credentials did not work for this provider" answers, for which
 * the next provider is still worth trying. Anything else — a proxy `502`, an
 * unreachable directory — is not a credential problem, so further attempts would
 * only add noise (and, against a directory, more lockout counters).
 */
function isCredentialRejection(status: number): boolean {
  return status === 401 || status === 403 || status === 422;
}

/**
 * Logs in with a username and password and returns a Rancher session token.
 *
 * The exchange must happen on the *public* API (`/v3-public/…`), which needs no
 * credentials. The authenticated `/v3/token` cannot bootstrap a session: it
 * rejects the very request that would create the credentials it demands.
 *
 * Which provider owns an account cannot be asked in advance — Rancher exposes no
 * unauthenticated lookup and refuses every rejected login identically — so each
 * enabled provider is offered the credentials until one accepts them.
 */
export async function login(rancherUrl: string, username: string, password: string, ca?: string[]): Promise<string> {
  const base = baseUrl(rancherUrl);
  const providersUrl = `${base}/v3-public/authProviders`;
  const providers = await call(providersUrl, {}, undefined, ca);

  if (!providers.ok) {
    throw new Error(
      `Cannot reach the Rancher public API: ${describeFailure(providersUrl, providers)}. ` +
        "Check the Rancher URL and network access.",
    );
  }

  const available = (providers.json as RancherAuthProviderCollection | undefined)?.data ?? [];
  const candidates = loginCandidates(available);

  if (candidates.length === 0) {
    throw new Error(
      available.length === 0
        ? "Rancher reported no auth providers, so username/password login is unavailable on this instance."
        : `None of the enabled Rancher auth providers (${available
            .map((provider) => provider.id)
            .join(", ")}) offers a login action.`,
    );
  }

  const attempts: string[] = [];
  const tried: string[] = [];

  for (const provider of candidates) {
    const loginUrl = absoluteUrl(provider.actions?.login ?? "", base);

    tried.push(provider.id);

    const response = await call(
      loginUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username,
          password,
          description: "Freelens Rancher kubeconfig sync",
        }),
      },
      undefined,
      ca,
    );

    if (response.ok) {
      const token = (response.json as RancherLoginResponse | undefined)?.token;

      if (token) {
        return token;
      }

      attempts.push(
        `${provider.id}: login was accepted but returned no token: ${response.text.slice(0, 200) || "(empty)"}`,
      );
      continue;
    }

    attempts.push(`${provider.id}: ${describeFailure(loginUrl, response)}`);

    if (!isCredentialRejection(response.status)) {
      break;
    }
  }

  const domain = candidates.find((provider) => provider.defaultLoginDomain)?.defaultLoginDomain;

  if (domain && !/[@\\]/.test(username)) {
    attempts.push(
      `Directory accounts are normally entered bare, because Rancher prepends "${domain}\\" itself. ` +
        `If this account exists in both the directory and Rancher's own database, enter "${domain}\\${username}" ` +
        `to reach the directory provider.`,
    );
  }

  throw new RancherLoginError(
    `Rancher rejected the credentials for user "${username}" (providers tried: ${tried.join(", ")}).`,
    attempts,
  );
}

/**
 * Lists the downstream clusters the user can reach.
 *
 * `listMembers=true` restricts the result to clusters where the caller holds a
 * role, which is precisely the set whose kubeconfigs are worth downloading. Only
 * downstream clusters are returned: Rancher's own management cluster (`local`) is
 * not something to add as a downstream kubeconfig, and generated cluster ids
 * always carry the `c-` prefix.
 */
export async function listClusters(rancherUrl: string, token: string, ca?: string[]): Promise<RancherCluster[]> {
  const url = `${baseUrl(rancherUrl)}/v3/clusters?listMembers=true`;
  const response = await call(url, {}, token, ca);

  if (!response.ok) {
    throw new Error(`Cannot list Rancher clusters: ${describeFailure(url, response)}`);
  }

  const collection = response.json as { data?: RancherCluster[] } | undefined;

  return (collection?.data ?? []).filter((cluster) => typeof cluster.id === "string" && cluster.id.startsWith("c-"));
}

/**
 * Finds the kubeconfig action href advertised on a cluster resource. Rancher
 * versions differ in the exact path behind it, so the href is taken verbatim
 * rather than reconstructed.
 */
function findKubeconfigAction(actions: Record<string, string> | undefined): string | undefined {
  if (!actions) {
    return undefined;
  }

  if (actions.generateKubeconfig) {
    return actions.generateKubeconfig;
  }

  for (const [name, href] of Object.entries(actions)) {
    if (`${name} ${href}`.toLowerCase().includes("kubeconfig")) {
      return href;
    }
  }

  return undefined;
}

/**
 * Generates the kubeconfig YAML for one downstream cluster.
 */
export async function generateKubeconfig(
  rancherUrl: string,
  token: string,
  clusterId: string,
  ca?: string[],
): Promise<string> {
  const base = baseUrl(rancherUrl);
  const encodedId = encodeURIComponent(clusterId);
  const clusterUrl = `${base}/v3/clusters/${encodedId}`;
  const clusterResponse = await call(clusterUrl, {}, token, ca);

  if (!clusterResponse.ok) {
    throw new Error(`Cannot read cluster ${clusterId}: ${describeFailure(clusterUrl, clusterResponse)}`);
  }

  const cluster = clusterResponse.json as RancherClusterResource | undefined;
  const actionHref = findKubeconfigAction(cluster?.actions);
  const actionUrl = actionHref ? absoluteUrl(actionHref, base) : `${clusterUrl}?action=generateKubeconfig`;
  const response = await call(
    actionUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    },
    token,
    ca,
  );

  if (!response.ok) {
    throw new Error(`Cannot generate a kubeconfig for ${clusterId}: ${describeFailure(actionUrl, response)}`);
  }

  const body = response.json as RancherKubeconfigResponse | undefined;
  const yaml = body?.config ?? body?.kubeConfig ?? body?.kubeconfig;

  if (typeof yaml === "string" && yaml.trim()) {
    return yaml;
  }

  // Some endpoints hand back bare YAML instead of the JSON wrapper.
  if (response.text.trimStart().startsWith("apiVersion")) {
    return response.text.trim();
  }

  throw new Error(
    `Rancher returned no kubeconfig for ${clusterId}. Response: ${response.text.slice(0, 200) || "(empty)"}`,
  );
}
