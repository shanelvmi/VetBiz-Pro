# BE1c-2a: owner deploy steps and checks

Facilities counts and the whole-clients stream (docs/PAGING_AUDIT.md, section BE1c-2a). Nothing here
was deployed or pushed by Claude. **No rules, Storage rules, index or pubspec change** (indexes:
docs/BE1C2A_INDEXES.md).

## What is new on the server

| Function | Kind | What it does |
|---|---|---|
| `updateProductCounters` | Firestore trigger, `facilities/{f}/products/{p}`, retry on | keeps `facilities/{f}/counters/productStats` {total, sellable, lowStock, rebuiltAt} |
| `updateClientCounters` | Firestore trigger, `facilities/{f}/clients/{c}`, retry on | keeps `facilities/{f}/counters/clientStats` {total, types, rebuiltAt} |
| `rebuildFacilityCounters` | callable, 2nd gen, africa-south1, `CALLABLE_OPTIONS`, Platform Admin only | counts one facility's products and clients again |

The triggers use the same options as the existing summary triggers. `applyOncePerEvent` gained an
optional `replace` (set without merge); the summary triggers do not use it, so their behaviour is
unchanged.

## Order, and why

1. **Functions first.** The new app reads the counters; with no counter (no `rebuiltAt`) it counts
   from the documents, exactly as before, so an app deployed first still works, only at the old cost.
   Deploy only the three new functions:

   ```
   firebase deploy --only functions:updateProductCounters,functions:updateClientCounters,functions:rebuildFacilityCounters
   ```

   (A plain `--only functions` would also ask about the 1st-gen copies still in us-central1; see
   docs/BE1B4_DEPLOY.md: answer N.)
2. **Indexes: none.**
3. **The app** (web build as usual; `tool\serve_web.ps1` now also passes `APP_CHECK_WEB_KEY`, from
   `-AppCheckWebKey` or the environment variable).
4. **Build the counters of the facilities that already exist.** A counter is built by the first
   product (or client) change after the deploy. To build them at once: operator console, open each
   facility, **Rebuild counters**. It reports the totals it counted. Until then that facility's
   screens read as before (correct numbers, the old cost).

## Checks (after the deploy)

1. Console, Firestore: after adding a product to a facility, `facilities/{id}/counters/productStats`
   exists with `rebuiltAt`, and `total` equals the facility's number of products.
2. Facilities screen: the cards of the facility shown read Total, Sellable, Low stock, Expired and
   Sales this month as before ('-' for a moment while they load). Switch to another facility: its
   figures load then. Compare with Products / Stock Alerts.
3. Add a product, edit one to an empty shelf, delete one (to Trash), restore it: after each, the
   Facilities figures (re-open the screen) follow.
4. Dashboard: Total clients and its trend as before. Add a client: the number goes up by one within
   a few seconds (the trigger), on a second device too.
5. Clients screen (PC): the four cards (total, new this month, most active type with %, last added)
   as before. Phone: the summary line, and the summary sheet (it loads its figures when opened).
6. Dashboard search: "mwa" finds Mwajuma; a phone prefix ("0712") finds the numbers starting so.
   The middle of a name ("juma") no longer finds Mwajuma (owner decision, the Clients screen's
   search does the same).
7. Sales and Services: a sale's details show the client's phone under the name, as before.
8. Settings, Export data, Clients: the same rows, A to Z.
9. Wipe a test facility: Facilities and Dashboard show 0; add a product and a client: 1 each.
10. Operator console, Rebuild counters on a facility: the totals it shows match the facility.
11. Functions log: no `updateProductCounters` / `updateClientCounters` errors; a repeated
    delivery logs "was already counted; repeat ignored".

## Rollback

The app falls back by itself when a counter is missing: delete `counters/productStats` and
`counters/clientStats` of a facility and its screens count from the documents again. To stop the
counting: `firebase functions:delete updateProductCounters updateClientCounters rebuildFacilityCounters
--region <their region>`; the counter documents then stop following and should be deleted too.
