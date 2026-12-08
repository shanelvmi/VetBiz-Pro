"use strict";

const { createHash } = require("crypto");
const trialKeys = require("./trial_keys");

/**
 * MEMBERSHIP - everything that decides WHO belongs to WHICH facility, and in
 * what role.
 *
 * Why this lives on the server: the app talks to the database directly, so
 * the security rules are the only thing standing between a hostile client
 * and the data. While a person's profile (role, status, the list of
 * facilities they belong to) could be written by the app, a person could
 * simply write themselves into any facility whose id they knew, mark
 * themselves approved, or hand themselves a longer subscription. So the app
 * no longer writes any of it. It asks one of the functions below, which
 * checks who is asking and what they're entitled to, and does the write with
 * the Admin SDK. The rules then only have to READ membership, never trust a
 * claim about it.
 *
 * Everything is built by create(deps) with its dependencies injected, so the
 * same code that runs in production is unit tested against a fake database
 * (see test/membership.test.js).
 */

const FACILITY_TYPES = ["Agrovet", "Vet Clinic", "Vet Hospital", "Ambulatory Vet", "Other"];

// RW2b2: with "Other" the owner says in their own words what the facility
// is (typeDetail, shown instead of "Other"). The app applies the same rule
// (lib/constants/facility_types.dart). Letters of any language, digits,
// spaces and . , & ' - only: it is shown on screens and receipts.
const TYPE_DETAIL_MIN = 2;
const TYPE_DETAIL_MAX = 40;
const TYPE_DETAIL_PATTERN = /^[\p{L}\p{N} .,&'-]+$/u;

// The detail for a facility of this type, trimmed, or null when there is
// none to keep: any type but Other ignores it, and an absent one is allowed
// (apps from before RW2b2 send none). A detail that is sent is checked.
function cleanTypeDetail(type, value, invalid) {
  if (type !== "Other" || value === undefined || value === null) return null;
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length < TYPE_DETAIL_MIN) throw invalid("Describe your facility type.");
  if (text.length > TYPE_DETAIL_MAX) throw invalid(`Describe your facility type in ${TYPE_DETAIL_MAX} characters or fewer.`);
  if (!TYPE_DETAIL_PATTERN.test(text)) {
    throw invalid("Describe your facility type with letters, digits, spaces and . , & ' - only.");
  }
  return text;
}

// Only an Other facility's detail is kept (copied from its data).
function typeDetailOf(data) {
  return data && data.type === "Other" && typeof data.typeDetail === "string" && data.typeDetail ? data.typeDetail : null;
}

// Invite codes are read aloud over the phone and typed on small keyboards, so
// they leave out look-alike characters (0/O, 1/I/L). Facility codes are just
// identifiers, so they don't need to.
const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const FACILITY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const INVITE_CODE_LENGTH = 6;
const FACILITY_CODE_LENGTH = 8;
const INVITE_VALIDITY_MS = 48 * 60 * 60 * 1000;

const DEFAULT_TRIAL_DAYS = 14;
const DEFAULT_MAX_FACILITIES = 6;

// Tanzania has no daylight saving, so a fixed offset is exact. A trial ends
// at the end of a local day, as the app has always computed it.
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;

const INVALID_INVITE_MESSAGE = "Invalid, expired, or already-used invite code";

// P1: invite-code rate limiting. After this many FAILED codes within the
// window the caller is refused (resource-exhausted) until the window, counted
// from the first failure, has passed. A success clears the count.
const INVITE_ATTEMPT_LIMIT = 5;
const INVITE_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const TOO_MANY_INVITE_ATTEMPTS_MESSAGE = "Too many wrong invite codes. Wait 15 minutes and try again.";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// A caller with no account is counted by IP, stored only as this hash: the
// raw address is never written anywhere.
function hashIp(ip) {
  if (typeof ip !== "string" || ip.length === 0) return null;
  return createHash("sha256").update(`vetbiz-invite-attempts:${ip}`).digest("hex");
}

/** "jk7 2p4", "JK7-2P4" and "jk72p4" are all the same code. */
function normalizeInviteCode(input) {
  if (typeof input !== "string") return null;
  const code = input.replace(/[\s-]/g, "").toUpperCase();
  return code.length === INVITE_CODE_LENGTH ? code : null;
}

/** The end of the day, East Africa Time, [days] from [now]. */
function trialExpiry(now, days) {
  const shifted = new Date(now.getTime() + days * 24 * 60 * 60 * 1000 + EAT_OFFSET_MS);
  return new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 23, 59, 59) - EAT_OFFSET_MS
  );
}

/** Why an invite can't be used, or null if it can. */
function inviteProblem(invite, now) {
  if (!invite) return "missing";
  if (invite.usedAt != null) return "used";
  const expiresAt = invite.expiresAt && typeof invite.expiresAt.toDate === "function" ? invite.expiresAt.toDate() : null;
  if (!expiresAt || now.getTime() > expiresAt.getTime()) return "expired";
  if (typeof invite.facilityId !== "string" || invite.facilityId.length === 0) return "broken";
  return null;
}

// A member's copy of one facility, on their profile: id, name and type only
// (and an Other facility's typeDetail, RW2b2). The facility's code is NOT
// copied (E4b, b3): profiles are read by other admins, and the code lives on
// the facility document, which only its members can read.
function facilityEntry(facilityId, data) {
  const entry = {
    facilityId,
    name: (data && data.name) || "",
    type: (data && data.type) || "",
  };
  const typeDetail = typeDetailOf(data);
  if (typeDetail) entry.typeDetail = typeDetail;
  return entry;
}

// What the app is told about a facility's type: the type, and the detail
// only when there is one (so older results keep their exact shape).
function typeResult(type, typeDetail) {
  return typeDetail ? { facilityType: type || "", facilityTypeDetail: typeDetail } : { facilityType: type || "" };
}

function isActiveAdmin(user) {
  return !!user && user.role === "admin" && (user.status || "active") !== "deactivated";
}

function idsOf(user) {
  return Array.isArray(user && user.facilityIds) ? user.facilityIds : [];
}

// APPROVE / REJECT / DEACTIVATE / REACTIVATE: what state each needs, where it
// leads, and what to call it in the person's history.
const STATUS_ACTIONS = {
  approve: { from: "pending", to: "active", history: "approved" },
  reject: { from: "pending", to: "rejected", history: "rejected" },
  deactivate: { from: "active", to: "deactivated", history: "deactivated" },
  reactivate: { from: "deactivated", to: "active", history: "reactivated" },
};
const HISTORY_LIMIT = 30;

// Said plainly, because the usual cause is a stale screen: someone else (or
// this same person, a moment ago) already did it.
function wrongStateMessage(action, current) {
  if (action === "approve" || action === "reject") {
    if (current === "active") return "This assistant has already been approved.";
    if (current === "deactivated") return "This assistant is deactivated - reactivate them instead.";
    return "This assistant isn't waiting for approval.";
  }
  if (action === "deactivate") {
    if (current === "deactivated") return "This assistant is already deactivated.";
    return "This assistant hasn't been approved yet.";
  }
  if (current === "active") return "This assistant is already active.";
  return "This assistant hasn't been approved yet - approve them instead.";
}

// What the Notifications screen shows. These are for the facility's ADMINS only
// (audience "admins"): an assistant has no use for "someone is waiting for
// approval", and one who joins later shouldn't find the owner's old notices.
//
// (There is deliberately NO stored "your trial has started" notice any more.
// The trial is announced by a live row the app builds itself from the
// facility's subscription - see SubscriptionProvider.trialInfoNotice - because
// a stored notice was written once, only for admins, only for new accounts, so
// every existing account and every assistant still got a blinking bell with no
// message, and a stored one would only duplicate the live row.)
function pendingAssistantNotification(assistantUid, assistantName, facilityName, alreadyRegistered) {
  return {
    type: "assistantPending",
    title: "New assistant waiting for approval",
    message: alreadyRegistered
      ? `${assistantName} has asked to join ${facilityName} with your invite code and is waiting for your approval. Open Team Members to approve them.`
      : `${assistantName} has registered with your invite code and is waiting for your approval. Open Team Members to approve them.`,
    audience: "admins",
    relatedEntityType: "assistant",
    relatedEntityId: assistantUid,
  };
}

// ---------------------------------------------------------------------------

// trialSecret (BE1c-3): returns the TRIAL_KEY_SECRET value, read only when a
// registration needs it (index.js binds the secret to registerOwner).
function create({ db, auth, FieldValue, Timestamp, HttpsError, randomInt, now = () => new Date(), trialSecret = () => "" }) {
  // Firebase Auth (admin.auth()): C2 needs it, so it is required rather than
  // quietly skipped when missing.
  if (!auth) throw new Error("membership.create needs auth");
  const invalid = (message) => new HttpsError("invalid-argument", message);

  function requireAuth(context) {
    if (!context || !context.auth) {
      throw new HttpsError("unauthenticated", "You must be signed in to do this.");
    }
    return context.auth.uid;
  }

  function emailOf(context) {
    return (context.auth.token && context.auth.token.email) || "";
  }

  function cleanText(value, label, min, max) {
    if (typeof value !== "string") throw invalid(`${label} is required.`);
    const text = value.trim();
    if (text.length < min) throw invalid(`${label} is required.`);
    if (text.length > max) throw invalid(`${label} is too long.`);
    return text;
  }

  // Digits with the usual separators, 9 to 15 digits in all - the same rule
  // the registration form applies, so a number the form accepts is accepted.
  function cleanPhone(value) {
    const phone = cleanText(value, "Phone number", 1, 32);
    const digits = phone.replace(/\D/g, "").length;
    if (!/^[0-9+\-\s().]+$/.test(phone) || digits < 9 || digits > 15) {
      throw invalid("Enter a valid phone number.");
    }
    return phone;
  }

  function cleanFacilityType(value) {
    if (typeof value !== "string" || !FACILITY_TYPES.includes(value)) {
      throw invalid("Choose a valid facility type.");
    }
    return value;
  }

  function cleanId(value, label) {
    if (typeof value !== "string" || value.length === 0 || value.length > 128 || value.includes("/")) {
      throw invalid(`${label} is required.`);
    }
    return value;
  }

  // Optional. Anything that isn't an https link is dropped rather than stored.
  function cleanAvatarUrl(value) {
    if (typeof value !== "string") return "";
    const url = value.trim();
    return url.startsWith("https://") && url.length <= 1500 ? url : "";
  }

  function randomCode(alphabet, length) {
    let out = "";
    for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
    return out;
  }

  async function loadConfig() {
    const snap = await db.collection("platform_config").doc("settings").get();
    const data = snap.exists ? snap.data() || {} : {};
    const trialDays = Number(data.trialDays);
    const maxFacilities = Number(data.maxFacilitiesPerAdmin);
    return {
      trialDays: trialDays > 0 ? Math.floor(trialDays) : DEFAULT_TRIAL_DAYS,
      maxFacilities: maxFacilities > 0 ? Math.floor(maxFacilities) : DEFAULT_MAX_FACILITIES,
    };
  }

  // The caller must be an active Admin of this facility, or a Platform Admin.
  async function assertCanManageFacility(uid, facilityId, what) {
    const snap = await db.collection("users").doc(uid).get();
    const user = snap.exists ? snap.data() : null;
    if (isActiveAdmin(user) && idsOf(user).includes(facilityId)) return user;
    const pa = await db.collection("platform_admins").doc(uid).get();
    if (pa.exists) return user;
    throw new HttpsError("permission-denied", `You can only ${what} for a facility you administer.`);
  }

  // ======================================================================
  // CHECK AN INVITE CODE - callable by anyone, signed in or not
  // ======================================================================
  //
  // The registration screen has to check a code BEFORE the person has an
  // account, so this can't require sign-in. It used to be a public read of
  // the invite document itself, which also let anyone LIST every invite and
  // collect every business's facility id. Here the answer is only whether the
  // code works, and the facility's name and type to show "you're joining X" -
  // never the facility id.
  // NOTIFICATIONS. Written here, by the server, for two reasons: the app can't
  // create them (the security rules refuse it), and written at the moment the
  // thing happens they exist exactly once. The bell used to blink for a new
  // pending assistant from a live watcher of its own while the Notifications
  // list stayed empty, because nothing ever wrote one.
  //
  // Best-effort: a notification that can't be written must never undo the
  // registration it's about.
  async function notify(facilityId, notification) {
    try {
      await db
        .collection("facilities")
        .doc(facilityId)
        .collection("notifications")
        .add({ ...notification, createdAt: FieldValue.serverTimestamp() });
    } catch (e) {
      console.warn(`Could not write a ${notification.type} notification for ${facilityId}: ${e && e.message}`);
    }
  }

  // The "waiting for approval" notice is about a DECISION - so once the decision
  // has been made (approved or rejected), or the person has left, it goes. It
  // used to sit there saying "waiting" about someone already dealt with,
  // because nothing ever connected the decision back to the notice.
  //
  // Removes only THAT person's notice in THAT facility: another assistant's
  // notice, other kinds of notice and other facilities are left alone. The
  // record of what was decided isn't lost - it's in the Activity Log and in
  // the person's own history.
  //
  // Best-effort, like writing one: failing to tidy a notice must never undo (or
  // fail) the decision it follows.
  async function clearPendingNotices(facilityId, assistantUid) {
    if (!facilityId) return;
    try {
      const found = await db
        .collection("facilities")
        .doc(facilityId)
        .collection("notifications")
        .where("type", "==", "assistantPending")
        .where("relatedEntityId", "==", assistantUid)
        .get();
      await Promise.all(found.docs.map((d) => d.ref.delete()));
    } catch (e) {
      console.warn(`Could not clear the approval notice for ${assistantUid} in ${facilityId}: ${e && e.message}`);
    }
  }

  // ======================================================================
  // INVITE-CODE RATE LIMITING (P1)
  // ======================================================================
  //
  // A 6-character code can be guessed by trying many, so every callable that
  // takes one counts the caller's FAILED codes in inviteAttempts/{key}, a
  // server-only collection (no rule matches it, so clients can't read or
  // write it). The key is the uid when signed in, otherwise the IP hash that
  // index.js passes as context.ipHash; with neither there is nothing to count
  // by, and no limit. The check runs BEFORE the code is looked up, so a
  // refusal says nothing about the code.
  function attemptKey(context) {
    if (context && context.auth && context.auth.uid) return `uid_${context.auth.uid}`;
    if (context && typeof context.ipHash === "string" && context.ipHash) return `ip_${context.ipHash}`;
    return null;
  }

  const attemptsRef = (key) => db.collection("inviteAttempts").doc(key);

  // The window's start, while it is still open; null once it has passed.
  function openWindowStart(attempts, at) {
    const start = attempts && attempts.windowStart && typeof attempts.windowStart.toDate === "function"
      ? attempts.windowStart.toDate()
      : null;
    return start && at.getTime() - start.getTime() < INVITE_ATTEMPT_WINDOW_MS ? start : null;
  }

  async function assertInviteAttemptsLeft(key) {
    if (!key) return;
    const snap = await attemptsRef(key).get();
    const attempts = snap.exists ? snap.data() : null;
    if (openWindowStart(attempts, now()) && (attempts.failures || 0) >= INVITE_ATTEMPT_LIMIT) {
      throw new HttpsError("resource-exhausted", TOO_MANY_INVITE_ATTEMPTS_MESSAGE);
    }
  }

  // Best-effort, like notify(): the caller's answer is the same either way.
  async function recordInviteFailure(key) {
    if (!key) return;
    try {
      await db.runTransaction(async (tx) => {
        const ref = attemptsRef(key);
        const snap = await tx.get(ref);
        const attempts = snap.exists ? snap.data() : null;
        const at = now();
        const start = openWindowStart(attempts, at);
        tx.set(ref, start
          ? { failures: (attempts.failures || 0) + 1, windowStart: attempts.windowStart }
          : { failures: 1, windowStart: Timestamp.fromDate(at) });
      });
    } catch (e) {
      console.warn(`Could not count a failed invite code for ${key}: ${e && e.message}`);
    }
  }

  async function clearInviteFailures(key) {
    if (!key) return;
    try {
      await attemptsRef(key).delete();
    } catch (e) {
      console.warn(`Could not clear the failed invite codes for ${key}: ${e && e.message}`);
    }
  }

  // Runs a join with the limit: refused while locked out, a wrong code
  // (INVALID_INVITE_MESSAGE) counted, a success clearing the count. Other
  // refusals (no profile, already in a facility, a bad name) are not guesses
  // and are not counted.
  async function withInviteAttempts(context, join) {
    const key = attemptKey(context);
    await assertInviteAttemptsLeft(key);
    try {
      const result = await join();
      await clearInviteFailures(key);
      return result;
    } catch (e) {
      if (e && e.code === "failed-precondition" && e.message === INVALID_INVITE_MESSAGE) await recordInviteFailure(key);
      throw e;
    }
  }

  async function checkInviteCode(data, context) {
    const key = attemptKey(context);
    await assertInviteAttemptsLeft(key);
    const code = normalizeInviteCode(data && data.code);
    const snap = code ? await db.collection("inviteCodes").doc(code).get() : null;
    const invite = snap && snap.exists ? snap.data() : null;
    if (inviteProblem(invite, now())) {
      await recordInviteFailure(key);
      return { valid: false };
    }
    await clearInviteFailures(key);
    return {
      valid: true,
      facilityName: invite.facilityName || "",
      ...typeResult(invite.facilityType, typeDetailOf({ type: invite.facilityType, typeDetail: invite.facilityTypeDetail })),
    };
  }

  // ======================================================================
  // REGISTER AN OWNER
  // ======================================================================
  //
  // Creates the person's profile and their first facility(ies) in one
  // transaction: all of it, or none. The trial end and the facility limit
  // are worked out HERE, so the app can't pick its own.
  async function registerOwner(data, context) {
    const uid = requireAuth(context);
    const email = emailOf(context);
    const fullName = cleanText(data && data.fullName, "Your name", 2, 120);
    const phone = cleanPhone(data && data.phone);
    const avatarUrl = cleanAvatarUrl(data && data.avatarUrl);

    const incoming = Array.isArray(data && data.facilities) ? data.facilities : [];
    if (incoming.length === 0) throw invalid("Add at least one facility.");

    const config = await loadConfig();
    if (incoming.length > config.maxFacilities) {
      throw new HttpsError("failed-precondition", `You can register up to ${config.maxFacilities} facilities.`);
    }
    const parsed = incoming.map((f, i) => {
      const type = cleanFacilityType(f && f.type);
      return {
        name: cleanText(f && f.name, `Facility ${i + 1} name`, 1, 120),
        type,
        typeDetail: cleanTypeDetail(type, f && f.typeDetail, invalid),
      };
    });
    const freshTrialEnds = Timestamp.fromDate(trialExpiry(now(), config.trialDays));

    // BE1c-3: one trial per email and per phone number. Without the key the
    // hashes can't be made, and a plain hash would be reversible: refuse
    // rather than register with no limit.
    const secret = trialSecret();
    if (!secret) {
      console.error("registerOwner: TRIAL_KEY_SECRET is not set");
      throw new HttpsError("internal", "Registration is not available right now.");
    }
    const keys = trialKeys.trialKeysOf(secret, { email, phone });
    const tag = trialKeys.ipTag(secret, context.ipHash);

    let matched = [];
    let result;
    try {
      result = await db.runTransaction(async (tx) => {
        matched = [];
        const userRef = db.collection("users").doc(uid);
        const keyRefs = keys.map((k) => db.collection(trialKeys.TRIAL_KEYS).doc(k.id));
        const ownerTrialRef = db.collection(trialKeys.OWNER_TRIALS).doc(uid);
        const existing = await tx.get(userRef);
        const keySnaps = [];
        for (const ref of keyRefs) keySnaps.push(await tx.get(ref));
        const ownerTrial = await tx.get(ownerTrialRef);
        // A profile is created once. Without this, calling again would create
        // more facilities each time.
        if (existing.exists) throw new HttpsError("already-exists", "This account already has a profile.");

        // A key held by ANOTHER account, with no exception granted, means
        // this email or phone has had its trial. The same account (a profile
        // removed while the sign-in stayed) keeps its own. Nothing is written
        // before this, and the keys are written below in the same commit as
        // the facilities: a registration that fails never uses them up.
        const consumed = [];
        keySnaps.forEach((snap, i) => {
          const held = snap.exists ? snap.data() : null;
          if (!held || held.uid === uid) return;
          if (held.exception === true) consumed.push(i);
          else matched.push(keys[i].kind);
        });
        if (matched.length > 0) return null;

        // The person's one trial end: kept if this uid has had one already.
        const held = ownerTrial.exists ? ownerTrial.data() : null;
        const trialEnds = held && held.trialEndsAt ? held.trialEndsAt : freshTrialEnds;

        const entries = [];
        for (const f of parsed) {
          const ref = db.collection("facilities").doc();
          const code = randomCode(FACILITY_ALPHABET, FACILITY_CODE_LENGTH);
          tx.set(ref, {
            name: f.name,
            type: f.type,
            ...(f.typeDetail ? { typeDetail: f.typeDetail } : {}),
            code,
            createdBy: uid,
            createdAt: FieldValue.serverTimestamp(),
            trialExpiresAt: trialEnds,
          });
          entries.push(facilityEntry(ref.id, f));
        }

        tx.set(userRef, {
          uid,
          fullName,
          email,
          phone,
          role: "admin",
          status: "active",
          facilities: entries,
          facilityIds: entries.map((e) => e.facilityId),
          avatarUrl,
          createdAt: FieldValue.serverTimestamp(),
        });
        keys.forEach((k, i) => {
          if (keySnaps[i].exists && !consumed.includes(i)) return; // already this uid's
          tx.set(keyRefs[i], {
            kind: k.kind,
            uid,
            at: FieldValue.serverTimestamp(),
            exception: false,
            ...(consumed.includes(i) ? { exceptionUsedAt: FieldValue.serverTimestamp() } : {}),
          }, { merge: true });
        });
        if (!held) tx.set(ownerTrialRef, { trialEndsAt: trialEnds, at: FieldValue.serverTimestamp() });
        return { facilities: entries };
      });
    } catch (e) {
      logRegistration(e && e.code === "already-exists" ? "alreadyRegistered" : "failed", tag);
      throw e;
    }

    if (result === null) {
      logRegistration("trialUsed", tag, matched);
      // Which kind matched, never the value: for the console's list.
      try {
        await db.collection(trialKeys.TRIAL_ATTEMPTS).add({
          at: FieldValue.serverTimestamp(),
          email: matched.includes("email"),
          phone: matched.includes("phone"),
        });
      } catch (e) {
        console.warn(`Could not record a refused trial: ${e && e.message}`);
      }
      throw new HttpsError("failed-precondition", trialKeys.TRIAL_USED_MESSAGE, { reason: trialKeys.TRIAL_USED_REASON });
    }
    logRegistration("created", tag);
    return result;
  }

  // BE1c-3 (monitoring): one structured line per registration, with a keyed
  // tag of the network (never the IP, nor its plain hash). No read or write.
  function logRegistration(outcome, tag, matched) {
    console.log(JSON.stringify({ message: "registerOwner", outcome, ipTag: tag, ...(matched ? { matched } : {}) }));
  }

  // ======================================================================
  // JOIN WITH AN INVITE
  // ======================================================================
  //
  // Creates an Assistant's profile - always "pending", always in the
  // facility the invite was made for - and uses up the invite, in ONE
  // transaction. So a code really is single-use (two people redeeming it at
  // the same moment can't both succeed), and the person never chooses their
  // own role, status or facility.
  async function joinWithInvite(data, context) {
    const uid = requireAuth(context);
    const email = emailOf(context);
    const code = normalizeInviteCode(data && data.code);
    if (!code) throw new HttpsError("failed-precondition", INVALID_INVITE_MESSAGE);
    const fullName = cleanText(data && data.fullName, "Your name", 2, 120);
    const phone = cleanPhone(data && data.phone);
    const avatarUrl = cleanAvatarUrl(data && data.avatarUrl);

    let facilityId;
    const result = await db.runTransaction(async (tx) => {
      const inviteRef = db.collection("inviteCodes").doc(code);
      const userRef = db.collection("users").doc(uid);
      const inviteSnap = await tx.get(inviteRef);
      const existing = await tx.get(userRef);

      if (existing.exists) throw new HttpsError("already-exists", "This account already has a profile.");
      const invite = inviteSnap.exists ? inviteSnap.data() : null;
      if (inviteProblem(invite, now())) throw new HttpsError("failed-precondition", INVALID_INVITE_MESSAGE);

      const facilitySnap = await tx.get(db.collection("facilities").doc(invite.facilityId));
      if (!facilitySnap.exists) throw new HttpsError("failed-precondition", INVALID_INVITE_MESSAGE);
      const entry = facilityEntry(invite.facilityId, facilitySnap.data());

      tx.set(userRef, {
        uid,
        fullName,
        email,
        phone,
        role: "assistant",
        status: "pending",
        facilities: [entry],
        facilityIds: [entry.facilityId],
        avatarUrl,
        createdAt: FieldValue.serverTimestamp(),
      });
      tx.update(inviteRef, {
        usedAt: FieldValue.serverTimestamp(),
        usedByEmail: email,
        usedByUid: uid,
      });
      facilityId = entry.facilityId;
      return { facilityName: entry.name, ...typeResult(entry.type, entry.typeDetail) };
    });

    // The facility's admins are told, so the new assistant doesn't sit unseen
    // until someone happens to open Team Members.
    await notify(facilityId, pendingAssistantNotification(uid, fullName, result.facilityName, false));
    return result;
  }

  // ======================================================================
  // JOIN ANOTHER FACILITY, WHEN YOU HAVE NONE
  // ======================================================================
  //
  // For someone who is already registered but no longer in any facility - they
  // were removed from theirs. They keep their account, name, phone and photo
  // and ask to join another with a fresh invite code.
  //
  // This used to be a dead end. Removing someone from a facility leaves their
  // status alone (and the app only offers removal for deactivated
  // assistants), so they came back as "deactivated" - and their old admin
  // couldn't reactivate them, because they're no longer in any facility that
  // admin can see. Nothing was left for them to do but register all over again
  // under a new email.
  //
  // Only an ASSISTANT with NO facility can use this - never someone who is
  // still in one (that's reassignAssistant, an admin's decision), and never
  // an admin. They come back "pending": the new facility's admin decides,
  // exactly as for anyone joining with an invite.
  async function joinFacilityWithInvite(data, context) {
    const uid = requireAuth(context);
    const email = emailOf(context);
    const code = normalizeInviteCode(data && data.code);
    if (!code) throw new HttpsError("failed-precondition", INVALID_INVITE_MESSAGE);

    let facilityId;
    let assistantName = "";
    const result = await db.runTransaction(async (tx) => {
      const inviteRef = db.collection("inviteCodes").doc(code);
      const userRef = db.collection("users").doc(uid);
      const inviteSnap = await tx.get(inviteRef);
      const userSnap = await tx.get(userRef);

      const user = userSnap.exists ? userSnap.data() : null;
      if (!user) throw new HttpsError("failed-precondition", "We couldn't find your profile. Please register again.");
      if (user.role !== "assistant") {
        throw new HttpsError("permission-denied", "Only an assistant can join a facility with an invite code.");
      }
      if (idsOf(user).length > 0) throw new HttpsError("failed-precondition", "You are already assigned to a facility.");

      const invite = inviteSnap.exists ? inviteSnap.data() : null;
      if (inviteProblem(invite, now())) throw new HttpsError("failed-precondition", INVALID_INVITE_MESSAGE);
      const facilitySnap = await tx.get(db.collection("facilities").doc(invite.facilityId));
      if (!facilitySnap.exists) throw new HttpsError("failed-precondition", INVALID_INVITE_MESSAGE);
      const entry = facilityEntry(invite.facilityId, facilitySnap.data());

      tx.update(userRef, {
        facilityIds: [entry.facilityId],
        facilities: [entry],
        status: "pending",
        rejoinedAt: FieldValue.serverTimestamp(),
        // Whatever they were told before no longer applies.
        lastRejection: null,
      });
      tx.update(inviteRef, {
        usedAt: FieldValue.serverTimestamp(),
        usedByEmail: email,
        usedByUid: uid,
      });
      facilityId = entry.facilityId;
      assistantName = user.fullName || email;
      return { facilityName: entry.name, ...typeResult(entry.type, entry.typeDetail) };
    });

    await notify(facilityId, pendingAssistantNotification(uid, assistantName, result.facilityName, true));
    return result;
  }

  // ======================================================================
  // ADD A FACILITY
  // ======================================================================
  //
  // The limit is checked against the person's real, current list inside the
  // transaction, so two quick taps can't both slip under it - and the app
  // can't skip it by talking to the database directly.
  async function addFacility(data, context) {
    const uid = requireAuth(context);
    const name = cleanText(data && data.name, "Facility name", 1, 120);
    const type = cleanFacilityType(data && data.type);
    const typeDetail = cleanTypeDetail(type, data && data.typeDetail, invalid);
    const config = await loadConfig();
    const freshTrialEnds = Timestamp.fromDate(trialExpiry(now(), config.trialDays));

    return db.runTransaction(async (tx) => {
      const userRef = db.collection("users").doc(uid);
      const ownerTrialRef = db.collection(trialKeys.OWNER_TRIALS).doc(uid);
      const snap = await tx.get(userRef);
      const ownerTrial = await tx.get(ownerTrialRef);
      const user = snap.exists ? snap.data() : null;
      if (!isActiveAdmin(user)) throw new HttpsError("permission-denied", "Only an admin can add a facility.");
      if (idsOf(user).length >= config.maxFacilities) {
        throw new HttpsError(
          "resource-exhausted",
          `You've reached the facility limit for your account (${config.maxFacilities}).`
        );
      }

      // BE1c-3: one trial per person. A facility added later gets the
      // owner's own trial end (ownerTrials, server-only): the rest of it while
      // it runs, an end already past once it has (the facility then starts
      // in grace or read-only, as any ended trial, and needs a subscription).
      // Deleting a facility and adding another no longer restarts it. An
      // owner from before BE1c-3 has no ownerTrials yet: their first added
      // facility starts it (no backfill: no real customers then).
      const held = ownerTrial.exists ? ownerTrial.data() : null;
      const trialEnds = held && held.trialEndsAt ? held.trialEndsAt : freshTrialEnds;
      if (!held) tx.set(ownerTrialRef, { trialEndsAt: trialEnds, at: FieldValue.serverTimestamp() });

      const ref = db.collection("facilities").doc();
      const code = randomCode(FACILITY_ALPHABET, FACILITY_CODE_LENGTH);
      tx.set(ref, {
        name,
        type,
        ...(typeDetail ? { typeDetail } : {}),
        code,
        createdBy: uid,
        createdAt: FieldValue.serverTimestamp(),
        trialExpiresAt: trialEnds,
      });
      const entry = facilityEntry(ref.id, { name, type, typeDetail });
      // Both lists, together: "facilities" is what the screens show,
      // "facilityIds" is what every access rule checks.
      tx.update(userRef, {
        facilities: FieldValue.arrayUnion(entry),
        facilityIds: FieldValue.arrayUnion(ref.id),
      });
      return entry;
    });
  }

  // ======================================================================
  // CREATE AN INVITE CODE
  // ======================================================================
  async function createInviteCode(data, context) {
    const uid = requireAuth(context);
    const facilityId = cleanId(data && data.facilityId, "facilityId");
    await assertCanManageFacility(uid, facilityId, "invite people");

    const facilitySnap = await db.collection("facilities").doc(facilityId).get();
    if (!facilitySnap.exists) throw new HttpsError("not-found", "Facility not found.");
    const facility = facilitySnap.data();

    const nowDate = now();
    const expiresAt = new Date(nowDate.getTime() + INVITE_VALIDITY_MS);

    // create() refuses to overwrite, so a collision with an existing code
    // (extremely unlikely: 32^6 combinations) simply tries another one,
    // atomically - no separate "does it exist?" read to race against.
    let code = null;
    for (let attempt = 0; attempt < 10 && !code; attempt++) {
      const candidate = randomCode(INVITE_ALPHABET, INVITE_CODE_LENGTH);
      try {
        await db.collection("inviteCodes").doc(candidate).create({
          facilityId,
          facilityName: facility.name || "",
          facilityType: facility.type || "",
          ...(typeDetailOf(facility) ? { facilityTypeDetail: typeDetailOf(facility) } : {}),
          createdByUserId: uid,
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: Timestamp.fromDate(expiresAt),
          usedAt: null,
          usedByEmail: null,
        });
        code = candidate;
      } catch (e) {
        const exists = e && (e.code === 6 || e.code === "already-exists");
        if (!exists) throw e;
      }
    }
    if (!code) throw new HttpsError("internal", "Could not generate an invite code - please try again.");

    // Only one active invite per facility: the new one replaces any earlier
    // unused one. Done after the new code exists, so a failure can't leave
    // the facility with none.
    const earlier = await db
      .collection("inviteCodes")
      .where("facilityId", "==", facilityId)
      .where("usedAt", "==", null)
      .get();
    const stale = earlier.docs.filter((d) => d.id !== code);
    if (stale.length > 0) {
      const batch = db.batch();
      stale.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }

    return { code, expiresAt: expiresAt.toISOString() };
  }

  // ======================================================================
  // REASSIGN / REMOVE AN ASSISTANT
  // ======================================================================
  async function loadCallerAdmin(tx, uid) {
    const snap = await tx.get(db.collection("users").doc(uid));
    const user = snap.exists ? snap.data() : null;
    if (!isActiveAdmin(user)) throw new HttpsError("permission-denied", "Only an admin can do this.");
    return user;
  }

  function assertAssistantInYourFacilities(assistant, caller) {
    if (!assistant || assistant.role !== "assistant") {
      throw new HttpsError("failed-precondition", "This account is not an assistant.");
    }
    const callerIds = idsOf(caller);
    if (!idsOf(assistant).some((id) => callerIds.includes(id))) {
      throw new HttpsError("permission-denied", "This assistant is not assigned to any facility you administer.");
    }
  }

  // C2 (E4b): firestore.rules never check a person's status, so a deactivated
  // assistant's token still read and wrote their facility's data; the app
  // signing them out was the only barrier. So deactivating someone with NO
  // active membership left disables their Auth account and revokes their
  // refresh tokens; reactivating turns it back on. Removing someone from their
  // last facility only revokes their sessions (E4b2, owner's change): the
  // rules already refuse a person in no facility, and the account must stay
  // usable to join another facility with an invite code
  // (joinFacilityWithInvite). Someone still active in another facility keeps
  // access.
  // An ID token already issued stays valid until it expires (up to an hour):
  // revoking stops it being renewed, not the one in hand.
  function hasActiveMembership(status, facilityIds) {
    return status === "active" && facilityIds.length > 0;
  }

  // After the database change has committed. A failure here doesn't undo
  // that change (a retry would be refused as already done); it is logged and
  // reported as signIn: "failed".
  async function setSignInAccess(uid, enabled) {
    try {
      await auth.updateUser(uid, { disabled: !enabled });
      if (!enabled) await auth.revokeRefreshTokens(uid);
      return enabled ? "enabled" : "disabled";
    } catch (e) {
      // No Auth account to sign in with: nothing to disable or enable.
      if (e && e.code === "auth/user-not-found") return "unchanged";
      console.error(`Could not ${enabled ? "enable" : "disable"} sign-in for ${uid}: ${e && e.message}`);
      return "failed";
    }
  }

  // Signs the person out everywhere without disabling the account. Reported
  // the same way as setSignInAccess.
  async function revokeSessions(uid) {
    try {
      await auth.revokeRefreshTokens(uid);
      return "revoked";
    } catch (e) {
      if (e && e.code === "auth/user-not-found") return "unchanged";
      console.error(`Could not revoke the sessions of ${uid}: ${e && e.message}`);
      return "failed";
    }
  }

  async function reassignAssistant(data, context) {
    const callerUid = requireAuth(context);
    const assistantUid = cleanId(data && data.assistantUid, "assistantUid");
    const newFacilityId = cleanId(data && data.newFacilityId, "newFacilityId");

    let leftIds = [];
    const result = await db.runTransaction(async (tx) => {
      const caller = await loadCallerAdmin(tx, callerUid);
      const assistantRef = db.collection("users").doc(assistantUid);
      const assistantSnap = await tx.get(assistantRef);
      const facilitySnap = await tx.get(db.collection("facilities").doc(newFacilityId));

      const assistant = assistantSnap.exists ? assistantSnap.data() : null;
      assertAssistantInYourFacilities(assistant, caller);
      leftIds = idsOf(assistant).filter((id) => id !== newFacilityId);
      // You can only move someone into a facility you administer yourself.
      if (!idsOf(caller).includes(newFacilityId)) {
        throw new HttpsError("permission-denied", "You can only move an assistant into a facility you administer.");
      }
      if (!facilitySnap.exists) throw new HttpsError("not-found", "Facility not found.");

      const entry = facilityEntry(newFacilityId, facilitySnap.data());
      tx.update(assistantRef, { facilityIds: [newFacilityId], facilities: [entry] });
      return { success: true };
    });

    for (const id of leftIds) await clearPendingNotices(id, assistantUid);
    return result;
  }

  async function removeAssistantFromFacility(data, context) {
    const callerUid = requireAuth(context);
    const assistantUid = cleanId(data && data.assistantUid, "assistantUid");
    const facilityId = cleanId(data && data.facilityId, "facilityId");

    let activeLeft = true;
    const result = await db.runTransaction(async (tx) => {
      const caller = await loadCallerAdmin(tx, callerUid);
      const assistantRef = db.collection("users").doc(assistantUid);
      const assistantSnap = await tx.get(assistantRef);
      const assistant = assistantSnap.exists ? assistantSnap.data() : null;

      assertAssistantInYourFacilities(assistant, caller);
      if (!idsOf(caller).includes(facilityId) || !idsOf(assistant).includes(facilityId)) {
        throw new HttpsError("permission-denied", "That assistant is not in a facility you administer.");
      }

      const remainingIds = idsOf(assistant).filter((id) => id !== facilityId);
      activeLeft = hasActiveMembership(assistant.status || "pending", remainingIds);
      tx.update(assistantRef, {
        facilityIds: remainingIds,
        facilities: (Array.isArray(assistant.facilities) ? assistant.facilities : []).filter(
          (f) => !(f && f.facilityId === facilityId)
        ),
      });
      return { success: true };
    });

    await clearPendingNotices(facilityId, assistantUid);
    // Still active in another facility: their sign-in is left as it is.
    // Otherwise signed out, but never disabled: see revokeSessions.
    result.signIn = activeLeft ? "unchanged" : await revokeSessions(assistantUid);
    return result;
  }

  // ======================================================================
  // APPROVE / REJECT / DEACTIVATE / REACTIVATE AN ASSISTANT
  // ======================================================================
  //
  // These used to be plain writes from the app, which kept only the LAST
  // change - so nothing could say when someone was approved, or by whom, once
  // anything else had happened to them. Done here, each change is stamped with
  // the server's clock and added to a short history, and a change that no
  // longer makes sense (an approval that's already happened, from a stale
  // screen) is refused with a plain explanation instead of overwriting.
  //
  // REJECT is the one that removes someone: they are taken out of the facility
  // - not left "waiting for approval" - and a note records which facility and
  // who turned them down. When they next sign in they land on the screen that
  // asks for an invite code (joinFacilityWithInvite), so they can join
  // somewhere else, or here again with a new code, with the account they
  // already have.
  async function setAssistantStatus(data, context) {
    const callerUid = requireAuth(context);
    const assistantUid = cleanId(data && data.assistantUid, "assistantUid");
    const action = data && data.action;
    const rule = Object.prototype.hasOwnProperty.call(STATUS_ACTIONS, action) ? STATUS_ACTIONS[action] : null;
    if (!rule) throw invalid("Unknown action.");

    let theirFacilityId = "";
    let activeAfter = true;
    const result = await db.runTransaction(async (tx) => {
      const caller = await loadCallerAdmin(tx, callerUid);
      const assistantRef = db.collection("users").doc(assistantUid);
      const assistantSnap = await tx.get(assistantRef);
      const assistant = assistantSnap.exists ? assistantSnap.data() : null;
      assertAssistantInYourFacilities(assistant, caller);

      const current = assistant.status || "pending";
      if (current !== rule.from) throw new HttpsError("failed-precondition", wrongStateMessage(action, current));

      const callerIds = idsOf(caller);
      const theirFacility = (Array.isArray(assistant.facilities) ? assistant.facilities : []).find(
        (f) => f && callerIds.includes(f.facilityId)
      );
      const facilityName = (theirFacility && theirFacility.name) || "";
      theirFacilityId = (theirFacility && theirFacility.facilityId) || "";
      const byName = caller.fullName || emailOf(context) || "An admin";

      const historyEntry = { action: rule.history, at: Timestamp.fromDate(now()), by: byName, facility: facilityName };
      const history = [...(Array.isArray(assistant.statusHistory) ? assistant.statusHistory : []), historyEntry].slice(
        -HISTORY_LIMIT
      );

      // statusChanged* are the fields the Platform Admin's screen already reads.
      const patch = {
        status: rule.to,
        statusChangedBy: emailOf(context) || byName,
        statusChangedByRole: "Facility Admin",
        statusChangedAt: FieldValue.serverTimestamp(),
        statusHistory: history,
      };
      if (action === "approve") {
        Object.assign(patch, {
          approvedAt: FieldValue.serverTimestamp(),
          approvedBy: byName,
          approvedByUid: callerUid,
          lastRejection: null,
        });
      } else if (action === "deactivate") {
        Object.assign(patch, { deactivatedAt: FieldValue.serverTimestamp(), deactivatedBy: byName });
      } else if (action === "reactivate") {
        Object.assign(patch, { reactivatedAt: FieldValue.serverTimestamp(), reactivatedBy: byName });
      } else {
        // reject: out of the facility(ies) this admin runs - an assistant is in
        // one, so that's all of it.
        Object.assign(patch, {
          facilityIds: idsOf(assistant).filter((id) => !callerIds.includes(id)),
          facilities: (Array.isArray(assistant.facilities) ? assistant.facilities : []).filter(
            (f) => !(f && callerIds.includes(f.facilityId))
          ),
          rejectedAt: FieldValue.serverTimestamp(),
          rejectedBy: byName,
          lastRejection: {
            facilityId: (theirFacility && theirFacility.facilityId) || "",
            facilityName,
            by: byName,
            at: Timestamp.fromDate(now()),
          },
        });
      }
      activeAfter = hasActiveMembership(rule.to, patch.facilityIds || idsOf(assistant));
      tx.update(assistantRef, patch);
      return { success: true, status: rule.to };
    });

    // The question "should this person be let in?" has been answered.
    if (action === "approve" || action === "reject") await clearPendingNotices(theirFacilityId, assistantUid);
    // C2: deactivating takes sign-in away when nothing active is left (status
    // is one field, so a deactivated person is inactive everywhere);
    // reactivating gives it back. Approve and reject leave it alone.
    if (action === "deactivate" && !activeAfter) result.signIn = await setSignInAccess(assistantUid, false);
    if (action === "reactivate") result.signIn = await setSignInAccess(assistantUid, true);
    return result;
  }

  // ======================================================================
  // A PLATFORM ADMIN DEACTIVATES OR REACTIVATES ANY USER (E4b2, W5)
  // ======================================================================
  //
  // The operator console used to write the status itself, so a person it
  // deactivated kept their sign-in (C2 only covered facility admins). Here the
  // status is set and sign-in switched the same way: deactivated = disabled
  // and signed out everywhere, active = enabled. Any user, admin or assistant,
  // except a Platform Admin (their access is removed in the Admins tab first).
  async function platformSetUserStatus(data, context) {
    const callerUid = requireAuth(context);
    const userId = cleanId(data && data.userId, "userId");
    const status = data && data.status;
    if (status !== "active" && status !== "deactivated") throw invalid("Unknown status.");

    const callerPa = await db.collection("platform_admins").doc(callerUid).get();
    if (!callerPa.exists) throw new HttpsError("permission-denied", "Only a Platform Admin can do this.");
    const targetPa = await db.collection("platform_admins").doc(userId).get();
    if (targetPa.exists) {
      throw new HttpsError("failed-precondition", "A Platform Admin's own account can't be deactivated or reactivated this way.");
    }

    const userRef = db.collection("users").doc(userId);
    const userSnap = await userRef.get();
    if (!userSnap.exists) throw new HttpsError("not-found", "User not found.");

    // statusChanged* are the fields the console's details already show.
    await userRef.update({
      status,
      statusChangedBy: emailOf(context) || callerUid,
      statusChangedByRole: "Platform Admin",
      statusChangedAt: FieldValue.serverTimestamp(),
    });
    const signIn = await setSignInAccess(userId, status === "active");
    return { success: true, status, signIn };
  }

  // ======================================================================
  // KEEP EACH MEMBER'S COPY OF A FACILITY'S NAME AND TYPE IN STEP
  // ======================================================================
  //
  // Every member's profile carries a copy of their facilities' name and type
  // (the screens read it without a second lookup). Editing a facility used
  // to rewrite those copies from the app - including OTHER people's profiles,
  // which the app can no longer touch. So the server does it: called by the
  // editing screen so the change shows at once, and by a trigger on the
  // facility document as the safety net for any other path.
  async function propagateFacilityDetails(facilityId) {
    const facilitySnap = await db.collection("facilities").doc(facilityId).get();
    if (!facilitySnap.exists) return { updated: 0 };
    const facility = facilitySnap.data();

    const members = await db.collection("users").where("facilityIds", "array-contains", facilityId).get();
    let updated = 0;
    let batch = db.batch();
    let pending = 0;

    for (const doc of members.docs) {
      const list = Array.isArray(doc.data().facilities) ? doc.data().facilities : [];
      let changed = false;
      const fresh = facilityEntry(facilityId, facility);
      const next = list.map((entry) => {
        if (
          entry &&
          entry.facilityId === facilityId &&
          (entry.name !== facility.name || entry.type !== facility.type || (entry.typeDetail || null) !== (fresh.typeDetail || null))
        ) {
          changed = true;
          // RW2b2: the copy's typeDetail follows the facility's (removed
          // when it is no longer Other); anything else on the entry is kept.
          const rest = { ...entry };
          delete rest.typeDetail;
          return { ...rest, name: fresh.name, type: fresh.type, ...(fresh.typeDetail ? { typeDetail: fresh.typeDetail } : {}) };
        }
        return entry;
      });
      if (!changed) continue;
      batch.update(doc.ref, { facilities: next });
      updated++;
      pending++;
      if (pending === 400) {
        await batch.commit();
        batch = db.batch();
        pending = 0;
      }
    }
    if (pending > 0) await batch.commit();
    return { updated };
  }

  async function syncFacilityDetails(data, context) {
    const uid = requireAuth(context);
    const facilityId = cleanId(data && data.facilityId, "facilityId");
    await assertCanManageFacility(uid, facilityId, "do this");
    return propagateFacilityDetails(facilityId);
  }

  return {
    checkInviteCode,
    registerOwner,
    // Both take an invite code, so both go through the P1 limit.
    joinWithInvite: (data, context) => withInviteAttempts(context, () => joinWithInvite(data, context)),
    joinFacilityWithInvite: (data, context) => withInviteAttempts(context, () => joinFacilityWithInvite(data, context)),
    addFacility,
    createInviteCode,
    reassignAssistant,
    removeAssistantFromFacility,
    setAssistantStatus,
    platformSetUserStatus,
    syncFacilityDetails,
    propagateFacilityDetails,
  };
}

module.exports = {
  create,
  // Exposed for tests.
  helpers: {
    normalizeInviteCode,
    hashIp,
    trialExpiry,
    inviteProblem,
    isActiveAdmin,
    cleanTypeDetail,
    FACILITY_TYPES,
    INVITE_ALPHABET,
    INVITE_CODE_LENGTH,
  },
};
