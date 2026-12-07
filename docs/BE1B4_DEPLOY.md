# BE1b-4: owner deploy steps and checks

The last two 1st-gen callables move to 2nd gen in africa-south1, and the five nightly schedules get
fixed times, retries and a time budget **in us-central1, where they already run**. Nothing here was
deployed or pushed by Claude. No rules, Storage rules, index or pubspec change.

Why the schedules stay in us-central1: Cloud Scheduler is not offered in africa-south1, and the
Firebase CLI creates a schedule's Scheduler job in the function's own region, so a schedule deployed
there would have nothing to start it (BACKEND_AUDIT finding 6, section 6).

## Before you start

BE1b-3 must be deployed first (docs/BE1B3_DEPLOY.md), above all its two indexes: the archive jobs
query `paymentStatus` + `updatedAt` and archive nothing without them.

## Order, and why

1. **Functions first, then the app.** The new app calls `platformRemoveUser` and `revokeAllSessions`
   in **africa-south1**. If the app went first, those calls would reach functions that aren't there
   yet. Installed apps keep calling the old 1st-gen copies in us-central1, which stay deployed, so
   the functions can go first with nothing breaking:

   ```
   firebase deploy --only functions:platformRemoveUser,functions:revokeAllSessions,functions:archiveOldSales,functions:archiveOldServices,functions:purgeOldTrash,functions:recordDailySnapshots,functions:checkSubscriptionExpiry
   ```

   - Run it **without** `--non-interactive`. The CLI will probably list `platformRemoveUser` and
     `revokeAllSessions` in **us-central1** as "not in your local source" and ask whether to delete
     them. **Answer N.** Those copies must stay until installed apps have updated. (With
     `--non-interactive` the deploy would stop at that question instead.)
   - The two callables are **created** in africa-south1 (new functions, same names).
   - The five schedules are **updated in place** in us-central1: same functions, same Scheduler jobs
     (`firebase-schedule-<name>-us-central1`), new times and settings. No second copy is created,
     so no job runs twice because of this deploy.
   - `checkSubscriptionExpiry` is in the list too (your list in the decision left it out): it gets
     the 2 retries and the 300 s timeout from the same decision, at its unchanged time.
   - On the day of the deploy one of the three sweeps may run once at its old time and again at its
     new one. That is harmless: each is safe to run twice.

2. **The app** (web: deploy and reload; Android and iOS: the next build).

3. **Later, by you:** once installed apps have updated, delete the old callables. Always pass
   `--region us-central1`: without it the command would offer to delete the new africa-south1
   copies too.

   ```
   firebase functions:delete platformRemoveUser revokeAllSessions --region us-central1
   ```

   (The BE1b-3 copies are deleted the same way: `firebase functions:delete wipeFacilityData
   deleteFacility deleteOwnFacility --region us-central1`.)

No schedule is to be deleted: the five stay where they are.

## New times (East Africa time)

| Job | Before | After | Timeout | Memory | Scheduler retries |
|---|---|---|---|---|---|
| recordDailySnapshots | every 30 min 00:00 to 05:30 | unchanged | 540 s | 512 MiB | none (its own re-run) |
| checkSubscriptionExpiry | 00:30 | unchanged | 300 s (was 60) | 256 MiB | 2 |
| archiveOldSales | every 24 hours (UTC) | 02:00 | 300 s (was 60) | 512 MiB (was 256) | 2 |
| archiveOldServices | every 24 hours (UTC) | 02:20 | 300 s | 512 MiB | 2 |
| purgeOldTrash | every 24 hours (UTC) | 02:40 | 300 s | 512 MiB | 2 |

The three sweeps stop after about 4 minutes (between batches, never inside one) and the next night
carries on where they stopped; `_jobs/<name>` holds the place only when that happens.

## Manual checks

1. **Cloud Scheduler** (console, Cloud Scheduler, region us-central1): the five jobs
   `firebase-schedule-<name>-us-central1` show the times and time zone above
   (`0 2 * * *`, `20 2 * * *`, `40 2 * * *`, `30 0 * * *`, `0,30 0-5 * * *`, Africa/Dar_es_Salaam),
   and the four with retries show "Max retry attempts: 2". There is no schedule job in any other
   region.
2. **Functions list** (`firebase functions:list`): `platformRemoveUser` and `revokeAllSessions`
   appear twice (v2 africa-south1, v1 us-central1) until step 3; the five schedules once each, v2,
   us-central1.
3. **The next night, Logs** (us-central1), one line per job, each once:
   `Sales archive sweep complete.` (about 02:00), `Services archive sweep complete.` (02:20),
   `Trash purge sweep complete.` (02:40), and for recordDailySnapshots
   `Daily snapshot sweep for <day>: complete.` once, then nothing new from the later half-hourly runs.
   checkSubscriptionExpiry logs nothing on success: check one execution at 00:30 in its log.
   `out of time` should not appear on a small project.
4. **Log out of all devices** (Manage Account) with a test account: you are signed out, and the
   function's log in **africa-south1** shows the call (none in us-central1).
5. **Remove user** (operator console) on a deactivated throwaway account: the account is removed,
   and the log in **africa-south1** shows the call. Try it once on an active account: it is refused
   ("Deactivate this account first before removing it.").
