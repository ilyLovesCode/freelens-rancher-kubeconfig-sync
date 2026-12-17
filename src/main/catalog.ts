/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { Common } from "@freelensapp/extensions";
import { clusterDisplayName, clusterUid, labelValue, rancherHost } from "../common/rancher-server";

import type { RancherServer } from "../common/rancher-server";
import type { RancherCluster } from "./rancher-api";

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
