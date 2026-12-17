/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Writes a kubeconfig file into the extension's own writable file folder and
 * returns its path. Files are written with mode 0600 so only the user can read
 * them, matching how the host keeps proxy kubeconfigs private.
 */
export async function writeKubeconfig(fileFolder: string, clusterName: string, content: string): Promise<string> {
  const dir = join(fileFolder, "kubeconfigs");

  await mkdir(dir, { recursive: true });

  const safeName = clusterName.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "cluster";
  const path = join(dir, `${safeName}.kubeconfig`);

  await writeFile(path, content, { mode: 0o600 });

  return path;
}

/**
 * Deletes the files of one Rancher that a completed sync no longer publishes, and
 * returns the paths it removed.
 *
 * Two things make this worth doing rather than leaving files behind. A kubeconfig
 * carries a live access key, so one for a cluster the account has lost should not
 * outlive the sync that stopped listing it; and the uid a cluster is registered
 * under changed shape once (it is hashed now), which would otherwise leave every
 * cluster of every user holding two files, only one of them referenced.
 *
 * The blast radius is one server's own files: names are prefixed with its id, so
 * files belonging to a Rancher that did not just sync are never touched, and a
 * caller that syncs while another instance is unreachable cannot delete the
 * clusters that instance provided. Only `.kubeconfig` files are considered, and a
 * missing directory is not an error — nothing has been written yet.
 */
export async function pruneKubeconfigs(
  fileFolder: string,
  serverFilePrefix: string,
  keep: Iterable<string>,
): Promise<string[]> {
  const dir = join(fileFolder, "kubeconfigs");
  const keepOne = new Set(keep);
  const removed: string[] = [];
  let names: string[];

  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return removed;
    }

    throw error;
  }

  for (const name of names) {
    if (!name.endsWith(".kubeconfig") || !name.startsWith(serverFilePrefix)) {
      continue;
    }

    const path = join(dir, name);

    if (keepOne.has(path)) {
      continue;
    }

    await unlink(path);
    removed.push(path);
  }

  return removed;
}

/**
 * Extracts the `current-context` value from a kubeconfig YAML string. Falls back
 * to an empty string when the file does not declare one.
 */
export function getCurrentContext(kubeconfigYaml: string): string {
  const match = kubeconfigYaml.match(/^\s*current-context:\s*['"]?([^'"\n]+)['"]?\s*$/m);

  if (match) {
    return match[1].trim();
  }

  return "";
}
