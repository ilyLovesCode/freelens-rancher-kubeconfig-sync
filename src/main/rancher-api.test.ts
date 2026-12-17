/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { Main } from "@freelensapp/extensions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateKubeconfig, listClusters, login, RancherLoginError } from "./rancher-api";

const RANCHER = "https://rancher.example.com";
const fetchMock = vi.mocked(Main.Util.fetch);

/**
 * Responses are transcribed from a live Rancher so the tests pin the contract
 * rather than an imagined one.
 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function rancherError(message: string, status = 401): Response {
  return jsonResponse({ type: "error", status: String(status), message }, status);
}

/** Rancher's real directory refusal, transcribed from a live server. */
function unauthorized(): Response {
  return jsonResponse(
    { type: "error", status: "401", code: "Unauthorized", message: "authentication failed", baseType: "error" },
    401,
  );
}

function acceptedAs(providerId: string, token: string): Response {
  return jsonResponse({ type: "token", id: token.split(":")[0], token, userId: `${providerId}://u-1abc2` });
}

/**
 * Routes a request by matcher so a test can describe only the endpoints it cares
 * about, in the order Rancher is actually called.
 */
function route(handlers: Array<{ match: RegExp; respond: (url: string, init?: RequestInit) => Response }>): void {
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    const handler = handlers.find((candidate) => candidate.match.test(url));

    if (!handler) {
      throw new Error(`Unexpected request to ${url}`);
    }

    return Promise.resolve(handler.respond(url, init));
  });
}

function requestAt(url: RegExp): { url: string; init?: RequestInit } {
  const call = fetchMock.mock.calls.find(([input]) => url.test(String(input)));

  if (!call) {
    throw new Error(`No request matched ${url}`);
  }

  return { url: String(call[0]), init: call[1] };
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe("login", () => {
  const providers = {
    data: [
      {
        id: "activedirectory",
        defaultLoginDomain: "MAIN",
        actions: { login: `${RANCHER}/v3-public/activeDirectoryProviders/activedirectory?action=login` },
      },
      { id: "local", actions: { login: `${RANCHER}/v3-public/localProviders/local?action=login` } },
    ],
  };

  it("uses the local provider's advertised login action and returns its token", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      {
        match: /localProviders\/local\?action=login$/,
        respond: () =>
          jsonResponse({ type: "token", id: "token-8xnwk", token: "token-8xnwk:secret-value", ttl: 57600000 }),
      },
    ]);

    await expect(login(RANCHER, "test", "hunter2")).resolves.toBe("token-8xnwk:secret-value");

    const loginRequest = requestAt(/localProviders\/local\?action=login$/);

    // The domain provider is listed first by Rancher; the local one must win.
    expect(loginRequest.url).toContain("localProviders");
    expect(loginRequest.init?.method).toBe("POST");
    expect(JSON.parse(String(loginRequest.init?.body))).toMatchObject({ username: "test", password: "hunter2" });
  });

  it("does not offer a working local password to the directory", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      { match: /localProviders/, respond: () => acceptedAs("local", "token-8xnwk:secret") },
    ]);

    await login(RANCHER, "test", "hunter2");

    // One login attempt means no needless directory bind, which a domain lockout
    // policy would otherwise count.
    expect(fetchMock.mock.calls.filter(([input]) => /action=login/.test(String(input)))).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([input]) => /activeDirectoryProviders/.test(String(input)))).toBe(false);
  });

  it("falls through to Active Directory when the local provider refuses an AD account", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      { match: /localProviders/, respond: () => unauthorized() },
      { match: /activeDirectoryProviders/, respond: () => acceptedAs("activedirectory", "token-4m2xq:ad-secret") },
    ]);

    await expect(login(RANCHER, "ily", "ad-password")).resolves.toBe("token-4m2xq:ad-secret");

    const adRequest = requestAt(/activeDirectoryProviders\/activedirectory\?action=login$/);

    // Rancher prepends its configured defaultLoginDomain itself, so the name is
    // forwarded exactly as the user typed it.
    expect(JSON.parse(String(adRequest.init?.body))).toMatchObject({ username: "ily", password: "ad-password" });
  });

  it("forwards a domain-qualified username to the directory provider", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      { match: /localProviders/, respond: () => unauthorized() },
      { match: /activeDirectoryProviders/, respond: () => acceptedAs("activedirectory", "token-4m2xq:ad-secret") },
    ]);

    await expect(login(RANCHER, "MAIN\\ily", "ad-password")).resolves.toBe("token-4m2xq:ad-secret");

    expect(JSON.parse(String(requestAt(/activeDirectoryProviders/).init?.body)).username).toBe("MAIN\\ily");
  });

  it("reports each provider that refused the credentials", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      { match: /action=login/, respond: () => unauthorized() },
    ]);

    const error = await login(RANCHER, "ily", "wrong").catch((thrown) => thrown);

    expect(error).toBeInstanceOf(RancherLoginError);

    const attempts = (error as RancherLoginError).attempts;

    // One line per provider, in the order they were offered the credentials.
    expect(attempts.slice(0, 2).map((attempt) => attempt.split(":")[0])).toEqual(["local", "activedirectory"]);
    // Rancher's own wording is surfaced verbatim; it is the only clue available.
    expect((error as Error).message).toContain("authentication failed");
    expect((error as Error).message).toContain("providers tried: local, activedirectory");
    expect(attempts.at(-1)).toContain("MAIN\\ily");
  });

  it("stops at a fault that is not a credential problem", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      {
        match: /localProviders/,
        respond: () => new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
      },
      { match: /activeDirectoryProviders/, respond: () => acceptedAs("activedirectory", "token-x:y") },
    ]);

    await expect(login(RANCHER, "ily", "hunter2")).rejects.toThrow(/502 Bad Gateway/);

    // A broken proxy or directory is not a wrong password, so no further attempts.
    expect(fetchMock.mock.calls.some(([input]) => /activeDirectoryProviders/.test(String(input)))).toBe(false);
  });

  it("suggests a domain when the chosen provider requires one", async () => {
    route([
      {
        match: /\/v3-public\/authProviders$/,
        respond: () => jsonResponse({ data: [providers.data[0]] }),
      },
      {
        match: /activeDirectoryProviders/,
        respond: () => rancherError("Unauthorized 401: must authenticate"),
      },
    ]);

    await expect(login(RANCHER, "test", "wrong")).rejects.toThrow("MAIN\\test");
  });

  it("says so when the instance offers no provider at all", async () => {
    route([{ match: /\/v3-public\/authProviders$/, respond: () => jsonResponse({ data: [] }) }]);

    await expect(login(RANCHER, "test", "hunter2")).rejects.toThrow(/no auth providers/i);
  });

  it("does not attempt the authenticated token endpoint, which cannot bootstrap a session", async () => {
    route([
      { match: /\/v3-public\/authProviders$/, respond: () => jsonResponse(providers) },
      { match: /localProviders/, respond: () => jsonResponse({ token: "token-1:s" }) },
    ]);

    await login(RANCHER, "test", "hunter2");

    const requested = fetchMock.mock.calls.map(([input]) => String(input));

    expect(requested.some((url) => /\/v3\/token/.test(url))).toBe(false);
  });
});

describe("listClusters", () => {
  it("keeps only downstream clusters and authenticates with the bearer token", async () => {
    route([
      {
        match: /\/v3\/clusters\?listMembers=true$/,
        respond: () =>
          jsonResponse({
            data: [
              { id: "local", name: "local" },
              { id: "c-7fvlw", name: "internal-dev-platform-test-main", state: "active" },
              { id: "c-7x96b", name: "another", state: "active" },
            ],
          }),
      },
    ]);

    const clusters = await listClusters(RANCHER, "token-8xnwk:secret-value");

    expect(clusters.map((cluster) => cluster.id)).toEqual(["c-7fvlw", "c-7x96b"]);
    expect(requestAt(/\/v3\/clusters/).init?.headers).toMatchObject({
      Authorization: "Bearer token-8xnwk:secret-value",
    });
  });

  it("surfaces Rancher's own reason for refusing the listing", async () => {
    route([
      {
        match: /\/v3\/clusters/,
        respond: () => rancherError("Unauthorized 401: must authenticate"),
      },
    ]);

    await expect(listClusters(RANCHER, "bad:bad")).rejects.toThrow("must authenticate");
  });
});

describe("generateKubeconfig", () => {
  const clusterWithAction = {
    id: "c-7fvlw",
    actions: {
      exportYaml: `${RANCHER}/v3/clusters/c-7fvlw?action=exportYaml`,
      generateKubeconfig: `${RANCHER}/v3/clusters/c-7fvlw?action=generateKubeconfig`,
      importYaml: `${RANCHER}/v3/clusters/c-7fvlw?action=importYaml`,
    },
  };

  it("posts to the advertised action href and returns the config field", async () => {
    route([
      {
        match: /\/v3\/clusters\/c-7fvlw(\?|$)/,
        respond: (url) =>
          url.includes("action=generateKubeconfig")
            ? jsonResponse({
                type: "generateKubeconfigOutput",
                baseType: "generateKubeconfigOutput",
                config: "apiVersion: v1\nkind: Config\n",
              })
            : jsonResponse(clusterWithAction),
      },
    ]);

    await expect(generateKubeconfig(RANCHER, "token-8xnwk:secret-value", "c-7fvlw")).resolves.toBe(
      "apiVersion: v1\nkind: Config\n",
    );

    expect(requestAt(/action=generateKubeconfig$/).init?.method).toBe("POST");
  });

  it("also accepts the older kubeConfig spelling", async () => {
    route([
      {
        match: /\/v3\/clusters\/c-7fvlw(\?|$)/,
        respond: (url) =>
          url.includes("action=generateKubeconfig")
            ? jsonResponse({ kubeConfig: "apiVersion: v1" })
            : jsonResponse(clusterWithAction),
      },
    ]);

    await expect(generateKubeconfig(RANCHER, "t:s", "c-7fvlw")).resolves.toBe("apiVersion: v1");
  });

  it("accepts a bare YAML body", async () => {
    route([
      {
        match: /\/v3\/clusters\/c-7fvlw(\?|$)/,
        respond: (url) =>
          url.includes("action=generateKubeconfig")
            ? new Response("apiVersion: v1\nkind: Config", { status: 200 })
            : jsonResponse(clusterWithAction),
      },
    ]);

    await expect(generateKubeconfig(RANCHER, "t:s", "c-7fvlw")).resolves.toContain("kind: Config");
  });

  it("reconstructs the action href when the resource advertises none", async () => {
    route([
      {
        match: /\/v3\/clusters\/c-7fvlw(\?|$)/,
        respond: (url) =>
          url.includes("action=generateKubeconfig")
            ? jsonResponse({ config: "apiVersion: v1" })
            : jsonResponse({ id: "c-7fvlw", actions: {} }),
      },
    ]);

    await expect(generateKubeconfig(RANCHER, "t:s", "c-7fvlw")).resolves.toBe("apiVersion: v1");
    expect(requestAt(/action=generateKubeconfig$/).url).toBe(
      `${RANCHER}/v3/clusters/c-7fvlw?action=generateKubeconfig`,
    );
  });

  it("reports an empty response instead of returning nothing", async () => {
    route([
      {
        match: /\/v3\/clusters\/c-7fvlw(\?|$)/,
        respond: (url) =>
          url.includes("action=generateKubeconfig") ? jsonResponse({}) : jsonResponse(clusterWithAction),
      },
    ]);

    await expect(generateKubeconfig(RANCHER, "t:s", "c-7fvlw")).rejects.toThrow(/no kubeconfig for c-7fvlw/i);
  });
});

describe("a request that never reaches Rancher", () => {
  /** What undici rejects with when the connection itself fails. */
  function connectionFailure(code: string, message: string): TypeError {
    return new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
  }

  it("says why, instead of the bare `fetch failed`", async () => {
    fetchMock.mockRejectedValue(connectionFailure("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:80"));

    await expect(listClusters(RANCHER, "t:s")).rejects.toThrow(/ECONNREFUSED/);
    await expect(listClusters(RANCHER, "t:s")).rejects.toThrow(/https:\/\/rancher\.example\.com/);
  });

  it("does not suggest HTTPS where plain HTTP is reasonable", async () => {
    fetchMock.mockRejectedValue(connectionFailure("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:8080"));

    await expect(listClusters("http://localhost:8080", "t:s")).rejects.toThrow(/Cannot reach/);
    await expect(listClusters("http://localhost:8080", "t:s")).rejects.toThrow(/ECONNREFUSED/);

    const message = await listClusters("http://localhost:8080", "t:s").catch((error: Error) => error.message);

    expect(message).not.toMatch(/HTTPS/);
  });

  it("points at https when an http address for a real host does not answer", async () => {
    // The failure this is written for: a row saved as `http://rancher.example`,
    // which times out because Rancher only serves the API over TLS.
    fetchMock.mockRejectedValue(connectionFailure("ETIMEDOUT", "connect ETIMEDOUT 10.0.0.1:80"));

    await expect(listClusters("http://rancher.example.com", "t:s")).rejects.toThrow(/ETIMEDOUT/);
    await expect(listClusters("http://rancher.example.com", "t:s")).rejects.toThrow(/HTTPS/);
  });

  it("keeps a reason it cannot classify readable", async () => {
    fetchMock.mockRejectedValue(new Error("boom"));

    await expect(listClusters(RANCHER, "t:s")).rejects.toThrow(/Cannot reach.*boom/);
  });
});
