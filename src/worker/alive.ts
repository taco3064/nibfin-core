// The sign of life between a host and the Worker, used by both ends: the text a host
// sends while it runs, and how long the Worker counts it as connected without one.

/**
 * The sign of life, which is also the Worker's offer to take it and Cloudflare's
 * automatic answer to it. Cloudflare compares the exact text, and hosts and Workers of
 * different versions meet, so these bytes must never change.
 */
export const aliveMessage = '{"type":"alive"}';

/**
 * How long after its last sign of life a host still counts as connected. A host sends
 * one every 25 s, so a live host must miss about four before it is dropped.
 */
export const aliveLimitMs = 100_000;
