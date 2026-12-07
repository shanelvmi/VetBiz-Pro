# BE1b-3 indexes

Two composite indexes, added to `firestore.indexes.json` (additive: no existing index was removed
or changed). Both are for the daily archive jobs (BACKEND_AUDIT finding 8), which now ask for
archivable records directly instead of reading the 300 oldest and skipping the ones that owe money.

| Collection (scope) | Fields | Query (functions/index.js, `archivePaidOldRecords`) |
|---|---|---|
| `sales` (collection) | `paymentStatus` ASC, `updatedAt` ASC | `where paymentStatus == 'Paid'`, `where updatedAt < cutoff`, `orderBy updatedAt asc`, `limit 300`, `startAfter` the last one read |
| `services` (collection) | `paymentStatus` ASC, `updatedAt` ASC | the same on `services` |

Without them the query fails with FAILED_PRECONDITION and the job logs "Error archiving sales for
facility ..." for every facility (each facility is caught on its own, so nothing else breaks, but
nothing is archived).

No other BE1b-3 query needs a new index:

- The wipe and the delete read each collection with `limit` only (document-id order).
- `inviteCodes where facilityId ==` and `users where facilityIds array-contains` use single-field
  indexes.
- The snapshot job pages products by document id, and uses `sum()` and `count()` with no filter.

Deploy (the owner runs it; indexes first, before the functions):

```
firebase deploy --only firestore:indexes --non-interactive
```

Wait until both show **Enabled** in the console (Firestore, Indexes) before deploying the functions.
