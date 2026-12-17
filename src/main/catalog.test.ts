/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { describe, expect, it } from "vitest";
import { kubeconfigFileName } from "../common/rancher-server";
import { buildClusterEntity, clusterUid } from "./catalog";

import type { RancherServer } from "../common/rancher-server";

/** Shape of a Kubernetes label value, from the API validation. */
const LABEL_VALUE = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;

const first: RancherServer = {
  id: "rancher-a.example.com-1111",
  url: "https://rancher-a.example.com",
  username: "ily",
};

const second: RancherServer = {
  id: "rancher-b.example.com-2222",
  url: "https://rancher-b.example.com",
  username: "ily",
};

function entityFor(server: RancherServer, cluster = { id: "c-7fvlw", name: "internal-dev-platform-test-main" }) {
  return buildClusterEntity(
    server,
    cluster,
    `/extension/${kubeconfigFileName(server.id, cluster.name)}.kubeconfig`,
    "c-7fvlw",
  );
}

describe("buildClusterEntity", () => {
  it("hashes the uid to the id shape Freelens uses for its own clusters", () => {
    // Freelens uses the uid as a cluster's identity in window URLs, in its cluster
    // store and in file names it derives by truncating at the last dot, so the host
    // name of a Rancher must not appear in it. See `clusterUid`.
    const uid = entityFor(first).metadata.uid;

    expect(uid).toMatch(/^[a-f0-9]{32}$/);
    expect(uid).toBe(clusterUid(first.id, "c-7fvlw"));
    expect(clusterUid(first.id, "c-7fvlw")).toBe(clusterUid(first.id, "c-7fvlw"));
  });

  it("namespaces the uid by server, so a second Rancher cannot overwrite the first", () => {
    // Cluster ids come from Rancher and are unique only inside one instance, so
    // two Ranchers can hand out the same one. Without the prefix the catalog
    // would treat them as the same entity and drop one.
    const a = entityFor(first);
    const b = entityFor(second);

    expect(a.metadata.uid).not.toBe(b.metadata.uid);
    expect(clusterUid(first.id, "c-7fvlw")).not.toBe(clusterUid(second.id, "c-7fvlw"));
  });

  it("keeps two clusters of one Rancher apart", () => {
    expect(clusterUid(first.id, "c-7fvlw")).not.toBe(clusterUid(first.id, "c-7fvlx"));
  });

  it("namespaces the kubeconfig file for the same reason", () => {
    const a = entityFor(first);
    const b = entityFor(second);

    expect(a.spec.kubeconfigPath).not.toBe(b.spec.kubeconfigPath);
  });

  it("names the cluster after the cluster and the Rancher it came from", () => {
    // Freelens shows the name alone, so two `prod` clusters must read apart.
    expect(entityFor(first).metadata.name).toBe("internal-dev-platform-test-main @ rancher-a.example.com");
    expect(entityFor(second).metadata.name).toContain("rancher-b.example.com");
  });

  it("labels the entity so its origin is recoverable", () => {
    const labels = entityFor(first).metadata.labels ?? {};

    expect(labels.provider).toBe("rancher");
    expect(labels.clusterId).toBe("c-7fvlw");
    expect(labels.serverId).toBe(first.id);
    expect(labels.rancherHost).toBe("rancher-a.example.com");
  });

  it("keeps every label value valid, since the host goes in rather than the URL", () => {
    // `https://host/` would carry a `:` and `/`, which a label value forbids.
    const labels = entityFor(first).metadata.labels ?? {};

    for (const [key, value] of Object.entries(labels)) {
      const text = value ?? "";

      expect(text, key).not.toBe("");
      expect(text, key).toMatch(LABEL_VALUE);
      expect(text.length, key).toBeLessThanOrEqual(63);
    }
  });

  it("shortens a host too long for a label value instead of producing an invalid one", () => {
    const longHost = `${"a".repeat(70)}.example.com`;
    const labels = entityFor({ id: "long-3333", url: `https://${longHost}`, username: "ily" }).metadata.labels ?? {};

    expect((labels.rancherHost ?? "").length).toBeLessThanOrEqual(63);
    expect(labels.rancherHost ?? "").toMatch(LABEL_VALUE);
    // The row and the file name keep the full host; only the label is shortened.
    expect(entityFor({ id: "long-3333", url: `https://${longHost}`, username: "ily" }).metadata.name).toContain(
      longHost,
    );
  });

  it("falls back to the cluster id when Rancher gives no name", () => {
    const entity = entityFor(first, { id: "c-9z8y7x", name: "" });

    expect(entity.metadata.name).toBe("c-9z8y7x @ rancher-a.example.com");
  });

  it("points at the kubeconfig file and context it was given", () => {
    const entity = entityFor(first);

    expect(entity.spec.kubeconfigPath).toBe(
      `/extension/${kubeconfigFileName(first.id, "internal-dev-platform-test-main")}.kubeconfig`,
    );
    expect(entity.spec.kubeconfigContext).toBe("c-7fvlw");
    expect(entity.status.phase).toBe("active");
  });
});
