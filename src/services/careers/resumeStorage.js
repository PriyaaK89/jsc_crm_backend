// NEW (careers) — resume files in the EXISTING MinIO bucket (MINIO_BUCKET), under
// hr/careers/resumes/ only.
//
//  - Uses the existing client (config/minio.js) and bucket. utils/fileUpload.js is not used
//    or changed, so no other upload type can write here and existing uploads are unchanged.
//  - Keys hold no personal data: hr/careers/resumes/YYYY/MM/<random uuid>.<ext>
//  - Never a link: no presigned or public URL is made for a resume; the backend streams it.
//  - Fails closed: the bucket policy is READ (never written). If anonymous users could read
//    objects under the prefix (an Allow for "*" without a matching Deny), uploads are refused.
//  - Delete is limited to keys under the prefix (clean-up of a file just uploaded).
const crypto = require("crypto");
const minioClient = require("../../config/minio");

const PREFIX = "hr/careers/resumes/";
const OK_TTL_MS = 5 * 60 * 1000; // a "private" verdict is reused for 5 minutes
const FAIL_TTL_MS = 30 * 1000; // a failed check is retried after 30 seconds

class StorageNotPrivateError extends Error {
  constructor(reason) {
    super(`Resume storage is not private: ${reason}`);
    this.reason = reason;
  }
}

const bucket = () => process.env.MINIO_BUCKET;

// ------------------------------------------------------------------ policy evaluation
const toList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

const isAnonymous = (principal) => {
  if (principal === "*") return true;
  if (principal && typeof principal === "object") {
    return toList(principal.AWS).includes("*") || toList(principal.CanonicalUser).includes("*");
  }
  return false;
};

const wildcardMatch = (pattern, value) => {
  const re = new RegExp(
    `^${String(pattern)
      .split("")
      .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")}$`,
  );
  return re.test(value);
};

const actionCovers = (actions, wanted) =>
  toList(actions).some((a) => wildcardMatch(String(a).toLowerCase(), wanted.toLowerCase()));

const resourceCovers = (resources, arn) => toList(resources).some((r) => wildcardMatch(r, arn));

// true when an anonymous user could GET an object under the prefix
const anonymousCanRead = (policyText, bucketName) => {
  if (!policyText || !String(policyText).trim()) return false;
  let policy;
  try {
    policy = typeof policyText === "string" ? JSON.parse(policyText) : policyText;
  } catch (e) {
    return true; // unreadable policy: treat as public (fail closed)
  }
  const probe = `arn:aws:s3:::${bucketName}/${PREFIX}0000/00/probe.pdf`;
  const statements = toList(policy.Statement);
  const covers = (st) =>
    isAnonymous(st.Principal) && actionCovers(st.Action, "s3:GetObject") && resourceCovers(st.Resource, probe);
  // a Deny counts only when it is unconditional; an Allow counts even with conditions
  const denied = statements.some((st) => st.Effect === "Deny" && !st.Condition && covers(st));
  if (denied) return false;
  return statements.some((st) => st.Effect === "Allow" && covers(st));
};

// ------------------------------------------------------------------ privacy check (cached)
let cache = { at: 0, ok: false, reason: "not checked", ttl: 0 };

const checkPrivate = async ({ force = false } = {}) => {
  const now = Date.now();
  if (!force && now - cache.at < cache.ttl) {
    if (cache.ok) return true;
    throw new StorageNotPrivateError(cache.reason);
  }
  const name = bucket();
  let ok = false;
  let reason = "";
  try {
    if (!name) {
      reason = "MINIO_BUCKET is not set";
    } else {
      let policyText = "";
      try {
        policyText = await minioClient.getBucketPolicy(name);
      } catch (e) {
        if (e && (e.code === "NoSuchBucketPolicy" || /NoSuchBucketPolicy/i.test(String(e.message)))) {
          policyText = ""; // no policy = private
        } else {
          throw e;
        }
      }
      if (anonymousCanRead(policyText, name)) {
        reason = `bucket "${name}" allows anonymous read of ${PREFIX}`;
      } else {
        ok = true;
      }
    }
  } catch (e) {
    reason = `could not read the bucket policy (${e && (e.code || e.message)})`;
  }
  cache = { at: now, ok, reason, ttl: ok ? OK_TTL_MS : FAIL_TTL_MS };
  if (!ok) {
    console.error(`[careers] resume uploads blocked: ${reason}`);
    throw new StorageNotPrivateError(reason);
  }
  return true;
};
const resetPrivacyCache = () => {
  cache = { at: 0, ok: false, reason: "not checked", ttl: 0 };
};

// ------------------------------------------------------------------ objects
const isResumeKey = (key) =>
  typeof key === "string" && key.startsWith(PREFIX) && !key.includes("..") && /^[\w/.-]+$/.test(key);

const newKey = (ext, date = new Date()) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${PREFIX}${y}/${m}/${crypto.randomUUID()}.${ext}`;
};

// stores the buffer; returns the object key
const upload = async (buffer, ext, mime) => {
  await checkPrivate();
  const key = newKey(ext);
  await minioClient.putObject(bucket(), key, buffer, buffer.length, { "Content-Type": mime });
  return key;
};

// readable stream of a stored resume
const openStream = async (key) => {
  if (!isResumeKey(key)) throw new Error("Invalid resume key");
  return minioClient.getObject(bucket(), key);
};

// clean-up of a file this module uploaded (never anything outside the prefix)
const remove = async (key) => {
  if (!isResumeKey(key)) return false;
  try {
    await minioClient.removeObject(bucket(), key);
    return true;
  } catch (e) {
    console.error("[careers] could not remove resume after a failed save:", e && e.message);
    return false;
  }
};

module.exports = {
  PREFIX,
  StorageNotPrivateError,
  anonymousCanRead,
  checkPrivate,
  resetPrivacyCache,
  isResumeKey,
  newKey,
  upload,
  openStream,
  remove,
};
