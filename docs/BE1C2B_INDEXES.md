# BE1c-2b: indexes

**No new composite index.** Two single-field **exemptions** are added to `firestore.indexes.json`
(`fieldOverrides`, which was empty). Nothing else in the file changed.

| Collection group | Field | Indexes | Why |
|---|---|---|---|
| `dailySummaries` | `products` | none | the Insights breakdown map (`breakdown_{day}` documents): up to 1,000 names a day, each with three numbers. Nobody queries it; left indexed, every sale would rewrite up to 6,000 index entries of that document |
| `dailyServiceSummaries` | `serviceTypes` | none | the same for services |

The day summary documents have no field of either name, so nothing they are queried by changes.

Every query BE1c-2b adds:

| Query | Collection | Index |
|---|---|---|
| Day summaries from a day on (`__name__ >= day`, `<= 9999-12-31`) | dailySummaries, dailyServiceSummaries | built in (document id) |
| Breakdowns from a day on (`__name__ >= breakdown_day`, `<= breakdown_9999-12-31`) | the same | built in |
| One day raw (`timestamp >= day`, `< next day`) | sales | automatic single-field |
| One day raw (`serviceDate >= day`, `< next day`) | services | automatic single-field |
| Rebuild, one day (`timestamp` / `serviceDate` range), live and archived | sales, archived_sales, services, archived_services | automatic single-field |

The counter check reads three documents by id.

Deploy: `firebase deploy --only firestore:indexes --non-interactive` (after the functions; see
docs/BE1C2B_DEPLOY.md). An exemption does not build anything: it applies within minutes. The console
shows it under Firestore, Indexes, Single field, Exemptions.
