# BE1c-2a: indexes

**No new index; `firestore.indexes.json` is unchanged.** Every query BE1c-2a adds filters or orders
on one field, which Firestore's automatic single-field indexes answer (the file has no field
overrides that turn any of them off).

| Query | Collection | Field |
|---|---|---|
| Expired products, `count()` | products | `expiry <` now |
| New clients this month, `count()` | clients | `createdAt` range |
| The newest client | clients | `createdAt` descending, limit 1 |
| Dashboard search by name | clients | `nameLower` prefix, ordered by it |
| Dashboard search by phone | clients | `phoneKey` prefix, ordered by it |
| Export, Clients sheet, pages | clients | `name` ascending, startAfter |
| Picker team counts, in pieces of 30 | users | `role ==` + `facilityIds array-contains-any` (the query it always ran) |

The counter documents are read by id.
