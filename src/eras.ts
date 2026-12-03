/**
 * The era tag in front of a block chain sync delivers: the block bytes are
 * `[tag, block]`, as `encodeDiskHfcBlock` in ouroboros-consensus writes them.
 * Byron has two tags, one for epoch boundary blocks and one for regular blocks.
 */
export const BLOCK_ERA_BYRON_EBB = 0;
export const BLOCK_ERA_BYRON = 1;
export const BLOCK_ERA_SHELLEY = 2;
export const BLOCK_ERA_ALLEGRA = 3;
export const BLOCK_ERA_MARY = 4;
export const BLOCK_ERA_ALONZO = 5;
export const BLOCK_ERA_BABBAGE = 6;
export const BLOCK_ERA_CONWAY = 7;
export const BLOCK_ERA_DIJKSTRA = 8;

/**
 * The era index of a transaction, as local tx monitor returns it and
 * `submitTransaction` takes it: `[index, #6.24(tx)]`. It is the hard fork era
 * index, one per era, starting from Byron.
 */
export const TX_ERA_BYRON = 0;
export const TX_ERA_SHELLEY = 1;
export const TX_ERA_ALLEGRA = 2;
export const TX_ERA_MARY = 3;
export const TX_ERA_ALONZO = 4;
export const TX_ERA_BABBAGE = 5;
export const TX_ERA_CONWAY = 6;
export const TX_ERA_DIJKSTRA = 7;
