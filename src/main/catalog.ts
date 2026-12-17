/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { createHash } from "node:crypto";
import { Common } from "@freelensapp/extensions";
import { clusterDisplayName, clusterUidSeed, labelValue, rancherHost } from "../common/rancher-server";

import type { RancherServer } from "../common/rancher-server";
import type { RancherCluster } from "./rancher-api";

/**
 * The catalog uid for one downstream cluster: the server-namespaced seed, hashed.
 *
 * Freelens treats this uid as the cluster's identity everywhere — in the id of the
 * cluster window, in the records it writes to its own cluster store, and in the
 * names of the per-cluster files it creates under `proxy-kubeconfigs/`. Locally
 * added clusters get a 32-character hex id from Freelens itself, while the raw
 * Rancher seed carries the instance host name with its dots, and a cluster id is
 * truncated at its last dot wherever Freelens derives a file name from it. A frame
 * that cannot resolve its cluster id renders an empty page, so the identity is
 * hashed to the shape the host already uses instead of being passed through.
 *
 * Nothing human is lost: the readable name stays in `metadata.name` and the origin
 * in the labels, which together still say `prod @ rancher.example.com`.
 */
export function clusterUid(serverId: string, clusterId: string): string {
  return createHash("md5").update(clusterUidSeed(serverId, clusterId)).digest("hex");
}

/**
 * Builds the Freelens catalog entity for one downstream cluster of one Rancher.
 *
 * Kept apart from the sync so the identity rules are testable on their own. They
 * are the part that multi-Rancher support can get wrong: cluster ids are unique
 * only inside a single Rancher, so both the uid and the kubeconfig file name have
 * to be namespaced by server, or a second instance would overwrite the first's
 * clusters.
 */
export function buildClusterEntity(
  server: RancherServer,
  cluster: RancherCluster,
  kubeconfigPath: string,
  contextName: string,
): Common.Catalog.KubernetesCluster {
  const host = rancherHost(server.url);
  const label = cluster.name || cluster.id;

  return new Common.Catalog.KubernetesCluster({
    metadata: {
      uid: clusterUid(server.id, cluster.id),
      name: clusterDisplayName(label, host),
      source: "rancher",
      // These are Kubernetes label values, so the host goes in rather than the
      // URL: a value may not contain the `:` or `/` of `https://…`, and each one
      // is run through `labelValue` so a long host is shortened instead of
      // making the whole entity invalid.
      labels: {
        provider: "rancher",
        clusterId: labelValue(cluster.id),
        serverId: labelValue(server.id),
        rancherHost: labelValue(host),
      },
    },
    status: { phase: "active" },
    spec: {
      kubeconfigPath,
      kubeconfigContext: contextName,
    },
  });
}
