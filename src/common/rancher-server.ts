/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

/**
 * One configured Rancher instance together with the account used against it.
 *
 * `id` is the identity everything else keys off: the stored password, the
 * kubeconfig file names and the catalog uids. It is generated once, at add time,
 * and derived from nothing mutable — editing a row's URL or login must not
 * silently orphan its password or duplicate its clusters.
 */
export interface RancherServer {
  id: string;
  url: string;
  /**
   * Login name. Deliberately kept in the plain config rather than in the secret
   * store: it is not a secret, the preferences list has to show it, and reading it
   * from a keychain per row would make the list render asynchronously.
   */
  username: string;
  /**
   * Path to a PEM file holding the certificate authorities that should be trusted
   * *in addition* to the system's own for this one Rancher, for an instance behind
   * an internal CA. Optional, and empty means "verify as usual".
   *
   * It belongs to the row rather than to the extension as a whole because the
   * configured instances are unrelated to each other and may well be signed by
   * different authorities.
   */
  caFile?: string;
}

/**
 * Outcome of the last sync of one server. Persisted so the list still says when
 * each Rancher was last refreshed after a restart, before any sync has run.
 */
export interface RancherServerStatus {
  serverId: string;
  /** Clusters this server contributed to the catalog at that moment. */
  count: number;
  /** ISO 8601 timestamp of when the sync finished, successfully or not. */
  lastSyncAt: string;
  errors: string[];
}

const NOT_FILE_SAFE = /[^a-zA-Z0-9._-]+/g;

/**
 * Trims and drops trailing slashes. Rancher's advertised hrefs are appended to
 * this base, so a doubled separator would produce a broken request path.
 */
export function normalizeRancherUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Rejects impossible input before it reaches the network. Only the shape is
 * checked: reachability and TLS trust belong to the sync, whose reply from Rancher
 * explains those far better than anything said here could.
 *
 * Returns the problem, or `undefined` when the URL is usable.
 */
export function validateRancherUrl(url: string): string | undefined {
  const normalized = normalizeRancherUrl(url);

  if (!normalized) {
    return "Rancher URL is required.";
  }

  let parsed: URL;

  try {
    parsed = new URL(normalized);
  } catch {
    return `"${url}" is not a valid URL.`;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `"${url}" must start with https:// (or http:// for a local instance).`;
  }

  if (!parsed.hostname) {
    return `"${url}" has no host name.`;
  }

  return undefined;
}

/** Host name used to label a row and to disambiguate its clusters. */
export function rancherHost(url: string): string {
  try {
    return new URL(normalizeRancherUrl(url)).hostname;
  } catch {
    // A half-typed URL still needs some label while the user is entering it.
    return normalizeRancherUrl(url).replace(/^[a-zA-Z]+:\/\//, "") || url;
  }
}

/**
 * Restricts a value to characters that survive both a file name and a Kubernetes
 * label value, which is where server and cluster ids end up.
 */
export function safeFileNamePart(value: string): string {
  return value.replace(NOT_FILE_SAFE, "-").replace(/^-+|-+$/g, "") || "rancher";
}

/** A Kubernetes label value may not be longer than this. */
const MAX_LABEL_VALUE_LENGTH = 63;

/**
 * Makes a value usable as a Kubernetes label value.
 *
 * The catalog entity carries the Rancher host and the cluster id in labels, and
 * a label value may hold neither the `:` and `/` of a URL nor more than 63
 * characters, so a long host name has to be shortened rather than rejected.
 */
export function labelValue(value: string): string {
  const safe = safeFileNamePart(value);

  if (safe.length <= MAX_LABEL_VALUE_LENGTH) {
    return safe;
  }

  // Drop a separator the cut would leave at the end; label values may not end
  // with one.
  return safe.slice(0, MAX_LABEL_VALUE_LENGTH).replace(/[-_.]+$/g, "");
}

/**
 * Generates a server id. It carries the host, so file names and catalog entries
 * stay recognisable, plus a random suffix, because the same Rancher may
 * legitimately be configured twice under different accounts.
 *
 * The host part is capped, because the id also goes into a credential key, which
 * the host limits to 128 characters.
 */
export function createServerId(url: string, random: () => number = Math.random): string {
  const suffix = Math.floor(random() * 0xffffff)
    .toString(36)
    .padStart(4, "0");

  return `${safeFileNamePart(rancherHost(url)).slice(0, MAX_SERVER_HOST_LENGTH)}-${suffix}`;
}

/** How much of the host a server id may carry. */
const MAX_SERVER_HOST_LENGTH = 48;

/** The host limits a credential key to this many characters… */
const MAX_CREDENTIAL_KEY_LENGTH = 128;

/** …and to these characters. */
const CREDENTIAL_KEY_FORBIDDEN = /[^A-Za-z0-9._-]/g;

/**
 * The secret-store key holding one server's password.
 *
 * The host rejects a key outside `A-Z a-z 0-9 . _ -`, so a separator that is not
 * one of those — the `:` of an earlier `rancher:<id>:password` — made saving a
 * password throw rather than store. `serverId` is already restricted, but a
 * hand-edited config need not be, so the value is filtered and shortened here.
 * When shortening, the end is kept: the random part of an id sits there, and
 * dropping it would make two rows share one password.
 */
export function passwordCredentialKey(serverId: string): string {
  const prefix = "rancher-";
  const suffix = "-password";
  const budget = MAX_CREDENTIAL_KEY_LENGTH - prefix.length - suffix.length;
  const safe = serverId.replace(CREDENTIAL_KEY_FORBIDDEN, "-");

  if (safe.length <= budget) {
    return `${prefix}${safe}${suffix}`;
  }

  const head = safe.slice(0, budget - 9).replace(/[-._]+$/g, "");

  return `${prefix}${head}-${safe.slice(-8)}${suffix}`;
}

/**
 * Cluster names are unique only within one Rancher, so the host is part of the
 * display name: two instances each holding a cluster called `prod` must not look
 * identical in the Freelens list.
 */
export function clusterDisplayName(clusterName: string, host: string): string {
  return `${clusterName} @ ${host}`;
}

/**
 * The string a cluster's catalog uid is hashed from: namespaced by server for the
 * same reason as the display name, so that two Ranchers handing out the same
 * cluster id stay two clusters.
 *
 * It is a seed, never an id. Freelens uses the uid as a cluster's identity in
 * window URLs, in `lens-cluster-store.json` and in per-cluster file names, and it
 * truncates an id at its last dot when it derives those names — a host name does
 * not survive that. `catalog.ts` therefore hashes this to the hex form Freelens
 * gives its own clusters. Kept apart from the hash so the namespacing rule can be
 * read and tested on its own.
 */
export function clusterUidSeed(serverId: string, clusterId: string): string {
  return `${serverId}--${clusterId}`;
}

/**
 * kubeconfig file name, namespaced so that a same-named cluster in a second
 * Rancher overwrites nothing.
 */
export function kubeconfigFileName(serverId: string, clusterName: string): string {
  return `${safeFileNamePart(serverId)}--${safeFileNamePart(clusterName)}`;
}

/**
 * Shortens a certificate path for the preferences row. Split by hand rather than
 * through `path`, because this module is also bundled into the renderer.
 */
export function caFileLabel(path: string | undefined): string | undefined {
  const trimmed = path?.trim();

  if (!trimmed) {
    return undefined;
  }

  const parts = trimmed.split(/[/\\]+/).filter(Boolean);

  return parts.at(-1) ?? trimmed;
}

/** Renders the last-sync timestamp for the preferences list. */
export function formatLastSync(lastSyncAt: string | undefined): string {
  if (!lastSyncAt) {
    return "never synced";
  }

  const date = new Date(lastSyncAt);

  if (Number.isNaN(date.getTime())) {
    return "unknown date";
  }

  return `synced ${date.toLocaleString()}`;
}
