/**
 * What makes a pull request's CI alert one alert (docs/system/attention.md,
 * "One owner per pull request"). Stored on every chat that carries the PR.
 */
export interface PrAlertFields {
  /**
   * The head commit (`headRefOid`) its failing checks were read on: `prChecksFailed`
   * belongs to it, and a CI alert is keyed by (PR, this SHA). A newer head in the
   * PR metadata leaves the PR not failed until its own checks are read.
   */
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
  /**
   * CI verdict on that head from `statusCheckRollup`: true once a check failed,
   * false while checks pass or are still running, null when not read.
   */
  checksFailed?: boolean | null;
}
