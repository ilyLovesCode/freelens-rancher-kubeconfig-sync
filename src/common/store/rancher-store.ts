/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { Common } from "@freelensapp/extensions";
import { observable, toJS } from "mobx";
import { passwordCredentialKey } from "../rancher-server";

import type { RancherServer, RancherServerStatus } from "../rancher-server";

export interface RancherStoreModel {
  /** Legacy single-instance URL, kept only so an existing setup can be migrated. */
  rancherUrl: string;
  servers: RancherServer[];
  statuses: RancherServerStatus[];
}

/** Credential keys of the single-instance build, read once by the migration. */
const LEGACY_USERNAME_KEY = "rancher-username";
const LEGACY_PASSWORD_KEY = "rancher-password";

/**
 * Persists every configured Rancher and the outcome of its last sync.
 *
 * The URL and the login live in the extension's config JSON, while each password
 * stays encrypted at rest in the OS secret store, one entry per server id. Both
 * processes reach the same credentials, so the preferences page can edit them and
 * the main process can consume them. No API token is stored anywhere: every sync
 * logs in with the password and mints a short-lived session token by itself.
 *
 * The arrays are replaced rather than mutated. The host saves this store and sends
 * it to the other process through a `reaction` over `toJSON()`, so an in-place
 * mutation of a plain array would leave that reaction asleep and the change would
 * never reach the other side.
 */
export class RancherStore extends Common.Store.ExtensionStore<RancherStoreModel> {
  @observable accessor rancherUrl = "";
  @observable accessor servers: RancherServer[] = [];
  @observable accessor statuses: RancherServerStatus[] = [];
  private credentials?: Common.ExtensionCredentials;

  constructor() {
    super({ configName: "rancher-store", defaults: { rancherUrl: "", servers: [], statuses: [] } });
  }

  loadExtension(extension: Common.LensExtension): void {
    super.loadExtension(extension);
    this.credentials = Common.Credentials.forExtension(extension);
  }

  findServer(serverId: string): RancherServer | undefined {
    return this.servers.find((server) => server.id === serverId);
  }

  /**
   * Corrects a row's URL or login while keeping its id.
   *
   * The id is what the stored password, the file names and the catalog entries are
   * keyed by, so editing here must not mint a new one: the alternative, removing
   * the row and adding it again, silently costs the user their password.
   */
  updateServer(serverId: string, patch: { url: string; username: string; caFile?: string }): void {
    const { caFile, ...rest } = patch;

    this.servers = this.servers.map((server) => {
      if (server.id !== serverId) {
        return server;
      }

      const updated: RancherServer = { ...server, ...rest };

      // Only touched when the form actually carried the field, so a caller that
      // knows nothing about it cannot clear it. Empty means "drop it", and the key
      // goes away rather than lingering as an empty string in the saved config.
      if (caFile !== undefined) {
        const trimmed = caFile.trim();

        if (trimmed) {
          updated.caFile = trimmed;
        } else {
          delete updated.caFile;
        }
      }

      return updated;
    });
  }

  statusFor(serverId: string): RancherServerStatus | undefined {
    return this.statuses.find((status) => status.serverId === serverId);
  }

  addServer(server: RancherServer): void {
    this.servers = [...this.servers, server];
  }

  /**
   * Removing a server takes its secret with it, so that an instance added again
   * later cannot inherit a password the user believes they deleted.
   */
  async removeServer(serverId: string): Promise<void> {
    this.servers = this.servers.filter((server) => server.id !== serverId);
    this.statuses = this.statuses.filter((status) => status.serverId !== serverId);

    await this.deletePassword(serverId);
  }

  setStatus(status: RancherServerStatus): void {
    const others = this.statuses.filter((existing) => existing.serverId !== status.serverId);

    this.statuses = [...others, status];
  }

  async setPassword(serverId: string, password: string): Promise<void> {
    await this.credentials?.set(passwordCredentialKey(serverId), password);
  }

  async getPassword(serverId: string): Promise<string | undefined> {
    return this.credentials?.get(passwordCredentialKey(serverId));
  }

  async deletePassword(serverId: string): Promise<void> {
    await this.credentials?.delete(passwordCredentialKey(serverId));
  }

  async getLegacyUsername(): Promise<string | undefined> {
    return this.credentials?.get(LEGACY_USERNAME_KEY);
  }

  async getLegacyPassword(): Promise<string | undefined> {
    return this.credentials?.get(LEGACY_PASSWORD_KEY);
  }

  async clearLegacyCredentials(): Promise<void> {
    await this.credentials?.delete(LEGACY_USERNAME_KEY);
    await this.credentials?.delete(LEGACY_PASSWORD_KEY);
  }

  fromStore({ rancherUrl, servers, statuses }: Partial<RancherStoreModel>): void {
    this.rancherUrl = rancherUrl ?? "";
    // A config written by the single-instance build has neither field yet.
    this.servers = servers ?? [];
    this.statuses = statuses ?? [];
  }

  toJSON(): RancherStoreModel {
    return {
      rancherUrl: this.rancherUrl,
      // Plain data, not the observable arrays: the host sends this over IPC, whose
      // structured clone rejects a mobx proxy, so returning them as they are makes
      // every change of the store fail to reach the other process.
      servers: toJS(this.servers),
      statuses: toJS(this.statuses),
    };
  }
}
