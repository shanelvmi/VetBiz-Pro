# BE1c-2b: owner deploy steps and checks

Insights that stays cheap as sales grow, a nightly counter check, and the read counter question
(docs/PAGING_AUDIT.md, section BE1c-2b). Nothing here was deployed or pushed by Claude. **No rules,
Storage rules or pubspec change.** Indexes: two single-field exemptions, no composite index
(docs/BE1C2B_INDEXES.md).

## What is new on the server

| Function | Kind | Change |
|---|---|---|
| `updateDailySalesSummary` | Firestore trigger (existing) | also keeps `dailySummaries/breakdown_{day}`: per item name, revenue, quantity, items; `saleCount` |
| `updateDailyServiceSummary` | Firestore trigger (existing) | also keeps `dailyServiceSummaries/breakdown_{day}`: per service name, count and revenue; `serviceCount` |
| `rebuildInsightsDays` | callable, 2nd gen, africa-south1, `CALLABLE_OPTIONS`, Platform Admin only | counts a facility's breakdowns again, `from`..`to`, at most 31 days a call |
| `recordDailySnapshots` | schedule (existing, us-central1) | also compares `productStats` and `clientStats` with the real figures; a mismatch is one log line and goes in `_jobs/recordDailySnapshots.counterCheck`; never repaired |
| `getCounterCheck` | callable, 2nd gen, africa-south1, `CALLABLE_OPTIONS`, Platform Admin only | what that check found for one facility (the console reads it: `_jobs` has no rule) |

The breakdowns are written in the same transaction and under the same `_processedEvents` marker as
the day summary, so they are counted once. A payment on a sale changes nothing in a breakdown, and
nothing is written for it. Each trigger reads one more document per event (the breakdown).

## Order, and why

1. **Functions first.** The triggers must be writing breakdowns before the app reads them. The new app
   still works without them: a day with no breakdown, or one that disagrees with its day summary, is
   read raw (correct figures, the old cost for that day). Deploy only these five:

   ```
   firebase deploy --only functions:updateDailySalesSummary,functions:updateDailyServiceSummary,functions:recordDailySnapshots,functions:rebuildInsightsDays,functions:getCounterCheck
   ```

   (A plain `--only functions` would also ask about the 1st-gen copies still in us-central1; see
   docs/BE1B4_DEPLOY.md: answer N.)
2. **Indexes** (the two exemptions): `firebase deploy --only firestore:indexes --non-interactive`.
   Nothing builds; check they show under Indexes, Single field, Exemptions. Nothing waits on them.
3. **The app** (web build as usual).
4. **Old days.** A day summarised before step 1 has no breakdown, so Insights reads it raw until it
   leaves the 30-day window. To make it cheap at once: operator console, open the facility,
   **Rebuild Insights (30 days)**. It reports how many days it counted. Not needed for correctness.
   For a stretch further back, call `rebuildInsightsDays` with `from`/`to` in pieces of 31 days.

## Checks (after the deploy)

1. Record a sale with two products. Console, Firestore: `facilities/{id}/dailySummaries/breakdown_<today>`
   exists; `saleCount` equals `dailySummaries/<today>.saleCount`; `products` has `k<name>` entries
   with `r` (revenue), `q` (quantity), `n` (items).
2. Edit that sale's items, then delete it (to Trash), then restore it: after each, the breakdown
   follows (the deleted sale's names go; they come back on restore). A payment on it writes nothing
   new in the breakdown.
3. A service: `dailyServiceSummaries/breakdown_<today>` with `serviceTypes.k<name>` {c, r}.
4. Insights: the trend, Top 5 products and Services by type show the same figures as before the
   deploy for the same facility (open it on the old app and the new one side by side). Two products
   of exactly equal revenue now stand in name order.
5. Operator console, the facility: **Rebuild Insights (30 days)**: "Insights rebuilt: 30 days". Then
   the `breakdown_` documents of older days exist, each with `rebuiltAt`.
6. Operator console, **Last counter check**: after the next night (00:00 EAT), "the counters agree"
   (or a mismatch with both figures). To see a mismatch on a test facility: in the console, change
   `counters/productStats.total`; the next night's check reports it once (Logs Explorer:
   `jsonPayload.message="counter check: mismatch"`, or the text in the log line), and the counter
   is not changed. Rebuild counters repairs it.
7. Wipe a test facility: no `breakdown_` document is left.
8. Functions log: no `updateDailySalesSummary` / `updateDailyServiceSummary` errors.

## Reads a screen costs (the owner's question)

Not built in the app (see PAGING_AUDIT, BE1c-2b, "Read counter"). To see what one screen costs live:
Google Cloud console, Monitoring, Metrics explorer, metric `firestore.googleapis.com/document/read_count`
(Firestore Instance), one-minute alignment. Open only that screen on one device in a quiet minute; the
bar for that minute is its cost. The tests measure each screen exactly (`CountingFirestore`).

## Rollback

The app needs nothing from the server to stay correct: with no breakdowns it reads raw. To stop
writing them, deploy the previous `updateDailySalesSummary` / `updateDailyServiceSummary`; the
`breakdown_` documents can stay (they are ignored by every other reader) or be deleted. The counter
check only reads and logs; `rebuildInsightsDays` and `getCounterCheck` can be deleted with
`firebase functions:delete rebuildInsightsDays getCounterCheck --region africa-south1`.
