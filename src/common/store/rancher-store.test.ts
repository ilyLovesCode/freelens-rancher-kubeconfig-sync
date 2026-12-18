/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { describe, expect, it, vi } from "vitest";
import { passwordCredentialKey } from "../rancher-server";
import { RancherStore } from "./rancher-store";

import type { RancherServer } from "../rancher-server";

const server: RancherServer = {
  id: "rancher-a.example.com-1111",
  url: "https://rancher-a.example.com",
  username: "ily",
};

/**
 * The host saves the model as JSON and broadcasts it to the other process over
 * IPC, which structured-clones it. A mobx proxy cannot be cloned, so a
 * `toJSON()` that hands its observable arrays back as they are makes every change
 * of the store fail to reach the other process, with the reason logged outside the
 * log of Freelens. This is what the clone here checks.
 */
describe("RancherStore.toJSON", () => {
  it("returns data Electron can send to the other process", () => {
    const store = new RancherStore();

    store.addServer(server);
    store.setStatus({ serverId: server.id, count: 3, lastSyncAt: "2026-12-17T10:00:00.000Z", errors: [] });

    expect(() => structuredClone(store.toJSON())).not.toThrow();
  });

  it("carries the servers and the statuses through that clone", () => {
    const store = new RancherStore();

    store.addServer(server);
    store.setStatus({ serverId: server.id, count: 3, lastSyncAt: "2026-12-17T10:00:00.000Z", errors: [] });

    const clone = structuredClone(store.toJSON());

    expect(clone.servers).toEqual([server]);
    expect(clone.statuses).toEqual([
      { serverId: server.id, count: 3, lastSyncAt: "2026-12-17T10:00:00.000Z", errors: [] },
    ]);
  });

  it("reads back a config written by the single-instance build", () => {
    const store = new RancherStore();

    // Such a file holds only `rancherUrl`; the host hands whatever it found over.
    store.fromStore({ rancherUrl: "https://rancher.example.com" });

    expect(store.rancherUrl).toBe("https://rancher.example.com");
    expect(store.servers).toEqual([]);
    expect(store.statuses).toEqual([]);
    expect(structuredClone(store.toJSON()).servers).toEqual([]);
  });
});

describe("RancherStore lists", () => {
  it("replaces the arrays instead of mutating them", () => {
    // The host persists and broadcasts on a `reaction` over `toJSON()`. Pushing
    // into the existing array of a plain field would leave that reaction asleep.
    const store = new RancherStore();
    const before = store.servers;

    store.addServer(server);

    expect(store.servers).not.toBe(before);
    expect(before).toEqual([]);
  });

  /**
   * Editing a row's address must not mint a new id: the password, the kubeconfig
   * file names and the catalog entries are all keyed by it, so a new id would
   * silently cost the user the secret they already entered.
   */
  it("keeps the id and the password of a row whose URL or login is corrected", async () => {
    const store = new RancherStore();

    store.addServer(server);

    const storedKeys: string[] = [];

    // Stands in for the secret store, recording which key a write would land on.
    vi.spyOn(store, "setPassword").mockImplementation(async (id) => {
      storedKeys.push(passwordCredentialKey(id));
    });
    await store.setPassword(server.id, "secret");

    store.updateServer(server.id, { url: "https://rancher-b.example.com", username: "ily" });

    expect(store.findServer(server.id)).toEqual({
      id: server.id,
      url: "https://rancher-b.example.com",
      username: "ily",
    });
    expect(store.servers).toHaveLength(1);

    // The password the user gave now has to be readable under the edited row.
    const afterEdit = storedKeys[0];

    expect(passwordCredentialKey(store.servers[0].id)).toBe(afterEdit);
  });

  /**
   * The CA file is edited on the same form as the URL, and it gates a request, so
   * the two ways it can end up blank matter: a caller that knows nothing about the
   * field must not clear it, while clearing it on the form must leave no empty
   * string behind in the saved config.
   */
  it("sets, trims and clears the CA file of a row", () => {
    const store = new RancherStore();

    store.addServer(server);

    store.updateServer(server.id, { url: server.url, username: server.username, caFile: "  /etc/ssl/corp.pem  " });

    expect(store.findServer(server.id)?.caFile).toBe("/etc/ssl/corp.pem");

    store.updateServer(server.id, { url: server.url, username: server.username });

    expect(store.findServer(server.id)?.caFile).toBe("/etc/ssl/corp.pem");

    store.updateServer(server.id, { url: server.url, username: server.username, caFile: "   " });

    expect(store.findServer(server.id)).not.toHaveProperty("caFile");
    expect(structuredClone(store.toJSON()).servers[0]).not.toHaveProperty("caFile");
  });

  it("keeps one status per server, replacing the previous one", () => {
    const store = new RancherStore();

    store.setStatus({ serverId: server.id, count: 0, lastSyncAt: "2026-12-17T10:00:00.000Z", errors: ["a"] });
    store.setStatus({ serverId: server.id, count: 1, lastSyncAt: "2026-12-17T10:05:00.000Z", errors: [] });

    expect(store.statuses).toHaveLength(1);
    expect(store.statusFor(server.id)?.count).toBe(1);
  });

  it("drops a server together with its status", async () => {
    const store = new RancherStore();

    store.addServer(server);
    store.setStatus({ serverId: server.id, count: 1, lastSyncAt: "2026-12-17T10:00:00.000Z", errors: [] });

    await store.removeServer(server.id);

    expect(store.findServer(server.id)).toBeUndefined();
    expect(store.statusFor(server.id)).toBeUndefined();
  });
});
