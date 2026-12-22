/**
 * @detektive/schema — the review-result contract shared by the CLI/Action,
 * the backend, and the dashboard. This is the keystone: one source of truth
 * for the shape of a review, a finding, a fix, a suppression, and API errors.
 *
 * Browser-safe: Node-only helpers live under `@detektive/schema/node`.
 */
export * from './primitives.js';
export * from './problem.js';
export * from './finding.js';
export * from './review.js';
export * from './suppression.js';
export * from './inline.js';
