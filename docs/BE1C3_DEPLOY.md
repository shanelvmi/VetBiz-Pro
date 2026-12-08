# BE1c-3: owner deploy steps and checks

One free trial per person (BACKEND_AUDIT finding 7, second half), and findings 14 and 18 in
`platformRemoveUser`. Nothing here was deployed or pushed by Claude. **No rules, Storage rules,
pubspec or index change** (no BE1C3_INDEXES.md: the one new query, the console's latest refused
registrations, orders `trialAttempts` by `at`, which the automatic single-field index serves).

## What changes

| Piece | Change |
|---|---|
| `registerOwner` | Refuses a new account whose email or phone number has had a free trial (`failed-precondition`, `details.reason: "trialUsed"`; the app shows its own sentence, English or Kiswahili). Writes the keys and `ownerTrials/{uid}` in the same transaction as the profile and facilities. One log line per registration. Bound to the secret. |
| `addFacility` | A facility added later gets the owner's one trial end (`ownerTrials/{uid}`): the rest of it while it runs, an end already past after it (the facility starts in grace or read-only and needs a subscription). |
| `manageTrialKeys` | New callable, 2nd gen, africa-south1, `CALLABLE_OPTIONS` + the secret, Platform Admin only: refused registrations, look up, grant exception, clear. |
| `platformRemoveUser` | Findings 14 and 18 (see the BE1c-3 ledger row). |
| The app | The refusal's sentence (`register_trialUsed`, Kiswahili draft); console Settings, **Free Trial Limit** card. |

Server-only collections (no rule matches them; the app can neither read nor write them):
`trialKeys/{hmac}` (kind, uid, when; an exception flag), `trialAttempts/{id}` (when; whether the
email and/or the phone matched), `ownerTrials/{uid}` (the person's trial end). No email, phone
number or IP is stored: only HMAC-SHA256 keys made with the secret. They are kept indefinitely:
deleting a facility or an account does not give a second trial. No backfill: owners registered
before this have no keys (their first added facility starts their one trial).

## Order

1. **The secret, first.** Any long random value, kept by you (it is never in the repo):

   ```
   firebase functions:secrets:set TRIAL_KEY_SECRET
   ```

   Paste the value when asked (for example the output of `openssl rand -hex 32`). **Never change
   it** once registrations have used it: every stored key would stop matching, so everyone could
   have another trial. Without it, `registerOwner` refuses every registration ("Registration is
   not available right now."), so it must exist before step 2.
2. **The functions**:

   ```
   firebase deploy --only functions:registerOwner,functions:addFacility,functions:manageTrialKeys,functions:platformRemoveUser
   ```

   The deploy grants these functions access to the secret. Answer N to deleting the us-central1
   1st-gen copies (docs/BE1B4_DEPLOY.md).
3. **The app** (web build as usual).

## Checks (throwaway accounts; phone numbers you control or made up)

1. Register owner A (email `x@gmail.com`, phone `0712 000 001`): works, a 14-day trial (or
   `trialDays`). Console, Firestore: two `trialKeys` documents (ids are long hex, no email or
   number in them) and `ownerTrials/{A's uid}`.
2. Register owner B with the same email in another spelling (`X.x+b@gmail.com`) and a new phone:
   refused with "This email or phone number has already had a free trial. Contact support to
   continue." Nothing is created; the sign-in account is removed again by the app.
3. Owner C, a new email, phone `+255 712 000 001`: refused (the same number).
4. Console, Settings, **Free Trial Limit**: **Trial attempts** lists the two, "email matched" and
   "phone matched", with times. **Look up** `0712 000 001`: has had a free trial.
5. **Grant exception** for `0712 000 001` and for B's email; B registers again: works, once. A
   fourth account with that email: refused again.
6. As A: add a facility: the same trial end as A's first facility. Delete it (View Facilities) and
   add another: still A's end, not a new 14 days. After A's trial has ended (set `trialDays` to 1
   for a test owner, or wait): a new facility starts in grace / read-only, the banner and notice
   say the trial has ended, and Subscription offers the plans.
7. A failed registration (turn the network off at the last step, or cancel): the retry with the
   same email and phone works.
8. **Clear** an email: Look up says it has not had a trial.
9. Functions logs: one line per registration, `{"message":"registerOwner","outcome":...,"ipTag":...}`,
   no IP address.
10. Findings 14 and 18: console, remove a deactivated user: still removed.

## What this does NOT stop

A new email with a made-up phone number still gets a trial: the number is never verified (no
SMS), and a new email address is free. App Check (BE1c-1, monitor mode) makes scripted sign-ups
harder, not a person registering by hand. The log lines (`ipTag`) show many registrations from one
network; a per-network cap (option 2) and required email verification (option 3) were not built,
by decision. A Co-admin (an assistant made admin) has no `ownerTrials` yet: their first added
facility starts one trial, once.

## Rollback

Redeploy the previous `registerOwner` and `addFacility`; the three collections can stay (nothing
else reads them) or be deleted. `firebase functions:delete manageTrialKeys --region africa-south1`.
The secret can be destroyed with `firebase functions:secrets:destroy TRIAL_KEY_SECRET` once no
function uses it.
