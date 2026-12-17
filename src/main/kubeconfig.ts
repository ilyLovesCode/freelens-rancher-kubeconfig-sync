/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { mkdir, writeFile } from "node:fs/promises";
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
