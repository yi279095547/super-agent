/**
 * Shared JSON projection helpers for durable records.
 *
 * DSH tool results must be lossless JSON: an object property whose value is
 * `undefined` makes the whole result invalid. Stored records go through zod
 * schemas that materialize optional properties as `undefined`, so every value
 * crossing the tool boundary is projected through a JSON round-trip here.
 * @module dsh-super-agent/json
 */

/**
 * Return a detached lossless-JSON copy of a value.
 * @template T
 * @param {T} value
 * @returns {T | undefined}
 */
export function losslessJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}
