/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { Common, Main } from "@freelensapp/extensions";
import { observable, reaction } from "mobx";
import {
  createServerId,
  kubeconfigFileName,
  normalizeRancherUrl,
  rancherHost,
  safeFileNamePart,
} from "../common/rancher-server";
import { RancherStore } from "../common/store";
import { caList, loadCaBundle } from "./ca";
import { buildClusterEntity } from "./catalog";
import { getCurrentContext, pruneKubeconfigs, writeKubeconfig } from "./kubeconfig";
import { generateKubeconfig, listClusters, login, RancherLoginError } from "./rancher-api";

import type { IReactionDisposer } from "mobx";

import type { RancherServer } from "../common/rancher-server";
import type { RancherSyncResult } from "../common/sync";
import type { RancherCluster } from "./rancher-api";

// IpcMain is a Singleton exposed in the .d.ts as an abstract class, but the host
// instantiates it concretely — use its static createInstance() to obtain the
// shared instance (calling `new` directly trips the Singleton guard).
const IpcMain = Main.Ipc as unknown as {
  createInstance(extension: Main.LensExtension): {
    handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void;
  };
};

/**
 * Registers every Rancher cluster the user can reach as a Freelens Kubernetes
 * cluster through one catalog source, and refreshes them on demand via IPC —
 * either all configured Ranchers at once or a single one.
 */
export default class RancherMain extends Main.LensExtension {
  readonly store: RancherStore = RancherStore.getInstanceOrCreate();
  readonly clusters = observable.array<Common.Catalog.KubernetesCluster>([], { deep: false });
  /**
   * The last entities built for each server, kept so that syncing one Rancher
   * neither refetches nor drops what another Rancher contributed.
   */
  private readonly entities = new Map<string, Common.Catalog.KubernetesCluster[]>();
  private readonly inFlight = new Map<string, Promise<RancherSyncResult>>();
  private watchServers?: IReactionDisposer;

  async onActivate(): Promise<void> {
    await this.store.loadExtension(this);
    await this.migrateSingleServerSetup();

    this.addCatalogSource("rancher-clusters", this.clusters);

    // A server removed on the preferences page takes its clusters out of the
    // catalog at once; without this the entries would linger until the next sync.
    this.watchServers = reaction(
      () => this.store.servers.map((server) => server.id).join(","),
      () => this.rebuildCatalog(),
    );

    const ipc = IpcMain.createInstance(this);

    ipc.handle("rancher-sync-all", () => this.syncAll());
    ipc.handle("rancher-sync-server", (_event, server) => this.syncServer(server as RancherServer));

    await this.syncAll();
  }

  onDeactivate(): void {
    this.watchServers?.();
    this.removeCatalogSource("rancher-clusters");
  }

  /**
   * Refreshes every configured Rancher. One unreachable instance must not cost the
   * user the others, so each sync reports its own failures and they are joined at
   * the end, prefixed by the host they belong to.
   */
  async syncAll(): Promise<RancherSyncResult> {
    const { servers } = this.store;

    if (servers.length === 0) {
      return { count: 0, errors: ["Add a Rancher instance first."] };
    }

    const outcomes = await Promise.all(
      servers.map(async (server) => ({ server, result: await this.syncServer(server) })),
    );

    return {
      count: outcomes.reduce((total, { result }) => total + result.count, 0),
      errors: outcomes.flatMap(({ server, result }) =>
        result.errors.map((error) => `${rancherHost(server.url)}: ${error}`),
      ),
    };
  }

  /**
   * Concurrent requests for one server share the run already in progress.
   *
   * The caller passes the record it has. For a server that was added a moment ago
   * that can be the only copy available: this store is shared with the renderer
   * asynchronously, so the preferences page may ask for a sync before the new row
   * has arrived here. The stored record wins whenever it exists.
   */
  syncServer(requested: RancherServer): Promise<RancherSyncResult> {
    const running = this.inFlight.get(requested.id);

    if (running) {
      return running;
    }

    const promise = this._syncServer(this.store.findServer(requested.id) ?? requested).finally(() => {
      this.inFlight.delete(requested.id);
    });

    this.inFlight.set(requested.id, promise);

    return promise;
  }

  private async _syncServer(server: RancherServer): Promise<RancherSyncResult> {
    const serverId = server.id;
    const url = normalizeRancherUrl(server.url);

    if (!url) {
      return this.record(server, { count: this.registered(serverId), errors: ["This Rancher has no URL."] });
    }

    // A CA file is loaded before anything is fetched, so a bad path is reported as
    // itself rather than as a TLS failure against an unknown authority. The
    // certificates are added to Node's own roots, never swapped for them, so this
    // widens trust for one Rancher and relaxes verification for none.
    let ca: string[] | undefined;

    if (server.caFile?.trim()) {
      try {
        ca = caList(await loadCaBundle(server.caFile));
      } catch (error) {
        // As with a missing password, what is already registered keeps working: its
        // kubeconfig is used by Freelens, not by this request path.
        return this.record(server, {
          count: this.registered(serverId),
          errors: [error instanceof Error ? error.message : String(error)],
        });
      }
    }

    const password = await this.store.getPassword(serverId).catch(() => undefined);

    if (!password) {
      return this.record(server, {
        count: this.registered(serverId),
        errors: [`No password is stored for "${server.username || "this account"}". Enter it again.`],
      });
    }

    let token: string;
    let clusters: RancherCluster[];

    try {
      // A Rancher session token is short-lived, so one is minted per sync instead
      // of being cached; the kubeconfigs it mints carry their own long-lived token.
      token = await login(url, server.username, password, ca);
      clusters = await listClusters(url, token, ca);
    } catch (error) {
      // Reporting the reason through `errors` keeps it readable on the preferences
      // page, where a thrown error would arrive wrapped in an IPC message. What is
      // already registered stays: those kubeconfigs carry their own long-lived
      // token, so a failed login must not cut the user off from working clusters.
      const reasons =
        error instanceof RancherLoginError ? error.attempts : [error instanceof Error ? error.message : String(error)];

      return this.record(server, { count: this.registered(serverId), errors: reasons });
    }

    const fileFolder = await this.getExtensionFileFolder();
    const entities: Common.Catalog.KubernetesCluster[] = [];
    const errors: string[] = [];

    for (const cluster of clusters) {
      const label = cluster.name || cluster.id;

      try {
        const kubeconfigYaml = await generateKubeconfig(url, token, cluster.id, ca);
        const fileName = kubeconfigFileName(server.id, label);
        const kubeconfigPath = await writeKubeconfig(fileFolder, fileName, kubeconfigYaml);
        const contextName = getCurrentContext(kubeconfigYaml) || label;

        entities.push(buildClusterEntity(server, cluster, kubeconfigPath, contextName));
      } catch (error) {
        // Keep the clusters that did work; report the ones that did not.
        errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (clusters.length === 0) {
      errors.push("No downstream clusters are accessible to this Rancher account.");
    }

    this.entities.set(serverId, entities);
    this.rebuildCatalog();

    // Only a clean run may delete anything: with a cluster missing from this
    // server's list the files still on disk are the ones that keep working
    // clusters reachable, and a kubeconfig nobody is asking about is cheaper to
    // leave behind than a cluster the user cannot open.
    if (errors.length === 0) {
      const keep = entities.map((entity) => entity.spec.kubeconfigPath);

      try {
        await pruneKubeconfigs(fileFolder, `${safeFileNamePart(serverId)}--`, keep);
      } catch (error) {
        // Stale files are a hygiene problem, not a failed sync.
        Common.logger.warn("Could not remove stale Rancher kubeconfigs", error);
      }
    }

    return this.record(server, { count: entities.length, errors });
  }

  /** How many of this server's clusters are currently registered in Freelens. */
  private registered(serverId: string): number {
    return this.entities.get(serverId)?.length ?? 0;
  }

  /**
   * Writes the row the preferences page shows. A failed sync records the clusters
   * that remain usable rather than zero, because they really are still there.
   */
  private record(server: RancherServer, result: RancherSyncResult): RancherSyncResult {
    this.store.setStatus({
      serverId: server.id,
      count: result.count,
      lastSyncAt: new Date().toISOString(),
      errors: result.errors,
    });

    return result;
  }

  /**
   * The catalog is the union of every configured server's clusters. The store, not
   * the cached map, drives the loop, which is what makes a removed server's
   * clusters disappear along with it.
   */
  private rebuildCatalog(): void {
    const alive: Common.Catalog.KubernetesCluster[] = [];

    for (const server of this.store.servers) {
      alive.push(...(this.entities.get(server.id) ?? []));
    }

    for (const serverId of [...this.entities.keys()]) {
      if (!this.store.findServer(serverId)) {
        this.entities.delete(serverId);
      }
    }

    this.clusters.replace(alive);
  }

  /**
   * Earlier builds configured exactly one Rancher: the URL in the config, the
   * credentials under fixed keys. Carry that setup into the list at activation, so
   * upgrading to multi-Rancher does not look like a wiped configuration.
   */
  private async migrateSingleServerSetup(): Promise<void> {
    const legacyUrl = this.store.rancherUrl.trim();
    const legacyUsername = await this.store.getLegacyUsername().catch(() => undefined);
    const legacyPassword = await this.store.getLegacyPassword().catch(() => undefined);

    if (!legacyUrl && !legacyUsername && !legacyPassword) {
      return;
    }

    if (legacyUrl && this.store.servers.length === 0) {
      this.store.addServer({
        id: createServerId(legacyUrl),
        url: normalizeRancherUrl(legacyUrl),
        username: legacyUsername ?? "",
      });
    }

    // The password is copied before the old keys go away, and a failed copy leaves
    // them in place. A migration that deleted the password it could not store would
    // leave a row with a login and nothing to sync with, and no way back.
    if (legacyPassword) {
      const [migrated] = this.store.servers;

      if (!migrated) {
        return;
      }

      try {
        await this.store.setPassword(migrated.id, legacyPassword);
      } catch (error) {
        Common.logger.warn("Could not move the stored Rancher password to its server", error);

        return;
      }
    }

    await this.store.clearLegacyCredentials().catch(() => undefined);
    this.store.rancherUrl = "";
  }
}
