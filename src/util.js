'use strict';
const crypto = require('crypto');

/**
 * Recursively key-sort an object (arrays keep their order — order is
 * semantically meaningful for arrays like `packages` and `evidenceRefs`,
 * only OBJECT key order is arbitrary in JSON).
 */
function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

/** Compact, key-sorted JSON string. */
function canonicalStringify(value) {
  return JSON.stringify(canonicalize(value));
}

/** sha256 hex digest of the canonical JSON form of `value`. */
function hashJson(value) {
  return crypto.createHash('sha256').update(canonicalStringify(value)).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = { canonicalize, canonicalStringify, hashJson, nowIso };
