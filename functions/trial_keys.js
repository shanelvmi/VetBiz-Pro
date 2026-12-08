"use strict";

// BE1c-3: one free trial per person (BACKEND_AUDIT finding 7, second half).
//
// What is compared: the owner's email and phone number, each normalised and
// then stored ONLY as a salted HMAC (the key is the TRIAL_KEY_SECRET Functions
// secret, never in the repo). The value itself is never written anywhere, so
// trialKeys can say "this email has had a trial" but never which email.
//
// Collections, all server-only (no rule matches them, so the app can neither
// read nor write them):
//   trialKeys/{hmac}     { kind: "email"|"phone", uid, at, exception?, ... }
//                        kept indefinitely: deleting a facility or an account
//                        does not give a second trial (owner decision).
//   trialAttempts/{auto} { at, email: bool, phone: bool } - a refused
//                        registration: which kind matched, never the value.
//   ownerTrials/{uid}    { trialEndsAt, at } - the person's one trial end;
//                        a facility added later gets this end, not a new one.

const { createHmac } = require("crypto");

const TRIAL_KEYS = "trialKeys";
const TRIAL_ATTEMPTS = "trialAttempts";
const OWNER_TRIALS = "ownerTrials";

// The app's AppDefaults.countryCallingCode.
const COUNTRY_CALLING_CODE = "255";

// Shown as it is by the app only when it has no sentence of its own; the
// app maps the refusal by details.reason (MembershipService.errorMessage).
const TRIAL_USED_MESSAGE = "This email or phone number has already had a free trial. Contact support to continue.";
const TRIAL_USED_REASON = "trialUsed";

/**
 * Lower case; for gmail.com and googlemail.com (one mailbox for both), the
 * dots and a +tag of the name dropped, as Gmail itself ignores them. Other
 * providers treat them differently, so they are left as typed. Null when it
 * isn't an email.
 */
function normalizeEmail(email) {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0 || at === e.length - 1) return null;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.split("+")[0].replace(/\./g, "");
    domain = "gmail.com";
    if (!local) return null;
  }
  return `${local}@${domain}`;
}

/**
 * The app's ClientDuplicateMatcher.phoneKey, line for line: digits only, a
 * leading 00 dropped, then 255 (12 digits) or a leading 0 (10 digits)
 * dropped, so 0712 345 678 and +255 712 345 678 are one number. Null under 7
 * digits. Both are tested against test/fixtures/phone_key_cases.json.
 */
function phoneKey(phone) {
  if (typeof phone !== "string") return null;
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.substring(2);
  if (digits.length < 7) return null;
  if (digits.length === 12 && digits.startsWith(COUNTRY_CALLING_CODE)) return digits.substring(COUNTRY_CALLING_CODE.length);
  if (digits.length === 10 && digits.startsWith("0")) return digits.substring(1);
  return digits;
}

/** The stored id for one normalised value: HMAC-SHA256, hex. */
function trialKeyId(secret, kind, normalised) {
  return createHmac("sha256", secret).update(`${kind}:${normalised}`).digest("hex");
}

/** The keys of an email and a phone number, each left out when it has none. */
function trialKeysOf(secret, { email, phone }) {
  const keys = [];
  const e = normalizeEmail(email);
  if (e) keys.push({ kind: "email", id: trialKeyId(secret, "email", e) });
  const p = phoneKey(phone);
  if (p) keys.push({ kind: "phone", id: trialKeyId(secret, "phone", p) });
  return keys;
}

/**
 * For the registration log line: a short keyed tag of the caller's IP hash,
 * so registrations from one network can be counted in the logs without the
 * address, or even its plain hash, being written anywhere. Keyed with the
 * secret, so it can't be reversed by hashing every IPv4 address.
 */
function ipTag(secret, ipHash) {
  if (!ipHash) return null;
  return createHmac("sha256", secret).update(`ip:${ipHash}`).digest("hex").slice(0, 12);
}

const ATTEMPTS_SHOWN = 50;

/**
 * The operator console's trial tools (Platform Admin only): one callable,
 * manageTrialKeys({ action, email?, phone? }).
 *   attempts  the latest refused registrations: when, and whether the email
 *             or the phone matched - never the values.
 *   lookup    whether a typed email and/or phone has had a trial.
 *   grant     one more trial for that email or phone; used up by the next
 *             registration that matches it.
 *   clear     forget that email or phone altogether.
 * Every action asks who is calling first, before reading anything else.
 */
function createConsole({ db, HttpsError, FieldValue, trialSecret }) {
  async function assertPlatformAdmin(request) {
    if (!request.auth) throw new HttpsError("unauthenticated", "You must be signed in to do this.");
    const pa = await db.collection("platform_admins").doc(request.auth.uid).get();
    if (!pa.exists) throw new HttpsError("permission-denied", "Only a Platform Admin can do this.");
    return request.auth.uid;
  }

  function secretOrRefuse() {
    const secret = trialSecret();
    if (!secret) {
      console.error("manageTrialKeys: TRIAL_KEY_SECRET is not set");
      throw new HttpsError("internal", "Not available right now.");
    }
    return secret;
  }

  // The typed values as keys; each one given must be a real email / number.
  function keysOf(data, { one }) {
    const email = data && typeof data.email === "string" && data.email.trim() ? data.email : null;
    const phone = data && typeof data.phone === "string" && data.phone.trim() ? data.phone : null;
    if (!email && !phone) throw new HttpsError("invalid-argument", "Enter an email or a phone number.");
    if (one && email && phone) throw new HttpsError("invalid-argument", "Enter an email or a phone number, not both.");
    if (email && !normalizeEmail(email)) throw new HttpsError("invalid-argument", "Enter a valid email address.");
    if (phone && !phoneKey(phone)) throw new HttpsError("invalid-argument", "Enter a valid phone number.");
    const keys = trialKeysOf(secretOrRefuse(), { email, phone });
    return keys.map((k) => ({ ...k, ref: db.collection(TRIAL_KEYS).doc(k.id) }));
  }

  const iso = (t) => (t && typeof t.toDate === "function" ? t.toDate().toISOString() : null);

  async function manageTrialKeys(request) {
    const callerUid = await assertPlatformAdmin(request);
    const data = request.data || {};
    switch (data.action) {
      case "attempts": {
        const snap = await db.collection(TRIAL_ATTEMPTS).orderBy("at", "desc").limit(ATTEMPTS_SHOWN).get();
        return {
          attempts: snap.docs.map((d) => {
            const a = d.data();
            return { at: iso(a.at), email: a.email === true, phone: a.phone === true };
          }),
        };
      }
      case "lookup": {
        const keys = keysOf(data, { one: false });
        const out = {};
        for (const k of keys) {
          const snap = await k.ref.get();
          const held = snap.exists ? snap.data() : null;
          out[k.kind] = {
            used: Boolean(held && held.uid),
            at: held ? iso(held.at) : null,
            exception: Boolean(held && held.exception === true),
          };
        }
        return out;
      }
      case "grant": {
        const [k] = keysOf(data, { one: true });
        await k.ref.set(
          { kind: k.kind, exception: true, exceptionGrantedAt: FieldValue.serverTimestamp(), exceptionGrantedBy: callerUid },
          { merge: true }
        );
        return { kind: k.kind, exception: true };
      }
      case "clear": {
        const [k] = keysOf(data, { one: true });
        await k.ref.delete();
        return { kind: k.kind, cleared: true };
      }
      default:
        throw new HttpsError("invalid-argument", "Unknown action.");
    }
  }

  return { manageTrialKeys };
}

module.exports = {
  createConsole,
  ATTEMPTS_SHOWN,
  TRIAL_KEYS,
  TRIAL_ATTEMPTS,
  OWNER_TRIALS,
  TRIAL_USED_MESSAGE,
  TRIAL_USED_REASON,
  normalizeEmail,
  phoneKey,
  trialKeyId,
  trialKeysOf,
  ipTag,
};
