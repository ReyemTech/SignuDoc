/**
 * What a sender can still download before a finished envelope is deleted.
 * Only a completed envelope has a signed PDF; a declined or voided one has
 * just its certificate (issue #235).
 */
export function describeFilesToKeep(envelopeStatus: string): string {
  return envelopeStatus === "completed"
    ? "the signed PDF and the certificate"
    : "the certificate";
}

/** "them" for the two files of a completed envelope, "it" for one. */
export function keepPronoun(envelopeStatus: string): "it" | "them" {
  return envelopeStatus === "completed" ? "them" : "it";
}
