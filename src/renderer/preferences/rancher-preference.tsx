/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import {
  caFileLabel,
  createServerId,
  formatLastSync,
  normalizeRancherUrl,
  rancherHost,
  validateRancherUrl,
} from "../../common/rancher-server";
import { RancherStore } from "../../common/store";

import type { RancherServer } from "../../common/rancher-server";
import type { RancherSyncResult } from "../../common/sync";

const store: RancherStore = RancherStore.getInstanceOrCreate();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Rancher preference page: one row per configured Rancher, each holding the login
 * and URL it uses, when it was last synced and how many kubeconfigs it produced.
 *
 * The list itself lives in the extension store, which both processes share, so the
 * main process can record sync results and this page can add and remove rows. Only
 * passwords stay out of it, in the OS secret store, keyed by server id.
 *
 * There is no token field on purpose: the main process logs in with the password on
 * every sync and gets a short-lived session token by itself.
 */
interface RancherPreferenceProps {
  readonly syncAll: () => Promise<RancherSyncResult>;
  readonly syncServer: (server: RancherServer) => Promise<RancherSyncResult>;
}

export const RancherPreference = observer(({ syncAll, syncServer }: RancherPreferenceProps) => {
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [caFile, setCaFile] = useState("");
  const [formError, setFormError] = useState<string | undefined>();
  const [secretWarning, setSecretWarning] = useState<string | undefined>();
  const [summary, setSummary] = useState<RancherSyncResult | undefined>();
  const [busyIds, setBusyIds] = useState<string[]>([]);
  const [busyAll, setBusyAll] = useState(false);
  const [editingPasswordFor, setEditingPasswordFor] = useState<string | undefined>();
  const [newPassword, setNewPassword] = useState("");
  const [editingServerFor, setEditingServerFor] = useState<string | undefined>();
  const [editUrl, setEditUrl] = useState("");
  const [editLogin, setEditLogin] = useState("");
  const [editCaFile, setEditCaFile] = useState("");

  const servers = store.servers;

  const markBusy = (serverId: string, busy: boolean) => {
    setBusyIds((current) => (busy ? [...current, serverId] : current.filter((id) => id !== serverId)));
  };

  /**
   * The main process owns the sync, so this page only reports what it returns. A
   * rejected IPC call still has to surface, since the wrapped Electron message is
   * the only thing the user would otherwise see.
   */
  const collect = async (invoke: () => Promise<RancherSyncResult>): Promise<RancherSyncResult> => {
    try {
      return await invoke();
    } catch (error) {
      return { count: 0, errors: [messageOf(error)] };
    }
  };

  const handleSyncAll = async () => {
    setBusyAll(true);
    setSummary(undefined);

    try {
      setSummary(await collect(syncAll));
    } finally {
      setBusyAll(false);
    }
  };

  const handleSyncServer = async (server: RancherServer) => {
    markBusy(server.id, true);

    try {
      await collect(() => syncServer({ ...server }));
    } finally {
      markBusy(server.id, false);
    }
  };

  /**
   * A freshly added row is synced straight away, and its record is handed to the
   * main process with the call: the shared store reaches that process
   * asynchronously, and a brand new id may not be known there yet.
   */
  const handleAdd = async () => {
    const problem = validateRancherUrl(url);

    if (problem) {
      setFormError(problem);

      return;
    }

    if (!username.trim()) {
      setFormError("Rancher login is required.");

      return;
    }

    if (!password) {
      setFormError("Rancher password is required.");

      return;
    }

    const normalized = normalizeRancherUrl(url);
    const login = username.trim();

    if (servers.some((server) => server.url === normalized && server.username === login)) {
      setFormError(`"${login}" on ${rancherHost(normalized)} is already configured.`);

      return;
    }

    const trimmedCaFile = caFile.trim();
    const server: RancherServer = {
      id: createServerId(normalized),
      url: normalized,
      username: login,
      ...(trimmedCaFile ? { caFile: trimmedCaFile } : {}),
    };

    setFormError(undefined);
    setSummary(undefined);

    // A machine without a usable secret store must still be able to add the row;
    // the row then says the password is missing and offers to enter it again.
    try {
      await store.setPassword(server.id, password);
      setSecretWarning(undefined);
    } catch {
      setSecretWarning("Added, but the password could not be kept in the system keychain. Enter it again below.");
    }

    store.addServer(server);

    setUrl("");
    setUsername("");
    setPassword("");
    setCaFile("");

    markBusy(server.id, true);

    try {
      await collect(() => syncServer({ ...server }));
    } finally {
      markBusy(server.id, false);
    }
  };

  /**
   * Saves a corrected URL or login onto the same row. The id is kept, and with it
   * the stored password, which is the whole point: the usual reason to edit is a
   * mistyped scheme, and removing the row instead would also drop the password.
   */
  const handleSaveServer = async (server: RancherServer) => {
    const normalized = normalizeRancherUrl(editUrl);
    const problem = validateRancherUrl(normalized);

    if (problem) {
      setFormError(problem);

      return;
    }

    const login = editLogin.trim();

    if (!login) {
      setFormError("Login is required.");

      return;
    }

    if (
      servers.some(
        (other) =>
          other.id !== server.id && other.url === normalized && other.username.toLowerCase() === login.toLowerCase(),
      )
    ) {
      setFormError(`"${login}" on ${rancherHost(normalized)} is already configured.`);

      return;
    }

    setFormError(undefined);

    const trimmedCaFile = editCaFile.trim();

    store.updateServer(server.id, { url: normalized, username: login, caFile: trimmedCaFile });
    setEditingServerFor(undefined);

    // The row is only correct once it has been fetched again under the new address.
    markBusy(server.id, true);

    try {
      await collect(() =>
        syncServer({
          ...server,
          url: normalized,
          username: login,
          ...(trimmedCaFile ? { caFile: trimmedCaFile } : {}),
        }),
      );
    } finally {
      markBusy(server.id, false);
    }
  };

  const handleRemove = async (server: RancherServer) => {
    markBusy(server.id, true);

    try {
      await store.removeServer(server.id);
    } catch (error) {
      setFormError(`Could not remove ${rancherHost(server.url)}: ${messageOf(error)}`);
    } finally {
      markBusy(server.id, false);
    }
  };

  const handleSavePassword = async (server: RancherServer) => {
    if (!newPassword) {
      return;
    }

    try {
      await store.setPassword(server.id, newPassword);
    } catch (error) {
      setFormError(`Could not store the password: ${messageOf(error)}`);

      return;
    }

    setEditingPasswordFor(undefined);
    setNewPassword("");
    setSecretWarning(undefined);
    setFormError(undefined);

    // Sync straight away. A stored password has no visible effect until something
    // is fetched with it, and leaving the row showing the previous "no password is
    // stored" line reads exactly like a save that did not happen.
    markBusy(server.id, true);

    try {
      await collect(() => syncServer({ ...server }));
    } finally {
      markBusy(server.id, false);
    }
  };

  const summaryIsFailure = Boolean(summary && (summary.errors.length > 0 || summary.count === 0));

  return (
    <div style={styles.container}>
      <div style={styles.listHeader}>
        <span style={styles.listTitle}>Configured Ranchers ({servers.length})</span>
        <Renderer.Component.Button primary disabled={busyAll || servers.length === 0} onClick={handleSyncAll}>
          {busyAll ? "Syncing…" : "Sync all"}
        </Renderer.Component.Button>
      </div>

      {servers.length === 0 && <div style={styles.empty}>No Rancher configured yet.</div>}

      {servers.map((server) => {
        const status = store.statusFor(server.id);
        const busy = busyIds.includes(server.id) || busyAll;

        return (
          <div key={server.id} style={styles.row}>
            <div style={styles.rowMain}>
              <div style={styles.rowIdentity}>
                <span style={styles.login}>{server.username || "(no login)"}</span>
                <span style={styles.url}>{server.url}</span>
              </div>

              <div style={styles.rowMeta}>
                <span>
                  {status
                    ? `${status.count} kubeconfig${status.count === 1 ? "" : "s"} · ${formatLastSync(status.lastSyncAt)}`
                    : "not synced yet"}
                </span>

                {caFileLabel(server.caFile) && (
                  <span style={styles.caLabel} title={server.caFile}>
                    CA: {caFileLabel(server.caFile)}
                  </span>
                )}

                {/* `plain` rather than the default look: the host's Button has no
                    size prop, and row actions should read as secondary to
                    "Sync all". */}
                <Renderer.Component.Button plain disabled={busy} onClick={() => handleSyncServer(server)}>
                  {busy ? "Syncing…" : "Sync"}
                </Renderer.Component.Button>

                <Renderer.Component.Button plain disabled={busy} onClick={() => handleRemove(server)}>
                  Remove
                </Renderer.Component.Button>

                <Renderer.Component.Button
                  plain
                  disabled={busy}
                  onClick={() => {
                    setEditingServerFor(editingServerFor === server.id ? undefined : server.id);
                    setEditUrl(server.url);
                    setEditLogin(server.username);
                    setEditCaFile(server.caFile ?? "");
                    setFormError(undefined);
                  }}
                >
                  Edit
                </Renderer.Component.Button>

                <Renderer.Component.Button
                  plain
                  disabled={busy}
                  onClick={() => {
                    setEditingPasswordFor(editingPasswordFor === server.id ? undefined : server.id);
                    setNewPassword("");
                  }}
                >
                  Password
                </Renderer.Component.Button>
              </div>

              {editingServerFor === server.id && (
                <div style={styles.editForm}>
                  <div style={styles.field}>
                    <label style={styles.label} htmlFor={`rancher-edit-url-${server.id}`}>
                      URL
                    </label>
                    <Renderer.Component.Input
                      id={`rancher-edit-url-${server.id}`}
                      type="text"
                      value={editUrl}
                      placeholder="https://rancher.example.com"
                      onChange={(value) => setEditUrl(value)}
                    />
                  </div>

                  <div style={styles.field}>
                    <label style={styles.label} htmlFor={`rancher-edit-login-${server.id}`}>
                      Login
                    </label>
                    <Renderer.Component.Input
                      id={`rancher-edit-login-${server.id}`}
                      type="text"
                      value={editLogin}
                      placeholder="Rancher login"
                      onChange={(value) => setEditLogin(value)}
                    />
                  </div>

                  <div style={styles.field}>
                    <label style={styles.label} htmlFor={`rancher-edit-ca-${server.id}`}>
                      CA certificate file (optional)
                    </label>
                    <Renderer.Component.Input
                      id={`rancher-edit-ca-${server.id}`}
                      type="text"
                      value={editCaFile}
                      placeholder="/path/to/corporate-root.pem"
                      onChange={(value) => setEditCaFile(value)}
                    />
                    <span style={styles.hint}>
                      Trusted in addition to the system certificates, for an instance behind an internal CA. Clear to
                      remove.
                    </span>
                  </div>

                  {/* The password stays where it is: editing an address must not
                      ask for a secret the user has already given. */}
                  <Renderer.Component.Button primary onClick={() => handleSaveServer(server)}>
                    Save and sync
                  </Renderer.Component.Button>
                </div>
              )}

              {editingPasswordFor === server.id && (
                <div style={styles.passwordRow}>
                  <Renderer.Component.Input
                    type="password"
                    value={newPassword}
                    placeholder="new password"
                    onChange={(value) => setNewPassword(value)}
                  />
                  <Renderer.Component.Button disabled={!newPassword} onClick={() => handleSavePassword(server)}>
                    Save
                  </Renderer.Component.Button>
                </div>
              )}

              {status && status.errors.length > 0 && (
                <ul style={styles.errorList}>
                  {status.errors.map((error) => (
                    <li key={error} style={styles.errorItem}>
                      {error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        );
      })}

      {summary && (
        <div style={summaryIsFailure ? styles.statusError : styles.statusOk}>
          {summary.count > 0
            ? `Synced ${summary.count} cluster(s) from all Ranchers`
            : summary.errors.length > 0
              ? "Sync did not complete."
              : "No clusters were registered."}
        </div>
      )}

      {summary && summary.errors.length > 0 && (
        <ul style={styles.errorList}>
          {summary.errors.map((error) => (
            <li key={error} style={styles.errorItem}>
              {error}
            </li>
          ))}
        </ul>
      )}

      {secretWarning && <div style={styles.statusError}>{secretWarning}</div>}

      <div style={styles.divider} />

      <div style={styles.addTitle}>Add a Rancher</div>

      <div style={styles.field}>
        <label style={styles.label} htmlFor="rancher-url">
          URL
        </label>
        <Renderer.Component.Input
          id="rancher-url"
          type="text"
          value={url}
          placeholder="https://rancher.example.com"
          onChange={(value) => setUrl(value)}
        />
      </div>

      <div style={styles.field}>
        <label style={styles.label} htmlFor="rancher-username">
          Login
        </label>
        <Renderer.Component.Input
          id="rancher-username"
          type="text"
          value={username}
          placeholder="Rancher login, or DOMAIN\\login for a directory account"
          onChange={(value) => setUsername(value)}
        />
      </div>

      <div style={styles.field}>
        <label style={styles.label} htmlFor="rancher-password">
          Password
        </label>
        <Renderer.Component.Input
          id="rancher-password"
          type="password"
          value={password}
          placeholder="••••••••"
          onChange={(value) => setPassword(value)}
        />
      </div>

      <div style={styles.field}>
        <label style={styles.label} htmlFor="rancher-ca-file">
          CA certificate file (optional)
        </label>
        <Renderer.Component.Input
          id="rancher-ca-file"
          type="text"
          value={caFile}
          placeholder="/path/to/corporate-root.pem"
          onChange={(value) => setCaFile(value)}
        />
        <span style={styles.hint}>
          Needed when this Rancher is served with a certificate from an internal authority. The file is trusted in
          addition to the system certificates; nothing about verification is relaxed.
        </span>
      </div>

      <Renderer.Component.Button
        primary
        disabled={busyAll || busyIds.length > 0 || !url.trim() || !username.trim() || !password}
        onClick={handleAdd}
      >
        Add and sync
      </Renderer.Component.Button>

      {formError && <div style={styles.statusError}>{formError}</div>}
    </div>
  );
});

const styles = {
  container: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "620px" },
  listHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" },
  listTitle: { fontSize: "12px", fontWeight: 600 },
  empty: { fontSize: "12px", opacity: 0.7 },
  row: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    padding: "10px",
    border: "1px solid rgba(128, 128, 128, 0.3)",
    borderRadius: "4px",
  },
  rowMain: { display: "flex", flexDirection: "column", gap: "6px" },
  rowIdentity: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 },
  login: { fontSize: "13px", fontWeight: 600 },
  url: { fontSize: "12px", opacity: 0.75, wordBreak: "break-all" },
  rowMeta: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px" },
  passwordRow: { display: "flex", alignItems: "center", gap: "8px" },
  caLabel: { fontSize: "12px", opacity: 0.7, wordBreak: "break-all" },
  hint: { fontSize: "11px", opacity: 0.65 },
  editForm: { display: "flex", flexDirection: "column", gap: "8px", alignSelf: "flex-start", width: "100%" },
  addTitle: { fontSize: "12px", fontWeight: 600 },
  divider: { height: 1, background: "rgba(128, 128, 128, 0.3)" },
  field: { display: "flex", flexDirection: "column", gap: "4px" },
  label: { fontSize: "12px", fontWeight: 600 },
  statusOk: {
    fontSize: "12px",
    padding: "8px",
    background: "rgba(46, 160, 67, 0.15)",
    borderRadius: "4px",
  },
  statusError: {
    fontSize: "12px",
    padding: "8px",
    background: "rgba(248, 81, 73, 0.15)",
    borderRadius: "4px",
    wordBreak: "break-word",
  },
  errorList: {
    margin: 0,
    paddingLeft: "18px",
    display: "flex",
    flexDirection: "column",
    gap: "4px",
  },
  errorItem: { fontSize: "12px", opacity: 0.85, wordBreak: "break-word" },
} as const;
