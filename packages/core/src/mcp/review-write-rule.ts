/**
 * The review-write boundary, stated once on every Account issue write tool
 * (`github_*`, `linear_*`, `abletime_*` comment / update). Tool descriptions
 * reach every agent, including a Cursor orchestrator and an app outside
 * Sideboard, so prompts do not restate it.
 */
export const REVIEW_WRITE_RULE =
  'After a review, call this only when the person asked to post: the author sees it immediately.';
