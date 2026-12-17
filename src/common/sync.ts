/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in the root directory for more information.
 */

/**
 * Outcome of a sync run, shared between the main process that performs the work
 * and the renderer that reports it.
 *
 * Per-cluster problems are collected rather than thrown: one cluster whose
 * kubeconfig cannot be generated must not discard the kubeconfigs already
 * fetched for every other cluster.
 */
export interface RancherSyncResult {
  /** Number of clusters registered in Freelens by this run. */
  count: number;
  /** Human-readable reasons why some clusters were skipped. */
  errors: string[];
}
