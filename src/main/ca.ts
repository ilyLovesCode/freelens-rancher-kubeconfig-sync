/**
 * Copyright (c) 2026 ilyLovesCode. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { readFile } from "node:fs/promises";
import { rootCertificates } from "node:tls";

/**
 * Reads the PEM file a Rancher row points at.
 *
 * The certificate authorities it holds are trusted *in addition* to the ones Node
 * already ships, which is the same arrangement as `NODE_EXTRA_CA_CERTS`: a corporate
 * root becomes verifiable, and nothing that was verifiable before becomes
 * unverifiable. Verification itself is never relaxed — there is no path here to
 * `rejectUnauthorized: false`.
 *
 * A missing or unusable file is reported as an instruction rather than as an
 * `ENOENT`, because the person hitting it is configuring a path in a form field and
 * the two likeliest causes (wrong path, Windows `.cer`/`.p7b` export rather than
 * PEM) both have a one-line fix.
 */
export async function loadCaBundle(path: string): Promise<string> {
  const trimmed = path.trim();

  if (!trimmed) {
    throw new Error("No certificate file is set for this Rancher.");
  }

  let contents: Buffer;

  try {
    contents = await readFile(trimmed);
  } catch (error) {
    const code = (error as { code?: unknown }).code;

    throw new Error(
      code === "ENOENT"
        ? `The certificate file "${trimmed}" does not exist. Enter the full path to a PEM file.`
        : `Cannot read the certificate file "${trimmed}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (contents.length === 0) {
    throw new Error(`The certificate file "${trimmed}" is empty.`);
  }

  const pem = contents.toString("utf8");

  if (!pem.includes(CERTIFICATE_MARKER)) {
    throw new Error(
      `"${trimmed}" does not contain a PEM certificate. ` +
        `If it is a binary .cer, .der or .p7b export, convert it first: ` +
        `openssl x509 -inform der -in "${trimmed}" -out "${trimmed}.pem". ` +
        `Otherwise export the root certificate as PEM ("Base64 encoded, CER") and point at that file.`,
    );
  }

  const count = countCertificates(pem);

  if (count === 0) {
    throw new Error(
      `"${trimmed}" has PEM headers but no parsable certificate between them. Re-export the root certificate as PEM.`,
    );
  }

  return pem;
}

/**
 * The `ca` option for one request: Node's own roots plus the file's contents.
 *
 * Both a bundle string and a list are accepted by `tls.ConnectionOptions`; a list is
 * used so the extra PEM is a distinct entry, which keeps the shipped roots intact
 * however the file is formatted.
 */
export function caList(pem: string): string[] {
  return [...rootCertificates, pem];
}

const CERTIFICATE_MARKER = "-----BEGIN";

/** One certificate of a bundle, with its body captured. */
const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

/**
 * Counts the certificates in a bundle, which may legitimately hold a chain
 * (issuing CA and root). A block with nothing between its markers is a truncated
 * or mangled export rather than a certificate, so it does not count.
 */
function countCertificates(pem: string): number {
  let count = 0;

  for (const [, body] of pem.matchAll(CERTIFICATE_BLOCK)) {
    if (body.trim()) {
      count += 1;
    }
  }

  return count;
}
