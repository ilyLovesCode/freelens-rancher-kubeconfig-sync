/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { describe, expect, it } from "vitest";
import {
  clusterDisplayName,
  clusterUidSeed,
  createServerId,
  formatLastSync,
  kubeconfigFileName,
  normalizeRancherUrl,
  passwordCredentialKey,
  rancherHost,
  safeFileNamePart,
  validateRancherUrl,
} from "./rancher-server";

describe("normalizeRancherUrl", () => {
  it("trims the value and drops trailing slashes", () => {
    expect(normalizeRancherUrl("  https://rancher.example.com/  ")).toBe("https://rancher.example.com");
    expect(normalizeRancherUrl("https://rancher.example.com///")).toBe("https://rancher.example.com");
  });
});

describe("validateRancherUrl", () => {
  it("accepts https and http endpoints, with or without a trailing slash", () => {
    expect(validateRancherUrl("https://rancher-idp.tools.example.ru")).toBeUndefined();
    expect(validateRancherUrl("http://localhost:8080/")).toBeUndefined();
  });

  it("rejects an empty value and something that is not a URL", () => {
    expect(validateRancherUrl("   ")).toMatch(/required/i);
    expect(validateRancherUrl("rancher-idp")).toMatch(/not a valid URL/);
  });

  it("rejects a scheme that cannot carry the API", () => {
    expect(validateRancherUrl("ftp://rancher.example.com")).toMatch(/https:\/\/|must start/i);
  });
});

describe("rancherHost", () => {
  it("takes the host out of a full URL", () => {
    expect(rancherHost("https://rancher-idp.tools.example.ru")).toBe("rancher-idp.tools.example.ru");
    expect(rancherHost("https://rancher.example.com:8443/")).toBe("rancher.example.com");
  });

  it("still labels a half-typed URL while the user is entering it", () => {
    expect(rancherHost("rancher-idp")).toBe("rancher-idp");
  });
});

describe("createServerId", () => {
  it("starts with the host so file names and catalog entries stay recognisable", () => {
    const id = createServerId("https://rancher-idp.tools.example.ru", () => 0.5);

    expect(id.startsWith("rancher-idp.tools.example.ru-")).toBe(true);
    expect(id).toMatch(/^[a-zA-Z0-9._-]+$/);
  });

  it("is stable for a given random draw, so a row's identity does not drift", () => {
    expect(createServerId("https://a.example.com", () => 0.25)).toBe(
      createServerId("https://a.example.com", () => 0.25),
    );
  });

  it("separates two accounts on the same Rancher", () => {
    // The same instance configured twice must not share a password or a file name.
    const first = createServerId("https://a.example.com", () => 0.1);
    const second = createServerId("https://a.example.com", () => 0.9);

    expect(first).not.toBe(second);
  });

  it("survives a value that is not file-name friendly", () => {
    expect(createServerId("rancher.example.com/admin", () => 0.5)).toMatch(/^[a-zA-Z0-9._-]+$/);
  });

  it("stays short enough for a credential key even for a very long host", () => {
    const id = createServerId(`https://${"long".repeat(40)}.example.com`, () => 0.5);

    expect(passwordCredentialKey(id).length).toBeLessThanOrEqual(128);
  });
});

describe("passwordCredentialKey", () => {
  // The host rejects a key outside `A-Z a-z 0-9 . _ -` of at most 128 characters,
  // and an earlier build used `rancher:<id>:password`, whose colons made saving a
  // password throw. These are the rules that key has to keep.
  const CREDENTIAL_KEY = /^[A-Za-z0-9._-]{1,128}$/;

  it("stays inside the characters and length the secret store accepts", () => {
    expect(passwordCredentialKey("rancher-idp.tools.example.ru-2b4r0")).toMatch(CREDENTIAL_KEY);
  });

  it("carries no separator the host would reject", () => {
    expect(passwordCredentialKey("some id/somewhere")).toMatch(CREDENTIAL_KEY);
  });

  it("keeps two servers apart, including after a long id is shortened", () => {
    const long = "h".repeat(200);

    expect(passwordCredentialKey("a-1111")).not.toBe(passwordCredentialKey("a-2222"));
    expect(passwordCredentialKey(`${long}-aaaa`)).toMatch(CREDENTIAL_KEY);
    expect(passwordCredentialKey(`${long}-aaaa`)).not.toBe(passwordCredentialKey(`${long}-bbbb`));
  });
});

describe("safeFileNamePart", () => {
  it("replaces characters a file name and a label value cannot hold", () => {
    // A run of forbidden characters becomes one separator, so `://` does not
    // leave `---` in the middle of every file name.
    expect(safeFileNamePart("https://rancher.example.com/x")).toBe("https-rancher.example.com-x");
    expect(safeFileNamePart("   ")).toBe("rancher");
  });
});

describe("namespacing across Ranchers", () => {
  const prod = { id: "rancher-a-1111", url: "https://a.example.com", username: "ily" };
  const staging = { id: "rancher-b-2222", url: "https://b.example.com", username: "ily" };

  it("keeps uids apart when both Ranchers use the same cluster id", () => {
    // Rancher generates cluster ids, so two instances are free to hand out one
    // that looks alike; without the prefix the second would overwrite the first.
    expect(clusterUidSeed(prod.id, "c-7fvlw")).not.toBe(clusterUidSeed(staging.id, "c-7fvlw"));
  });

  it("keeps kubeconfig files apart when both Ranchers name a cluster alike", () => {
    const first = kubeconfigFileName(prod.id, "main");
    const second = kubeconfigFileName(staging.id, "main");

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[a-zA-Z0-9._-]+$/);
  });

  it("shows which Rancher a cluster came from", () => {
    expect(clusterDisplayName("internal-dev-platform-test-main", "rancher-idp.tools.example.ru")).toBe(
      "internal-dev-platform-test-main @ rancher-idp.tools.example.ru",
    );
  });
});

describe("formatLastSync", () => {
  it("says so when a Rancher has never been synced", () => {
    expect(formatLastSync(undefined)).toBe("never synced");
  });

  it("does not print a timestamp it cannot read", () => {
    expect(formatLastSync("not a date")).toBe("unknown date");
  });

  it("labels a readable timestamp", () => {
    expect(formatLastSync("2026-12-17T10:00:00.000Z")).toMatch(/^synced /);
  });
});
