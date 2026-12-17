/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { Renderer } from "@freelensapp/extensions";
import { RancherStore } from "../common/store";
import { RancherPreference } from "./preferences/rancher-preference";

import type { RancherServer } from "../common/rancher-server";
import type { RancherSyncResult } from "../common/sync";

// IpcRenderer is likewise a Singleton exposed as an abstract class in the .d.ts.
const IpcRenderer = Renderer.Ipc as unknown as {
  createInstance(extension: Renderer.LensExtension): {
    invoke(channel: string, ...args: unknown[]): Promise<any>;
  };
};

/**
 * Host-side extension that renders the Rancher preference page and drives the
 * kubeconfig sync in the main process, which owns the catalog source.
 */
export default class RancherRenderer extends Renderer.LensExtension {
  async onActivate(): Promise<void> {
    RancherStore.getInstanceOrCreate().loadExtension(this);
  }

  /** Refreshes every configured Rancher. */
  syncAll = (): Promise<RancherSyncResult> => IpcRenderer.createInstance(this).invoke("rancher-sync-all");

  /**
   * Refreshes one Rancher. The record travels with the call because the shared
   * store reaches the main process asynchronously, so a row added a moment ago may
   * not be known there yet.
   */
  syncServer = (server: RancherServer): Promise<RancherSyncResult> =>
    IpcRenderer.createInstance(this).invoke("rancher-sync-server", server);

  appPreferences: Renderer.LensExtension["appPreferences"] = [
    {
      title: "Rancher",
      components: {
        Hint: () => (
          <p
            style={{
              margin: 0,
              fontSize: "12px",
              opacity: 0.75,
            }}
          >
            Every configured Rancher is listed with the login it uses, when it was last synced and how many kubeconfigs
            it produced. Each sync registers every downstream cluster that account can reach. Passwords are kept in the
            system keychain and are only ever sent to their own Rancher URL.
          </p>
        ),
        Input: () => (
          <Renderer.Component.ErrorBoundary>
            <RancherPreference syncAll={this.syncAll} syncServer={this.syncServer} />
          </Renderer.Component.ErrorBoundary>
        ),
      },
    },
  ];
}
