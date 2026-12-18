/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { caList, loadCaBundle } from "./ca";

/**
 * Framing is all `loadCaBundle` inspects; whether the bytes inside are a certificate
 * the operating system can parse is left to the TLS stack, which reports that far
 * better than a hand-written parser could.
 */
const PEM_ONE = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBhTCCASugAwIBAgIQIRi6zePL6mKjOipn+dNuaTAKBggqhkjOPQQDAjASMRAwDgYDVQQKEwdBY21lIENv",
  "-----END CERTIFICATE-----",
  "",
].join("\n");

const PEM_TWO = PEM_ONE.replace("-----BEGIN CERTIFICATE-----", "-----BEGIN CERTIFICATE-----\n# second\n");

let folder: string;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "rancher-ca-"));
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function fixture(name: string, contents: string | Buffer): Promise<string> {
  const path = join(folder, name);

  await writeFile(path, contents);

  return path;
}

describe("loadCaBundle", () => {
  it("reads a PEM file", async () => {
    const path = await fixture("root.pem", PEM_ONE);

    expect(await loadCaBundle(path)).toContain("-----BEGIN CERTIFICATE-----");
  });

  it("accepts a bundle holding a whole chain", async () => {
    const path = await fixture("chain.pem", `${PEM_ONE}\n${PEM_ONE}`);
    const pem = await loadCaBundle(path);

    expect(pem.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(2);
  });

  it("reports a missing file as a path problem", async () => {
    await expect(loadCaBundle(join(folder, "absent.pem"))).rejects.toThrow(/does not exist/);
  });

  it("rejects a blank path instead of reading the working directory", async () => {
    await expect(loadCaBundle("   ")).rejects.toThrow(/No certificate file/);
  });

  it("reports an empty file", async () => {
    const path = await fixture("empty.pem", "");

    await expect(loadCaBundle(path)).rejects.toThrow(/is empty/);
  });

  it("tells the user to convert a binary DER export", async () => {
    // A few bytes of a DER SEQUENCE header: no PEM framing anywhere.
    const path = await fixture("root.cer", Buffer.from([0x30, 0x82, 0x01, 0x22, 0x30, 0x0d, 0x06, 0x09]));

    await expect(loadCaBundle(path)).rejects.toThrow(/openssl x509 -inform der/);
  });

  it("rejects PEM framing with nothing parsable inside", async () => {
    const path = await fixture("broken.pem", "-----BEGIN CERTIFICATE-----\n\n-----END CERTIFICATE-----\n");

    await expect(loadCaBundle(path)).rejects.toThrow(/no parsable certificate/);
  });
});

describe("caList", () => {
  it("keeps the shipped roots and adds the file to them", async () => {
    const path = await fixture("extra.pem", PEM_TWO);
    const pem = await loadCaBundle(path);
    const list = caList(pem);

    // Extra trust, never a replacement: dropping the shipped roots would make every
    // publicly trusted certificate unverifiable for this one Rancher.
    expect(list.length).toBeGreaterThan(1);
    expect(list.at(-1)).toBe(pem);
    expect(list[0]).toContain("BEGIN CERTIFICATE");
  });
});
