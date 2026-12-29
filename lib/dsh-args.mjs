import crypto from "node:crypto";

function canonicalize(value) {
  if (Array.isArray(value)) return value.map((v) => canonicalize(v));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * JSON-normalized argument digest for DSH gray pending/permit matching.
 * Object key order and undefined object properties are normalized; arrays keep
 * their order. Raw values are never persisted by this helper.
 */
export function dshArgumentInfo(rawArgs) {
  const value = rawArgs === undefined ? {} : rawArgs;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "arguments must be an object" };
  let canonical;
  try {
    const json = JSON.stringify(canonicalize(value));
    if (json === undefined) return { ok: false, reason: "arguments are not JSON-serializable" };
    canonical = JSON.stringify(JSON.parse(json));
  } catch (e) { return { ok: false, reason: String(e?.message || e) }; }
  const sha256 = crypto.createHash("sha256").update(canonical).digest("hex");
  const count = Object.keys(value).filter((k) => value[k] !== undefined).length;
  return { ok: true, sha256, count, argSummary: Object.freeze({ count, sha256 }) };
}
