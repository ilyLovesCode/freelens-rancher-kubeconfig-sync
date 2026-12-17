/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneKubeconfigs, writeKubeconfig } from "./kubeconfig";

let folder = "";

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "rancher-kubeconfigs-"));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** Writes one kubeconfig of `serverId` for `clusterName` and returns its path. */
async function put(serverId: string, clusterName: string): Promise<string> {
  return writeKubeconfig(folder, `${serverId}--${clusterName}`, "apiVersion: v1\n");
}

describe("pruneKubeconfigs", () => {
  it("removes a file of this server that the sync no longer publishes", async () => {
    const gone = await put("rancher-a-1111", "retired");

    const removed = await pruneKubeconfigs(folder, "rancher-a-1111--", []);

    expect(removed).toEqual([gone]);
    await expect(access(gone)).rejects.toThrow();
  });

  it("keeps the files the sync just wrote", async () => {
    const kept = await put("rancher-a-1111", "prod");

    const removed = await pruneKubeconfigs(folder, "rancher-a-1111--", [kept]);

    expect(removed).toEqual([]);
    expect(kept.endsWith("rancher-a-1111--prod.kubeconfig")).toBe(true);
  });

  it("never touches another server's files", async () => {
    // A sync of one Rancher runs while another may be unreachable, so the files the
    // other one needs have to survive it.
    const other = await put("rancher-b-2222", "prod");

    const removed = await pruneKubeconfigs(folder, "rancher-a-1111--", []);

    expect(removed).toEqual([]);
    expect(other.includes("rancher-b-2222")).toBe(true);
  });

  it("leaves foreign files in the folder alone", async () => {
    const dir = join(folder, "kubeconfigs");

    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "notes.txt"), "keep me");

    const removed = await pruneKubeconfigs(folder, "rancher-a-1111--", []);

    expect(removed).toEqual([]);
  });

  it("says nothing when nothing has been written yet", async () => {
    await expect(pruneKubeconfigs(folder, "rancher-a-1111--", [])).resolves.toEqual([]);
  });
});
