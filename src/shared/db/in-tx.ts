import type { Tx } from './executor.js';

/**
 * A step a caller asks a shared money action to run INSIDE its transaction, after the action's own writes. An
 * admin route uses it to write its audit row, so the trail commits or rolls back with the change it describes.
 * If it throws, the whole action is rolled back.
 */
export type InTx = (tx: Tx) => Promise<void>;
