/**
 * What makes a pull request's CI alert one alert (docs/system/attention.md,
 * "One owner per pull request"). Stored on every chat that carries the PR.
 */
export interface PrAlertFields {
  /** The PR's head commit (`headRefOid`) at the last CI read. A CI alert is keyed by (PR, this SHA). */
  prHeadSha?: string | null;
  /**
   * The chat that opened or adopted the PR: Land, or `prOwnerForSync` when the
   * sync first sees the URL. Failing CI alerts on it (`prOwnerOf`) while it is
   * live and carries the PR. Chat tabs copy it.
   */
  prOwnerThreadId?: string | null;
}

/** `gh pr view` fields the CI alert needs. */
export interface PrHeadMeta {
  /** Head commit (`headRefOid`) when fetched. */
  headSha?: string | null;
}
