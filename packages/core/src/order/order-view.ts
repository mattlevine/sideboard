/**
 * Fleet order of operations. Pure view of a plan: rows, the diagram, and the
 * plan map. Persistence lives in `order.ts`.
 *
 * Do not re-export order-check / order-spend here — those pull Node (git/run,
 * execa) and would blank the desktop renderer via the @sideboard/order-view alias.
 */
export * from './order-model.js';
export * from './order-present.js';
export * from './order-board.js';
