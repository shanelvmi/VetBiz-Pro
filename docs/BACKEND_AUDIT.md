# Backend audit (BE1a)

Read-only audit of `functions/` (index.js, membership.js, scripts, test), `firestore.rules`,
`storage.rules`, `firebase.json` and `firestore_rules_tests/`, written before BE1b (move to
africa-south1 and hardening) and BE1c (App Check). Nothing was changed or deployed.

Line numbers are for commit `336756d`. The per-function settings in section 1 were read from the
code itself (each export's `__endpoint`, loaded locally with Node; nothing was contacted).
What is deployed in the project today was NOT checked (no firebase or gcloud command was run).

**Corrected in BE1b-1 (2026-12-07)** from the owner's `firebase functions:list`: 20 functions run in
africa-south1 (all 2nd gen) and 10 in us-central1 (the 5 schedules and the 5 1st-gen callables).
The audit had said 19 in us-central1. Here is why. The code names a region only for the 11
membership callables (`onCall({ region: MEMBERSHIP_REGION })`, index.js:1491). The 9 Firestore
triggers name none, but the deploy tool places a 2nd-gen Firestore trigger with no region in the
database's own region (africa-south1). The `__endpoint` read in section 1 only shows "no region set",
so it can't show that. The 5 schedules and the 5 `functions.https.onCall` (1st gen) callables also
name none, and they go to the default, us-central1. Findings 6 and section 6 are corrected below.
Findings 1 and 9 are fixed in BE1b-1, and platform_config is narrowed (section 5).
Findings 2, 5 and 13 are fixed in BE1b-2 (deploy pending; section 2 updated). Findings 3, 4, 8 and
10 are fixed in BE1b-3 (deploy pending; owner steps in RUNBOOK2, ledger row BE1b-3; open items in
section 9). **BE1b-4:** the last two 1st-gen callables (revokeAllSessions, platformRemoveUser) are
2nd gen in africa-south1; the 5 schedules stay in us-central1 by owner decision, because Cloud
Scheduler is not offered in africa-south1 (finding 6, section 6; deploy pending, docs/BE1B4_DEPLOY.md).
Line numbers in the table are still those of `336756d`.

**Tests and the date (BE1c-3b):** no test may depend on the real date. The functions tests read one
shared clock (`functions/test/test_clock.js`, node:test mock timers on Date, fixed at
2026-12-08T09:00Z) and build their event times from it; `functions/test/clock_guard.test.js` fails
for a test file that does not install it. The Flutter tests read `test/helpers/test_clock.dart`
(AppClock fixed at testNow, `testFirestoreClock`, `testTimestampNow`); `test/no_wall_clock_test.dart`
refuses `DateTime.now()`, `Timestamp.now()` and a fake Firestore without a clock under test/.

## 0. Findings (most severe first)

| # | Sev | Where | What | Recommended fix | Part |
|---|-----|-------|------|-----------------|------|
| 1 | High **FIXED BE1b-1** (rules: `isInFacility` and storage `isMemberOf` require `status` active, missing = active; deploy pending) | firestore.rules:22-24, membership.js:539-547 | A **pending** (not yet approved) assistant is in `facilityIds` from the moment they join, and the rules never look at `status`. Before any approval they can read and write every sale, client, debt and payment of the facility straight from the database; approval only gates the app's screens. Same for a deactivated person until their token expires (C2 covers that part). | Facility-data rules require `status == 'active'` (read from the same `users` document `isInFacility` already fetches, so no extra document read; whether that was the cause of the slowdown noted at rules:8-18 is unknown). Rules tests for a pending assistant. | BE1b (rules) |
| 2 | High **FIXED BE1b-2** (each of the four runs in one transaction that reads a marker `facilities/{f}/_processedEvents/{event.id}` and creates it with the increments; a repeat changes nothing, a failed run commits nothing; retry on with a 6 h end condition; markers removed after 7 days by purgeOldTrash, no TTL, index or rule; deploy pending) | index.js:107-177, 195-223, 242-301, 318-367 | The four aggregate triggers add with `FieldValue.increment` and no record of which event they handled. Firestore triggers are delivered at least once, so a repeat doubles the figures. Each one also makes two separate writes (147 and 162), so a crash between them leaves half a change, and retry is off (`retry=false`), so a failed event is lost for good. | One batch per event: `create` a marker document keyed on the event, plus the increments. A repeat fails the `create` and changes nothing. TTL on the markers. Needed **before** the region move (section 6). | BE1b |
| 3 | High **FIXED BE1b-3** (each facility caught on its own and retried by later runs, at most 3 times; products read 1,000 a page; debt by a `sum()` aggregation; the stock map split into sibling documents `{day}_p1..` above 500 KB with no `{day}` document, so the app keeps its computed opening; a 7-minute budget in a 540 s run, the job now runs every 30 minutes until 05:30 EAT and carries on from `_jobs/recordDailySnapshots`; still in us-central1; deploy pending) | index.js:664-728 | `recordDailySnapshots` reads **every** product and **every** debt of **every** facility, one facility after another, in one run with the default 60 s timeout. With large facilities it times out partway and the facilities after that point get no snapshot that day. `dailyStockSnapshots` holds one map entry per product in one document, which passes the 1 MiB document limit at roughly 30,000 to 40,000 products. | Fan out one task per facility (task queue), or keep running totals (stock value, outstanding debt) updated by triggers and use `count()`/`sum()` aggregations. Set `timeoutSeconds` and `memory`. Split the stock map once it is large. | BE1b |
| 4 | High **FIXED BE1b-3** (the three callables are 2nd gen in africa-south1, same names and checks, 300 s, 512 MiB; each call works about 40 s in 400-document chunks whose count is in the same batch, answers `{done, removed, failures}`, and the app calls until done; `deletionState` on the facility while it runs, progress and a lease in `facilities/{f}/_deletion/job`; the delete branch of the three summary triggers skips a flagged or missing facility and an event inside `lastWipe`; a delete ends with a `listCollections` sweep and the facility document; facility_deletion.js; deploy pending) | index.js:490-580, 870-1104 | `wipeFacilityData`, `deleteFacility` and `deleteOwnFacility` run `recursiveDelete` inside a 1st-gen callable with the default 60 s timeout, so a large facility is left half-deleted. Every sale, service and transaction deleted also fires the summary triggers, which write negative increments into `dailySummaries` and the other summaries **after** they were wiped. This brings back summary documents under a wiped facility, or under a facility that no longer exists. | Triggers skip when the facility document is missing or carries a `wipeStartedAt` later than the event. Run the deletion as a resumable task with a longer timeout. Delete the summaries last. | BE1b |
| 5 | Med **FIXED BE1b-2** (id `<type>_<event.id>` written with `create()`, already-exists = done; content unchanged; retry on; deploy pending) | index.js:1226-1442 | The four notification triggers use `.add()` (a random id), so a repeated event, or two copies running during the region move, gives duplicate notifications. | Deterministic id (`paymentReceived_<paymentId>`, `serviceRecorded_<id>`, `newClient_<id>`, and for products the event key plus the type) written with `create()`, treating already-exists as done. | BE1b |
| 6 | Med (corrected BE1b-1) **CALLABLES MOVED; ACCEPTED FOR THE FIVE NIGHTLY SCHEDULES (BE1b-4)** (all 5 1st-gen callables are 2nd gen in africa-south1: the wipe and two deletes in BE1b-3, revokeAllSessions and platformRemoveUser in BE1b-4; the us-central1 copies stay until installed apps update. The 5 schedules stay in us-central1, now written in the code: Cloud Scheduler is not offered in africa-south1 and the deploy tool creates a schedule's Scheduler job in the function's own region, so a schedule there would never start. They are nightly batch jobs nobody waits on, so crossing regions costs time and some traffic, not correctness; 300 s or more, a time budget for the sweeps, fixed EAT times. Deploy pending) | index.js:31, 379, 593, 664, 752 (schedules); 449, 490, 870, 986, 1119 (v1 callables) | 10 functions run in us-central1: the 5 schedules (2nd gen) and the 5 1st-gen callables. The database is in africa-south1, so every one of their reads and writes crosses continents. The 9 Firestore triggers are already in africa-south1 (see the note at the top). | Section 6. | BE1b |
| 7 | Med **CLOSED BE1c-3: App Check monitor + trial limits** (deploy pending, docs/BE1C3_DEPLOY.md). Trial limits: one free trial per normalised email and per normalised phone number (HMAC keys in server-only `trialKeys`, written in the registration's own transaction, kept indefinitely), one trial per person across facilities (`ownerTrials`), Platform Admin exceptions. **Not stopped:** a new email with a made-up phone number (the number is never verified), and a person registering by hand (App Check only slows scripts); registrations per network are logged (`ipTag`), not capped. (BE1c-1: the app sends tokens on web, Android and iOS, also from the registration app; all 16 callables take `enforceAppCheck: APP_CHECK_ENFORCE` (false) from one object; docs/APP_CHECK.md; open items in section 9) | all 16 callables | No App Check and no `maxInstances` on any callable. Firebase Auth sign-up is open, so a script can create unlimited accounts, call `registerOwner` with each one (unlimited facilities and trials), and get 5 new invite-code guesses per new uid. | `enforceAppCheck` (BE1c); `maxInstances` per function (BE1b). | BE1c / BE1b |
| 8 | Med **FIXED BE1b-3** (the query asks for `paymentStatus == 'Paid'` and `updatedAt < cutoff`, oldest first, each page after the last record read; the amounts are still checked; each facility caught on its own; two composite indexes, docs/BE1B3_INDEXES.md; deploy pending) | index.js:45-87, 393-430 | Archive stall: when the 300 oldest old sales (or services) all still owe money, `archivedCount === 0` stops the loop, so nothing newer is ever archived. The same 300 documents are read again every day and the live collections keep growing. | Continue from the last document (`startAfter`), or filter on `paymentStatus == 'Paid'` (needs an index). | BE1b |
| 9 | Med **FIXED BE1b-1** (owner decision: only a recorded payment lowers what a client owes; the payment batch names the payment on the client as `lastPaymentId`, and the rules check it was created in that same write for that client, debt and amount; admins unchanged; deploy pending) | firestore.rules:301-304, 323-324 | Any member can write any field of a client, including `balance`. An assistant can lower a client's `balance` and delete the debt in the same batch, which `isLoweringClientBalance` accepts, so a debt is forgiven with no payment recorded. | Debt delete by a non-admin also requires a payment created in the same write (`existsAfter`), or a balance drop of exactly `amountOwed`. Rules for the fields an assistant may change on a client. | BE1b (rules) |
| 10 | Med **FIXED BE1b-3** (owner decisions: a wipe removes every operational collection, notifications and notificationState, counters, stock logs, reports, snapshots, summaries, trash and the `_processedEvents` markers, and the product pictures; it keeps the facility, the team, `payment_submissions` and the payment proofs, the invite codes and `activity_logs`, which gets "Facility data wiped by <name>"; a delete removes everything of the facility, invite codes and Storage included; a failure is reported with its step and the job resumes) | index.js:449-580 | `wipeFacilityData` leaves `dailySnapshots`, `dailyStockSnapshots`, `dailyReports` (and `private/`), `notifications`, `notificationState`, `counters`, `stockAdditions` and `stock_adjustments`. It also returns `success: true` when a subcollection failed (572-576). The dialog says "All records of sales, products, clients, and transactions". Whether reports, stock logs and counters should go too is the owner's decision. | Owner decides the list; return the subcollections that failed. | BE1b |
| 11 | Med | index.js:1494, membership.js:348-352 | A caller with no account is rate-limited by `rawRequest.ip`. Whether that is the real client address behind Google's front end is **unknown**. If it is a shared proxy address, one person who fails 5 times locks every signed-out invite check for 15 minutes. | Log the hash from two networks once to settle it. If the address is shared, use `x-forwarded-for` (first hop). | BE1b |
| 12 | Low (open: not in BE1b-1) | firestore.rules:294, 274, 446-451 | Sales, transactions and payments are created with almost no field checks. The date can be any date (it lands in another day's summary), and the amounts and status are whatever the client sends. This stays inside the person's own facility. | Server-time or bounded dates; `paymentStatus` matching the amounts on create (as for services). | BE1b (rules) |
| 13 | Low **FIXED BE1b-2** (one helper, functions/day_key.js `dayKeyEAT`, for every trigger; recordDailySnapshots files under the EAT day that just ended, the meaning the app reads. The app passes local dates, which are EAT on a device in Tanzania; its eight copies of the formatter are one, `lib/utils/summary_day_key.dart`; both sides tested on test/fixtures/day_key_cases.json. No migration (not live); deploy pending) | index.js:104, 205, 239, 315, 667 | Day keys are UTC (`toISOString`). The app builds local-date keys (sales_summary_service.dart:104). A sale between 00:00 and 03:00 EAT is filed under the day before. The snapshot taken at 00:00 EAT is named for the UTC date, which is the day that just ended. | Key on EAT (+3 h, no DST), the same as `trialExpiry`. Whether the app passes local or UTC dates is **unknown**. | BE1b |
| 14 | Low **FIXED BE1c-3** (the target's `platform_admins` check now runs before the no-profile branch, so before any `deleteUser`; same message; deploy pending) | index.js:1147-1171 | `platformRemoveUser` deletes the Auth account of any uid that has no profile **before** checking whether that uid is a Platform Admin. A Platform Admin with no `users` document could lose their sign-in this way. | Do the target check first. | BE1b |
| 15 | Low | firestore.rules:416-421 | Every member reads every notification. The `audience: "admins"` notices (for example a pending assistant's name) are hidden only in the app (`isVisibleTo`). Any member can also set `readAt` on them. | Rule: `audience != 'admins' \|\| isAdmin()` (the app's queries would need the same filter). | BE1b (rules) |
| 16 | Low | index.js:1033-1045 | `deleteOwnFacility` is blocked only by `role == 'assistant'`. A Co-admin of the facility is removed with no warning. | Owner decides; if needed, block on Co-admins too. | BE1b |
| 17 | Low **FIXED BE1c-3** (`ownerTrials/{uid}` keeps the uid's trial end; the email and phone keys refuse a new account; deploy pending) | firestore.rules:209 + membership.js:472 | A person can delete their own profile and then call `registerOwner` again, which gives a fresh trial. (A new email address gives the same result.) | Keep a server-only record of uids that used a trial. | BE1c |
| 18 | Low (**partly fixed BE1b-3**: the wipe and the two deletes log the error and answer the failed step and code; **FIXED BE1c-3**: `platformRemoveUser` logs the error and answers `internal` "Could not remove this user."; deploy pending) | index.js:966, 1101, 1191 | Three callables return raw internal error text. | Log it; return a fixed message. | BE1b |

## 1. Inventory (30 exported functions)

Nothing sets `timeoutSeconds`, `memory`, `maxInstances`, `minInstances` or `enforceAppCheck`
anywhere, so every function runs with the defaults:

- 1st gen: 60 s timeout, 256 MB, no instance cap.
- 2nd gen: 60 s timeout, 256 MiB, concurrency 80, at most 100 instances.
- Firestore triggers: `retry=false`. Schedules: no retry configured. (BE1b-2: the four summary and
  four notification triggers now have `retry: true`.)

"Region should be" is africa-south1 for all 30.

| Function | Gen | Trigger | Region today | Reads | Writes | Who may call / fires on |
|---|---|---|---|---|---|---|
| archiveOldSales | v2 | schedule "every 24 hours" (UTC) (**BE1b-4**: 02:00 EAT, 300 s, 512 MiB, retried twice, a 4-minute budget resumed from `_jobs/archiveOldSales`) | us-central1 (no region in code: the default) (**BE1b-4**: written in the code, stays) | facilities (all); sales `updatedAt < cutoff` limit 300, up to 10 times per facility (**BE1b-3**: `paymentStatus == 'Paid'` too, each page after the last) | archived_sales set, sales delete (one batch) | Cloud Scheduler |
| archiveOldServices | v2 | schedule "every 24 hours" (**BE1b-4**: 02:20 EAT, as archiveOldSales) | us-central1 (**BE1b-4**: stays) | facilities (all); services, same as sales | archived_services, services delete | Scheduler |
| purgeOldTrash | v2 | schedule "every 24 hours" (**BE1b-4**: 02:40 EAT, as archiveOldSales, `_jobs/purgeOldTrash`) | us-central1 (**BE1b-4**: stays) | facilities (all); 5 trash_* collections, `deletedAt < cutoff` limit 300 | trash delete; products/{id}/batches recursiveDelete | Scheduler |
| recordDailySnapshots | v2 | schedule 00:00 Africa/Dar_es_Salaam (**BE1b-3**: every 30 min 00:00-05:30, 540 s, 512 MiB; **BE1b-4**: unchanged, no Scheduler retry; a failure counted once per run, stale stock parts removed) | us-central1 (**BE1b-4**: stays) | facilities (all); **all** products, **all** debts, clients count() (**BE1b-3**: products in pages, debts by `sum()`, `_jobs/recordDailySnapshots`) | dailySnapshots/{UTC date}, dailyStockSnapshots/{UTC date} (BE1b-2: EAT day; BE1b-3: `{day}_pN` parts above 500 KB) | Scheduler |
| checkSubscriptionExpiry | v2 | schedule 00:30 Africa/Dar_es_Salaam (**BE1b-4**: unchanged time; 300 s, retried twice) | us-central1 (**BE1b-4**: stays) | facilities (all); notifications/subscription_expiring | that one notification (set merge, or delete) | Scheduler |
| updateDailySalesSummary | v2 | Firestore written facilities/{f}/sales/{s} | africa-south1 (no region in code: the deploy tool puts it next to the database) | archived_sales/{s} (on delete) | dailySummaries/{day} increments | any sale write |
| updateDailyCollections | v2 | Firestore created .../payments/{p} | africa-south1 (no region in code: the deploy tool puts it next to the database) | none | dailyCollections/{day} increments | any payment create |
| updateDailyServiceSummary | v2 | Firestore written .../services/{s} | africa-south1 (no region in code: the deploy tool puts it next to the database) | archived_services/{s} (on delete) | dailyServiceSummaries/{day} | any service write |
| updateDailyTransactionSummary | v2 | Firestore written .../transactions/{t} | africa-south1 (no region in code: the deploy tool puts it next to the database) | none | dailyTransactionSummaries/{day} | any transaction write |
| notifyOnPaymentReceived | v2 | Firestore created .../payments/{p} | africa-south1 (no region in code: the deploy tool puts it next to the database) | clients/{clientId} | notifications add() | any payment create |
| notifyOnServiceRecorded | v2 | Firestore created .../services/{s} | africa-south1 (no region in code: the deploy tool puts it next to the database) | none | notifications add() | any service create |
| notifyOnNewClient | v2 | Firestore created .../clients/{c} | africa-south1 (no region in code: the deploy tool puts it next to the database) | none | notifications add() | any client create |
| notifyOnProductStatusChange | v2 | Firestore updated .../products/{p} | africa-south1 (no region in code: the deploy tool puts it next to the database) | none | 0 to 2 notifications add() | any product update |
| syncFacilityDetailsOnWrite | v2 | Firestore updated facilities/{f} | africa-south1 (no region in code: the deploy tool puts it next to the database) | facility; users array-contains f | users.facilities (batches of 400) | any facility update |
| revokeAllSessions | **v1** (**BE1b-4: v2**) | callable | us-central1 (**BE1b-4: africa-south1**; the v1 copy stays until the owner deletes it) | none | Auth: revoke own tokens | any signed-in user, self only |
| wipeFacilityData | **v1** (**BE1b-3: v2**) | callable | us-central1 (**BE1b-3: africa-south1**; the v1 copy stays until the owner deletes it) | platform_admins, users, facility | recursiveDelete of 20 subcollections (BE1b-3: chunked, resumable, the owner's list) | Platform Admin, or active admin who created the facility and is in it |
| deleteFacility | **v1** (**BE1b-3: v2**) | callable | us-central1 (**BE1b-3: africa-south1**) | platform_admins, facility, users array-contains | logo file, users (batch), recursiveDelete facility (BE1b-3: chunked; invite codes, product pictures and payment proofs too; a final sweep) | Platform Admin |
| deleteOwnFacility | **v1** (**BE1b-3: v2**) | callable | us-central1 (**BE1b-3: africa-south1**) | facility, caller, assistants (limit 1), users | logo, users, recursiveDelete facility (BE1b-3: as deleteFacility) | creator who is still an active admin; no assistant left |
| platformRemoveUser | **v1** (**BE1b-4: v2**) | callable | us-central1 (**BE1b-4: africa-south1**; the v1 copy stays until the owner deletes it) | platform_admins x2, users | users delete, Auth deleteUser | Platform Admin; target deactivated |
| checkInviteCode | v2 | callable | africa-south1 | inviteAttempts, inviteCodes | inviteAttempts | anyone, signed out too (rate-limited) |
| registerOwner | v2 | callable | africa-south1 | platform_config/settings, users | facilities, users (transaction) | signed in, no profile yet |
| joinWithInvite | v2 | callable | africa-south1 | inviteAttempts, inviteCodes, users, facility | users, inviteCodes, notification | signed in, no profile; rate-limited |
| joinFacilityWithInvite | v2 | callable | africa-south1 | same | users, inviteCodes, notification | assistant with no facility; rate-limited |
| addFacility | v2 | callable | africa-south1 | platform_config, users | facilities, users (transaction) | active admin under the limit |
| createInviteCode | v2 | callable | africa-south1 | users, platform_admins, facility, inviteCodes | inviteCodes create, older ones deleted | active admin of the facility, or Platform Admin |
| reassignAssistant | v2 | callable | africa-south1 | users x2, facility | users, notifications delete | active admin sharing a facility with the assistant |
| removeAssistantFromFacility | v2 | callable | africa-south1 | users x2 | users, notifications delete, Auth revoke | same |
| setAssistantStatus | v2 | callable | africa-south1 | users x2 | users, notifications delete, Auth disable/enable | same |
| platformSetUserStatus | v2 | callable | africa-south1 | platform_admins x2, users | users, Auth disable/enable | Platform Admin; target not a Platform Admin |
| syncFacilityDetails | v2 | callable | africa-south1 | users, platform_admins, facility, users array-contains | users.facilities | active admin of the facility, or Platform Admin |

`functions/scripts/check_consistency.js` is not exported or deployed. It is read-only (its test guard
throws on any write) and reads every collection of every facility, or one facility with `--facility`.
It is run by hand by the owner.

## 2. Repeated delivery (idempotency)

Firestore and Eventarc deliver an event **at least once**. A schedule can also run twice, or two
runs can overlap.

| Function | Lines | Mechanism | Run twice for one event | Verdict | Smallest fix |
|---|---|---|---|---|---|
| updateDailySalesSummary | 107-177 | `increment`, two separate `set`s, random event order | adds the figures twice | **unsafe**; **safe since BE1b-2** (marker transaction, one commit) | batch: `create(processedEvents/<key>)` + both increments; key = document path + the event's `time` (see section 6 for why not `event.id`) |
| updateDailyCollections | 195-223 | `increment` | counts the payment twice | **unsafe**; **safe since BE1b-2** | same marker; or `create` at `dailyCollections/{day}/payments/{paymentId}` and count those |
| updateDailyServiceSummary | 242-301 | `increment` x2 | doubles | **unsafe**; **safe since BE1b-2** | marker batch |
| updateDailyTransactionSummary | 318-367 | `increment` x2 | doubles | **unsafe**; **safe since BE1b-2** | marker batch |
| notifyOnPaymentReceived | 1226-1267 | `.add()` random id | two notifications | **unsafe**; **safe since BE1b-2** (id from event.id) | id `paymentReceived_<paymentId>` with `create()` |
| notifyOnServiceRecorded | 1269-1293 | `.add()` | two | **unsafe**; **safe since BE1b-2** | id `serviceRecorded_<serviceId>` |
| notifyOnNewClient | 1295-1318 | `.add()` | two | **unsafe**; **safe since BE1b-2** | id `newClient_<clientId>` |
| notifyOnProductStatusChange | 1391-1442 | `.add()`, recomputes from before/after | two of each | **unsafe**; **safe since BE1b-2** (id `<type>_<event.id>`) | id `<type>_<productId>_<event time>` |
| syncFacilityDetailsOnWrite | 1526-1535, membership.js:1020-1061 | reads the facility again and rewrites only the copies that differ | the second run finds nothing to change | **safe** | none |
| archiveOldSales / archiveOldServices | 31-91, 379-434 | batch `set` copy + `delete` | the second run finds nothing; an overlapping run writes the same copy | **safe** (Low: a payment recorded between the read and the commit is overwritten by the copy, which has no transaction; only sales untouched for 180 days) | optional: transaction per document |
| purgeOldTrash | 593-641 | deletes | deleting twice is a no-op | **safe** | none |
| recordDailySnapshots | 664-728 | `set` at a fixed id per day | overwrites with the current values | **safe** | none |
| checkSubscriptionExpiry | 752-838 | `set merge` at a fixed id; `createdAt` only when missing (read, not a transaction) | same text again | **safe** | none |
| membership callables | membership.js | transactions; invite `usedAt`; `create()` for codes | a repeated join is refused (`already-exists` / used) | **safe** | none |

Retry is off for every trigger, so today a failed event is **lost**: the summary simply stays
wrong. Turn retry on only after the markers exist. The consistency script (E1-check) is the only
thing that would notice.

**BE1b-2.** The markers exist, so retry is on for the eight triggers above. The marker key is
`event.id`: the docs never say in so many words that the id survives a redelivery, but Eventarc's
retry page says to "use the event ID as the idempotency key", the Firebase retries page says to
record "that a given event ID has already been processed", and by the CloudEvents spec the same
source and id are the same event. (The earlier idea of document path plus event time is not
needed: no trigger moves region, so no second copy of a trigger runs.) Retry lasts at most
24 hours, every 10 to 600 seconds; an event older than 6 hours is logged
(`dropped event <id> ... older than the retry limit`) and dropped, so a poison event stops after
at most about 40 attempts. Cost: one marker read and one marker write per summary event, and one
delete 7 days later. Still open (finding 4): wiping or deleting a facility fires the summary
triggers for every deleted record, which now also write markers; under a deleted facility those
are not purged (purgeOldTrash walks existing facilities). The finding 4 fix covers both.
**BE1b-3:** done. The delete branch of the three summary triggers (sales, services, transactions)
skips, writing no figure and no marker, when the facility is gone, is flagged with `deletionState`,
or the event happened inside its `lastWipe` window. A wipe and a delete also remove the markers.

## 3. Cost

Assumptions: 100 facilities with 100,000 records in each large collection. A read costs about
US$0.06 per 100,000 in most regions; the africa-south1 price is **unknown** (check the Firestore
pricing page).

| Job | Per run | At 100 x 100,000 |
|---|---|---|
| recordDailySnapshots | all products + all debts, every facility, daily | up to **20 million reads/day** (about US$12/day, US$360/month) if both are 100,000; times out long before (finding 3) |
| wipeFacilityData / deleteFacility / deleteOwnFacility | one delete per document; **plus one trigger call and 1 to 2 writes per sale, service and transaction deleted** | a 300,000-record facility = 300,000 deletes + about 300,000 trigger calls; does not finish in 60 s (finding 4) |
| archiveOldSales + archiveOldServices | at most 10 x 300 reads per facility per collection | at most 600,000 reads/day in total; 300 wasted reads per stalled facility per day, for ever (finding 8) |
| purgeOldTrash | 5 queries per facility, 300 each at most | at most 150,000 reads/day; usually 500 (one per empty query) |
| checkSubscriptionExpiry | facilities + 1 get each | about 200 reads/day |
| Each schedule | reads the whole `facilities` collection | 100 reads x 5 jobs; grows with facilities only |
| Triggers | each sale: 1 summary call + 1 product-status call per item; each payment 2 calls; each client 1 | call cost only, 1 to 3 writes each; the markers add 1 write per call |

The worst three:

1. recordDailySnapshots: full scans.
2. The delete and wipe cascade: deletes multiplied by trigger calls, and it never finishes.
3. The archive stall: wasted reads, plus live collections that never shrink, which raises the app's
   own read costs.

Outside `functions/`, already tracked as BE1 in PAGING_AUDIT.md: the facility cards read every
client and product; the clients stream stays open the whole session; Business Pulse makes 21 reads.

## 4. Callables: security

| Callable | Authenticated | Authorised | Input checks | Abuse protection | What an attacker with a valid login gets |
|---|---|---|---|---|---|
| revokeAllSessions | `context.auth` | self only | none needed | none | signs out only themselves |
| wipeFacilityData | yes | Platform Admin, or active admin + member + `createdBy` (514-542) | facilityId is a string | no App Check, no server-side confirmation (the typed confirmation is in the app only), no log entry | nothing unless they ARE the owner. With a **stolen owner token**: an irreversible wipe in one call, with no audit record. Destructive, protected by a strong check, but with no second factor |
| deleteFacility | yes | Platform Admin (889) | string | none | nothing |
| deleteOwnFacility | yes | creator + active admin (1013-1028); no assistants | string | none; no log | nothing; with a stolen owner token, the facility is gone (finding 16) |
| platformRemoveUser | yes | Platform Admin (1136) | string | none | nothing (finding 14 needed a Platform Admin; fixed BE1c-3) |
| checkInviteCode | **none** (by design) | n/a | code normalised | 5 failures / 15 min by uid or IP hash | facility name and type for a valid code; about 1 in 10^7 per guess with 100 live codes (32^6 codes in all) |
| registerOwner | yes | no profile yet | name, phone, types, detail, count limit; BE1c-3: email and phone not used by another trial | none | their own facilities and trial; with many accounts AND a new email and phone each, more trials (finding 7) |
| joinWithInvite / joinFacilityWithInvite | yes | no profile / assistant with no facility | code, name, phone | rate limit | with a valid code, **pending membership, which already opens the data** (finding 1) |
| addFacility | yes | active admin under the limit (transaction) | name, type | none | their own facilities |
| createInviteCode | yes | active admin of the facility, or Platform Admin | id checked | none | codes for their own facility |
| reassign / remove / setAssistantStatus | yes | active admin sharing a facility with the assistant | ids, action whitelist | none | acts only on assistants in their own facilities |
| platformSetUserStatus | yes | Platform Admin | status whitelist | none | nothing |
| syncFacilityDetails | yes | admin of the facility, or Platform Admin | id | none | rewrites only their own members' copies |

No destructive callable lacks a strong identity check. The gaps are: no App Check, no replay
protection, no server-side audit entry for a wipe or a delete, and no cap on instances.

## 5. Rules

Cross-facility access: every facility path goes through `isInFacility`. Platform-wide reads are
these, and each is intended:

- `public_announcements` and `app_config`: anyone, signed out too.
- `platform_config`: was anyone, any document, listable. **BE1b-1:** only `settings`, fetched by
  id, by anyone (the Register screen reads `maxFacilitiesPerAdmin` before sign-in; rules can't hide
  single fields). Listing it, and any other document, is for a Platform Admin only.
- `promotions`: any signed-in user.
- `facilities` (226-227): the creator keeps read access to a facility they are no longer in.

There is no catch-all wildcard. The only `{path=**}` match is the `payment_submissions` collection
group (542), readable by Platform Admins only. A path with no rule is refused (for example
`inviteAttempts`).

Within a facility:

- Status is never checked (finding 1).
- `isAdmin()` is the global role, so a Co-admin has full admin rights in their facility (intended).
- Clients have no field rules (finding 9).
- Sales, transactions and payments are created with few checks (finding 12).
- Notifications ignore `audience` (finding 15).
- Any member can push a counter's `value` up to any number, which skips receipt numbers (Low).
- `activity_logs` delete: any admin of the facility, Co-admin included, so a Co-admin can remove
  entries (intended for retention).

Storage: every write is checked against membership (`isMemberOf`) or against the uid in the file
name, with image types and size limits. Avatars, logos and product images can be read by anyone (on
purpose). Storage rules read `users` through `firestore.get` on `(default)`.

Rules tests (`firestore_rules_tests`):

- **Covered:** inviteCodes, payments, users (create, read, update, delete), facilities, activity
  log, stock floor, dailyReports with `private`, debts C4, sales C6, services C6, transactions C7,
  products C12, counters C9, stockAdditions and stock_adjustments C10, payment_submissions C11,
  inviteAttempts, notificationState, notifications (readAt, no delete), announcements; Storage, every
  path.
- **Not covered:**
  - clients
  - trash_* (0 mentions)
  - archived_* and the five daily summary collections (write false, 0 mentions)
  - dailySnapshots and dailyStockSnapshots
  - `isSubscriptionLocked` blocking a new sale or service
  - platform_admins, platform_config, promotions, app_config
  - the `payment_submissions` collection-group read
  - a pending or deactivated member's access: **covered since BE1b-1** (Firestore and Storage)

## 6. Region and generation plan for BE1b

(Corrected in BE1b-1 from the live function list: see the note at the top.)

**Outcome (BE1b-4).** The 5 callables moved (3 in BE1b-3, 2 in BE1b-4). The 5 schedules did NOT
move: Cloud Scheduler's locations page lists no africa-south1 (no Africa region at all), and
firebase-tools (15.24.0, `fabricator.js` `upsertScheduleV2`) creates a 2nd-gen schedule's Scheduler
job in the function's own region, with no fallback and no setting for another region. The nearest
regions with both services are in the Middle East (me-central1 Doha, me-central2 Dammam, me-west1
Tel Aviv), still away from the database. Owner decision: keep them in us-central1, written in the
code, so there is no second copy and no double run. The plan below is kept as written.

**Functions to move (10)**:

- 5 schedules: archiveOldSales, archiveOldServices, purgeOldTrash, recordDailySnapshots,
  checkSubscriptionExpiry.
- 5 1st-gen callables, converted to 2nd-gen `onCall` (request.data / request.auth): revokeAllSessions,
  wipeFacilityData, deleteFacility, deleteOwnFacility, platformRemoveUser.

**Already in africa-south1 (20)**: the 11 membership callables, and the 9 Firestore triggers
(updateDailySalesSummary, updateDailyCollections, updateDailyServiceSummary,
updateDailyTransactionSummary, notifyOnPaymentReceived, notifyOnServiceRecorded, notifyOnNewClient,
notifyOnProductStatusChange, syncFacilityDetailsOnWrite). The triggers stay where they are. Pin
their region in the code anyway (`setGlobalOptions({ region: "africa-south1" })`), so the source
says what is deployed. Because the deployed region doesn't change, the next deploy updates them in
place: no second copy is created.

**App changes** (lib/): the 5 callables are called through `FirebaseFunctions.instance`
(us-central1):

- manage_account_screen.dart:193 and :295
- facility_screen.dart:1393 (injectable `widget.functions`)
- facility_detail_screen.dart:250
- user_detail_screen.dart:336

Change these to `instanceFor(region: …)` with one shared constant (generalise
`kMembershipFunctionsRegion`). `functions/test/endpoints.test.js:70-75` currently asserts these 5
stay 1st gen in us-central1, so it must be inverted, and its region check extended to them.

**The double-copy problem**, now small. No trigger moves, so no event runs twice because of the
move. The trigger markers (findings 2 and 5) are still needed against ordinary repeated delivery,
but they are no longer a condition for the deploy. Only the 5 schedules have two copies for a
while, and every one of them is safe to run twice (section 2).

**Deploy order** (the owner runs every command; use `--only functions:<names>` so the CLI never
proposes deleting anything else):

1. **Indexes**, if BE1b adds one (for example the archive `paymentStatus` filter).
2. **Functions, new region.** Deploy the 5 schedules and the 5 callables (now 2nd gen) to
   africa-south1. The triggers get their code changes in the same deploy, in place. The old
   us-central1 schedules and callables keep running for now.
3. **Delete the old schedules** in us-central1 straight after:
   `firebase functions:delete archiveOldSales archiveOldServices purgeOldTrash recordDailySnapshots checkSubscriptionExpiry --region us-central1`.
   On the day both copies exist, each job runs twice, which is safe.
4. **The app**: the region change for the 5 callables. The v1 copies in us-central1 stay until
   installed builds (Android, iOS) have updated. The web updates on reload.
5. **Delete the 5 v1 callables** in us-central1.
6. **Rules** last (findings 12 and 15, if BE1b takes them; findings 1 and 9 are the BE1b-1 rules,
   deployed by the owner on their own).

**Risks**:

- Whether the CLI lets a 2nd-gen function take the name of a 1st-gen function that still exists in
  another region is **unknown**. Settle it by a trial deploy to a non-production project.
- Eventarc in africa-south1 is settled: the 9 triggers already run there. Whether Cloud Scheduler
  is offered in africa-south1 is still **unknown**. Check the Google Cloud locations page before
  step 2.
- africa-south1 is a higher price tier for compute.
- Running `--non-interactive` without `--force` aborts when the deploy would delete functions, and
  `--force` deletes them. Use `--only` with explicit names.
- Converting the v1 callables changes their error shape and the `context` field names. Tests must
  cover the new adapters.

## 7. App Check readiness (BE1c)

**BE1c-1 (done, monitor only; the owner's steps are in docs/APP_CHECK.md).** The questions below
are settled: `firebase_app_check 0.2.2+7` works with `firebase_core 2.32` (no other package
changed). Owner decisions that differ from the text below: iOS uses DeviceCheck until iOS ships
(App Attest needs an entitlement and an Apple team); `consumeAppCheckToken` stays false on every
callable (no limited-use tokens yet); the callables' switch is one constant, `APP_CHECK_ENFORCE`,
false. Registration runs on a second Firebase app, which gets the same App Check (without it,
enforcement would refuse every sign-up). The text below is the readiness study as written.

**App** (no `firebase_app_check` in pubspec.yaml today):

- Add the package and call `FirebaseAppCheck.instance.activate(...)` after `Firebase.initializeApp`
  (main.dart:73).
- The project is on `firebase_core ^2.30`. Whether a `firebase_app_check` release works with it, or
  the FlutterFire packages need upgrading first, is **unknown**. A `flutter pub add` dry run would
  settle it.

**Functions**:

- `onCall({ enforceAppCheck: true })` on each callable. For the membership callables, add the
  option in `membershipCallable` (index.js:1490).
- For the destructive ones, also `consumeAppCheckToken: true` (replay protection), with
  limited-use tokens in the app.

**Rules**: nothing to change. Firestore and Storage enforcement is a switch per service in the
console; rules cannot see App Check. Roll out in this order: watch the console metrics (verified and
unverified requests), then enforce callables, then Storage, then Firestore.

**Platform by platform**, if enforcement were on:

| Platform | Provider | Needed | If enforced |
|---|---|---|---|
| Web | reCAPTCHA v3 (or Enterprise) | register the site key in the console; a debug token for localhost | works once the key is set |
| Android | Play Integrity | the app in Play, or its SHA-256 registered; a debug provider for development builds | sideloaded or debug APKs refused. How the APK is distributed: **unknown** |
| iOS | App Attest (DeviceCheck fallback) | Apple team capability | works. Whether iOS ships at all: **unknown** |
| Windows, Linux, macOS desktop | **none** in FlutterFire | n/a | every enforced service refuses them. Today `firebase_options.dart:27-41` **throws** for all three, so as the code stands a desktop build cannot start Firebase. Whether "Windows" in the owner's checks (UX1c) means Chrome on Windows or a desktop build is **unknown**; ask the owner. A debug token shipped in a desktop build would be a public bypass |

Recommendation: enforce callables first, starting with `checkInviteCode`, `registerOwner` and the
joins, where the abuse is anonymous or bulk. Keep Firestore and Storage enforcement off until the
desktop question is answered.

## 8. Unknowns, and what settles them

| Unknown | How to settle it |
|---|---|
| ~~What is actually deployed, and in which regions~~ | **settled (BE1b-1)**: 20 in africa-south1, 10 in us-central1 (note at the top) |
| Whether the trigger event `id` is the same for two copies of one trigger | log both ids for one write during Phase B, or in the emulator |
| Whether `rawRequest.ip` is the client address (finding 11) | log the hash from two networks |
| ~~Cloud Scheduler availability in africa-south1~~ (Eventarc: settled, the triggers run there) | **settled (BE1b-4)**: not offered (Cloud Scheduler locations page); the schedules stay in us-central1 (section 6) |
| Same function name, v1 in us-central1 and v2 in africa-south1, side by side | **relied on (BE1b-3)**: Firebase documents that names are unique per region; the blocked case is changing generation in the same region. Not tried: the first deploy settles it (if the CLI offers to delete the us-central1 copies, answer N) |
| africa-south1 Firestore and Functions prices | the pricing pages |
| Whether the app's summary date keys are local or UTC dates (finding 13) | read the callers of `SalesSummaryService._fmt` |
| Whether the slowdown noted at rules:8-18 came from the status field | measure in the emulator: the same `get()` is cached within one evaluation |
| ~~Which collections the wipe should remove (finding 10)~~ | **settled (BE1b-3)**: owner decisions, finding 10 |
| `firebase_app_check` compatibility with firebase_core 2.x | a `flutter pub add` dry run |
| Desktop builds, Android distribution, whether iOS ships | the owner |
| ~~`platform_config` contents~~ | **settled (BE1b-1)**: the app reads only `settings` (prices, trialDays, maxFacilitiesPerAdmin, maintenanceMode and maintenanceMessage, minimumVersion); before sign-in only maxFacilitiesPerAdmin (Register). Now: `settings` fetched by id by anyone; listing, and any other document, Platform Admin only |

## 9. Open items (BE1b-3, updated BE1b-4, BE1c-1, BE1c-2a, BE1c-2b, BE1c-3, BE1c-3b)

| Item | What is left | Who decides |
|---|---|---|
| Stock snapshot: filed under the day that ended, read under today | The daily report reads `dailyStockSnapshots/{today}` for the opening stock (daily_report_service.dart:263); the server files the snapshot under the day that ended, so the read finds nothing and the report uses its computed opening. Above 500 KB the map is now split into `{day}_pN` parts with no `{day}` document, which keeps that behaviour. Decide: use the snapshot (read the ended day, and the parts) or drop the stock snapshot. | owner |
| A late trigger delivery after a delete | A delete unlinks every member first (so nobody can write), sweeps every remaining subcollection and then deletes the facility document. A create or update event of the facility, delivered after that last step (a retry, at most 6 hours later), can still write one summary, marker or notification under the deleted facility. The delete branch checks the facility; by owner decision the create and update branches read nothing more. Tiny and harmless (nobody can read it), but not zero. | noted |
| Records added during a wipe | Members keep working while a wipe runs. A record created after its collection was emptied survives the wipe (its summary may survive too: summaries are emptied last). The wipe dialog is on the starting device only. | noted |
| The schedules' region | **Accepted (BE1b-4)**: the 5 schedules stay in us-central1 (Cloud Scheduler is not offered in africa-south1), written in the code. Revisit if Google adds Cloud Scheduler to africa-south1: then the move is a new copy in africa-south1 and an immediate delete of the us-central1 schedules (every job is safe to run twice, section 2). | owner, if Scheduler arrives |
| `_jobs/*` | Server-only documents: `recordDailySnapshots` (reset each day; a deleted facility's entry stays until the next day; BE1b-4: `attemptRuns` too) and, BE1b-4, `archiveOldSales`, `archiveOldServices` and `purgeOldTrash` (written only when a run runs out of time: where the next run starts). | none |
| The v1 copies | wipeFacilityData, deleteFacility and deleteOwnFacility (BE1b-3), and revokeAllSessions and platformRemoveUser (BE1b-4), 1st gen, stay in us-central1 until installed apps have updated; the owner deletes them (docs/BE1B3_DEPLOY.md, docs/BE1B4_DEPLOY.md). | owner |
| Findings 14 and 18 on platformRemoveUser | **Fixed BE1c-3** (deploy pending: `firebase deploy --only functions:platformRemoveUser`). Order now: signed in, userId, caller a Platform Admin, target not a Platform Admin, then (no profile: Auth cleanup only), target deactivated, profile, Auth account. A failed profile delete is logged and answers a fixed `internal` message; the app shows its own sentence for `internal` (FriendlyError), so no app change. The us-central1 1st-gen copy keeps the old order until the owner deletes it (row "The v1 copies"). | owner (deploy) |
| App Check enforcement (BE1c-1) | Built and shipped in monitor mode: nothing is refused. Enforcement is the owner's, product by product, in the order and with the checks in docs/APP_CHECK.md (callables by flipping `APP_CHECK_ENFORCE`, then Storage, Firestore, Authentication in the console). The us-central1 1st-gen copies have no switch: delete them before enforcing the callables. | owner |
| iOS App Attest | iOS uses DeviceCheck in release. App Attest when iOS ships: the App Attest entitlement, an Apple team, the provider switched to `appAttestWithDeviceCheckFallback`, App Attest registered in the console. Whether iOS ships: **unknown**. | owner |
| Android distribution | Play Integrity vouches only for an app installed from Google Play (internal testing counts). A sideloaded APK, or a phone without Google Play services, is refused once Firestore or Storage is enforced. Google Play or not decides whether Android can be enforced. | owner |
| Facility counters (BE1c-2a) | `counters/productStats` {total, sellable, lowStock} and `counters/clientStats` {total, types}, written only by `updateProductCounters` / `updateClientCounters` (onDocumentWritten, retry on, counted once per event with the `_processedEvents` marker, deletes during a wipe or delete skipped) and `rebuildFacilityCounters` (2nd gen, africa-south1, CALLABLE_OPTIONS, Platform Admin only; the operator console's "Rebuild counters"). A missing counter (never built, or after a wipe: `counters` is wiped) is built from the whole collection inside the trigger's transaction and stamped `rebuiltAt` (commit time); events at or before it are skipped. Rules unchanged: `counters` is member-read, and the app can only write a `value` field there (receipt numbers), so it cannot change these fields. Cost: one extra read (the counter) per product or client write, plus the marker. | noted |
| Counter drift | The counts are exact by construction (each event once, the same definitions as the app, a shared fixture tests both). **Checked nightly (BE1c-2b):** `recordDailySnapshots` compares `productStats` with the products it already pages (the counter read before and after the pages; a counter that moved in between is not compared) and `clientStats.total` with its `count()`, three point reads a facility; a mismatch is one JSON log line (`message: "counter check: mismatch"`) and `_jobs/recordDailySnapshots.counterCheck.{facility}`, shown by the console through `getCounterCheck` (Platform Admin). Never repaired: the owner uses Rebuild counters. Left: a change whose trigger has not run by 00:00 can show as a one-night mismatch; act when it is there two nights running. | owner (repair) |
| Insights breakdowns (BE1c-2b) | `dailySummaries/breakdown_{day}` and `dailyServiceSummaries/breakdown_{day}`, written by the two summary triggers in the same transaction and under the same marker (one more read per event: the breakdown), capped at 1,000 names of 300 bytes a day (about 341 KB at worst; past it `other` and `capped`). The app reads a day raw when its breakdown and day summary disagree or it is capped, so correctness never depends on them; `rebuildInsightsDays` (2nd gen, africa-south1, Platform Admin, 31 days a call) recounts old days. Same collections, so no rule change; their maps are exempt from single-field indexes (docs/BE1C2B_INDEXES.md). Not covered: a breakdown is by stored name, so a product renamed mid-month shows as two names, as it did read raw. | noted |
| Free-trial limit (BE1c-3, finding 7 second half) | **Built** (deploy pending: the `TRIAL_KEY_SECRET` secret first, docs/BE1C3_DEPLOY.md). `registerOwner` refuses a new account whose normalised email (lower case; Gmail dots and +tags) or phone (the app's phoneKey) holds a key of another uid; keys are HMAC-SHA256 with the secret, in `trialKeys` (server-only), written in the same transaction as the profile, so a failed registration uses nothing. `addFacility` gives the owner's one trial end (`ownerTrials/{uid}`), so deleting a facility and adding another no longer restarts it; past the end, a new facility needs a subscription. Console: Settings, Free Trial Limit (`manageTrialKeys`: attempts, look up, grant one exception, clear). Kept indefinitely; facility and account deletion leave them. Left, by decision: no per-network cap, no required email verification; a new email with a made-up phone still gets a trial; the secret must never change. | owner |
| Tests that depend on the date (BE1c-3b) | **Fixed (BE1c-3b), test code only.** On 2026-12-10 the functions suite gave 340/349: counters and breakdowns built events from fixed times (2026-12-08) while `isTooOld` measured their age by the real clock (6-hour window), and one deletion test passed only because its fixed-date events were dropped for their age before the wipe check. Now one shared clock (functions/test/test_clock.js) and a guard (clock_guard.test.js); a wipe takes time under it (`commitsTake`). Flutter: no test failed with the real clock moved +40 and +400 days (121 files, probe); 64 files still read the real clock through `Timestamp.now()` or a fake Firestore without a clock, now the test clock, and the guard refuses both. Left (app code, not changed here): `Timestamp.now()` in debtors_screen.dart and user_detail_screen.dart; `DateTime.now` as the default clock of updates_carousel.dart (the New chip), announcement_service.dart, notification_feed.dart, notification_state_service.dart, support_contact_store.dart. Tests inject theirs, or pair with `wallClock()`. | noted |
| Home's raw windows | Product movement and Visit activity still read every sale and service of 7 or 30 days (`InsightsDataLoader`). Next: BE1c-2c, from the breakdowns (quantity by name is stored; slow movers need the product ids sold). | owner (scope) |
| Read counter in the app | Not built (PAGING_AUDIT, BE1c-2b): 149 direct `FirebaseFirestore.instance` calls in 80 files and no read hook in cloud_firestore. Tests measure each screen; Cloud Monitoring `document/read_count` gives a live figure. | owner |
| Expired products | Not a counter: expiry moves with the clock. One `count()` of `expiry < now` (billed per 1,000 expired). | noted |
