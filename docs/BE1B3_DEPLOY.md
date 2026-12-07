# BE1b-3: owner deploy steps and checks

Wipe and delete in pieces (2nd gen, africa-south1), the summary triggers quiet during them, the daily
snapshot job and the archive jobs for big facilities. Nothing here was deployed or pushed by Claude.
No rules, Storage rules or pubspec change.

## Order, and why

1. **Indexes first.** The archive jobs now query `paymentStatus` + `updatedAt`. Without the two new
   indexes that query fails (the job logs an error for each facility and archives nothing):

   ```
   firebase deploy --only firestore:indexes --non-interactive
   ```

   Wait until both new indexes (sales and services: paymentStatus, updatedAt) show **Enabled**.

2. **Functions before the app.** The new app calls `wipeFacilityData`, `deleteFacility` and
   `deleteOwnFacility` in **africa-south1**. If the app went first, those calls would reach functions
   that don't exist there yet and fail. Apps already installed keep calling the old 1st-gen copies in
   us-central1, which stay deployed, so the functions can go first with nothing breaking:

   ```
   firebase deploy --only functions:wipeFacilityData,functions:deleteFacility,functions:deleteOwnFacility,functions:updateDailySalesSummary,functions:updateDailyServiceSummary,functions:updateDailyTransactionSummary,functions:recordDailySnapshots,functions:archiveOldSales,functions:archiveOldServices
   ```

   - Run it **without** `--non-interactive`. The CLI will probably list `wipeFacilityData`,
     `deleteFacility` and `deleteOwnFacility` in **us-central1** as "not in your local source" and ask
     whether to delete them. **Answer N.** Those copies must stay until installed apps have updated.
     (With `--non-interactive` the deploy would stop at that question instead.)
   - If the BE1b-2 functions deploy has not been run yet, run the BE1b-2 command (RUNBOOK2, row
     BE1b-2) first. Its list overlaps this one; deploying the same function twice is harmless.
   - The three summary triggers update in place in africa-south1. recordDailySnapshots,
     archiveOldSales and archiveOldServices update in place in us-central1 (their region is not
     changed in this block). recordDailySnapshots now runs every 30 minutes from 00:00 to 05:30 EAT.

3. **The app** (web: deploy and reload; Android and iOS: the next build).

4. **Later, by you:** once installed apps have updated, delete the old copies:

   ```
   firebase functions:delete wipeFacilityData deleteFacility deleteOwnFacility --region us-central1
   ```

No rules deploy is needed.

## Manual checks (with a throwaway facility)

Use a test account and a facility made only for this.

1. Create the facility. Add 2 products (one with a picture), 2 clients, a cash sale, a credit sale,
   a payment on it, a service, an expense. Generate today's report. Submit one payment for the
   subscription (with a proof picture). Create an invite code. Look at the activity log.
2. **Wipe** it: Manage Account, Wipe All Business Data, type ERASE.
   - A dialog shows "... records removed so far..." and closes by itself; then "All business data
     permanently wiped".
   - In the Firebase console, under `facilities/<id>`: **gone**: sales, services, clients, products
     (and batches), transactions, payments, debts, the daily summaries and collections, dailyReports,
     dailySnapshots, dailyStockSnapshots, notifications, notificationState, counters, stockAdditions,
     stock_adjustments, trash_*, `_processedEvents`, `_deletion`. **Still there**: the facility
     document (name, settings, subscription dates), `payment_submissions`, `activity_logs` with a new
     line "Facility data wiped by <your name>". The facility has `lastWipe` and no `deletionState`.
   - `users`: you and any assistant still have the facility. `inviteCodes`: the code is still there.
   - Storage: `product_images/<id>/` is empty; `payment_proofs/<id>/` and the logo are still there.
   - Wait a minute and look again: no `dailySummaries` or `_processedEvents` came back.
3. Add one sale after the wipe: today's `dailySummaries` document appears with that sale once.
4. **Delete** it: Facilities, the facility, Delete, type its name. (Remove or reassign assistants
   first; the server refuses otherwise.)
   - The progress dialog closes, "Facility deleted", and the app moves to another facility or the
     no-facility screen.
   - Console: `facilities/<id>` does not exist, and nothing under it is listed. No `inviteCodes`
     document has this facility's id. Storage: no `facility_logos/<id>.png`, `product_images/<id>/`
     or `payment_proofs/<id>/`. Your `users` document no longer lists the facility.
5. In the operator console, delete a second throwaway facility (Delete Facility): the same result.
6. Logs (africa-south1): `wipe of facility ... failed at` or `delete of facility ... failed at`
   should not appear. `delete event ... not counted` lines are expected during the wipe and delete.
7. After 00:00 EAT: `_jobs/recordDailySnapshots` has the day that ended with `complete: true`, and
   each facility has its `dailySnapshots/<day>`. The next half-hourly runs log nothing new.
