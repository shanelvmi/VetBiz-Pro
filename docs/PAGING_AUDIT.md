# Paging audit (UX4, 2026-11-22)

Read-only. No screen was changed for this audit. PC and tablet unless the row
says otherwise. "Pager" means the shared `ListPageBar` (range, page size
10/25/50, previous / page / next). "Own pager" means a footer written in the
screen with the same idea. Costs are Firestore document reads; memory is the
rows the app keeps.

## Summary

| Screen | Load | Display (PC/tablet) | Verdict |
|---|---|---|---|
| Sales | cursor get, 25/page, newest 25 live (`CursorPaginatedListController`) | ListPageBar | ok |
| Services | cursor get, 25/page, newest 25 live | ListPageBar | ok |
| Clients | **PAGE2:** cursor pages A to Z, pageSize + 1 (`byName`); type and status in the query; server search: name prefix (`nameLower`), phone prefix (`phoneKey`); the screen reuses the whole-clients listener instead of restarting it. **PAGE2b:** A to Z by `nameLower` (case-insensitive) when every client of the facility has it, else by `name` (no client lost); + 2 count reads on the first page, once a session when complete; every client write path writes both fields. **PAGE2c:** the phone list searches a phone number too (phoneKey prefix, same normaliser as PC/tablet: `ClientDuplicateMatcher.phoneSearchPrefix`; one query of at most pageSize, existing indexes); typed "0712", "+255 712", "(0712) 345" find 0712 345 678 on both | ListPageBar | **fixed (PAGE2, PAGE2b)** for the list; ~~the whole `clients` stream started by `facility_activation` stays (Dashboard counts, Sales/Services lookups, the Clients cards): **BE1**~~ **closed (BE1c-2a)**: no whole-clients stream; the server's client counter, two small queries, point reads (section BE1c-2a). Clients stored before `nameLower` (none in real use: the app is not live, owner decision: no backfill) are missed by search and switch the list to the `name` order |
| Debtors | cursor get, 25/page (`debtorsListController`); BE1c-2a: no whole-clients stream (it never used it for lookups; Record Payment's picker reads the debtors, `balance > 0`, on a tap) | ListPageBar | ok |
| Payments | **PAGE1:** cursor pages over payments + other income merged (`ledgerPager`, at most 2 x (pageSize + 1) a page); range Total and period cards by `sum`/`count` aggregates | ListPageBar | **fixed (PAGE1)**; name search still spans every date (as before) |
| Transactions | **PAGE1:** cursor pages, pageSize + 1 (`transactionsListController`); type and date range in the query; search = description prefix, every date; the live 25 is the phone's only | ListPageBar | **fixed (PAGE1)** |
| Products | **PAGE2:** the shared catalogue: one `products` listener a session, started by facility activation on every device (PC/tablet did a get, then a second full read when Products opened); paged and searched in memory (300 ms debounce) | ListPageBar 10/25/50, default 25 | **fixed (PAGE2)** within the documented limit: the catalogue is held whole in memory; above 5,000 products `ProductProvider` logs a warning once a session, **the trigger to move product search and paging to the server** |
| Stock Store | **PAGE2:** the same shared catalogue (no read of its own), paged and searched in memory | ListPageBar 10/25/50, default 25 | **fixed (PAGE2)**, same limit as Products |
| Stock Alerts | computed from the shared catalogue (PAGE2: live on PC/tablet too) | ListPageBar (UX1b) | ok (same limit as Products) |
| Sales archive | cursor get, 30/page, appended | ListPageBar over loaded rows (10/25/50); next page fetches | ok |
| Services archive | cursor get, 30/page, appended | ListPageBar over loaded rows | ok |
| Activity Log | **PAGE1:** cursor pages inside the retention window, pageSize + 1 (assistant: userId + targetUserId merged, an entry once); the phone keeps its streams | ListPageBar | **fixed (PAGE1)**; PAGE1b: category chips back as server queries (a where clause on the paged query, both assistant questions; numbers by one count() per category), the note while the indexes are missing (docs/PAGE1_INDEXES.md); search over the page shown (said in the hint) |
| Notifications | **PAGE1:** the full page's own feed watches the newest pageSize + 1 live (bell and badge: their own 50); Next fetches older by cursor, pageSize + 1 | ListPageBar, no Load older | **fixed (PAGE1)**; filters work over the loaded pages (Next keeps loading older); unread first on page 1 only; the phone keeps 200 + Load older |
| Trash | **PAGE1:** cursor pages per kind, pageSize + 1; the expiring banner is one `count()` | ListPageBar | **fixed (PAGE1)**; no counts on the kind chips |
| Team Members | gets of the facility's members | own pager (10/25/50) | ok (bounded) |
| Facilities | the person's facilities: each row its facility document; **BE1c-2a:** the metric cards of the facility looked at read the product counter (one document), a `count()` of the expired products and the month's daily summaries | cards, no pager | **fixed (BE1c-2a)**: 8 reads for 50 or 5,000 products a facility (was 109 and 10,009) |
| Past Reports | cursor get, 25/page | all loaded + Load more button | ok (bounded by use); add pager optional |
| Subscription history | stream, `limit(200)` | own pager (10/25/50) | ok |
| Subscription page (recent) | stream, `limit(5)` | 5 rows + View all | ok |
| Export | one get per collection and date range at export time, no limit; products export reads every batch | not a list (a file) | ok as a one-off; large ranges are heavy |
| Platform Admin: Facilities directory | cursor get, 50/page, infinite scroll | list | ok (operator only) |
| Platform Admin: Users | cursor get, 50/page, infinite scroll | list | ok |
| Platform Admin: Subscription requests | stream of pending (no limit); reviewed since a date | list | ok (small) |
| Platform Admin: Platform admins | stream of all admins | list | ok (tiny) |
| Platform Admin: Announcements | stream ordered by time | list | ok (tiny) |
| Platform Admin: Overview | **get of every facility** + collection-group queries | figures | unbounded read (scalability risk) at platform scale |
| Insights | **BE1c-2b:** the day summaries and their breakdowns from 30 days back (four range reads, a document a day); a day they can't answer is read raw, that day only | charts | **fixed (BE1c-2b)**: 92 reads for 50 or 5,000 sales (the charts read every sale and service of 30 days before) |
| Home: Product movement, Visit activity | every sale / service of 7 or 30 days (`InsightsDataLoader`, kept for the session) | carousel pages | open: **BE1c-2c** (the breakdowns already hold quantity by name) |

## Worst cases (5,000 / 50,000 records)

- **Cursor lists (Sales, Services, Clients list, Debtors, archives, Past
  Reports):** 25 (or 30) reads per page and per new page, plus one `count()`
  for "N new". Memory: the pages visited. Fine at 50,000.
- **Clients (whole-collection stream):** 5,000 / 50,000 reads every time the
  facility activates, plus one read per changed client while open; all held in
  memory. At 50,000 this is slow to start and costly. The paged list is already
  in place; the full stream is kept for lookups (Debtors, search fallback).
- **Products / Stock Store / Stock Alerts:** same pattern as Clients on
  `products`. Catalogues rarely pass a few thousand, so lower risk, but the
  service was written to swap to real queries (its own comment).
- **Payments:** a wide date range (a year) at a busy facility reads every
  payment in it at once and draws every row; a name search reads every match
  for all time.
- **Transactions:** each "Load more" keeps adding 25 rows in memory; filters
  and search only see what is loaded, so a match on an unloaded page is missed.
- **Activity Log:** capped at 500 reads (1,000 for an assistant's two
  streams), drawn as one list; older entries are unreachable.
- **Trash:** every trashed item, live; grows until emptied.
- **Facilities:** one full read of clients and products per facility card, on
  every open. An owner with 3 facilities of 5,000 clients reads 15,000+ docs.
- **Notifications:** 200 live + 100 per Load older; bounded per step.

## Recommended rule

**Every list on PC/tablet that can grow without limit uses `ListPageBar` with
server-side paging (`CursorPaginatedListController`: a bounded cursor read per
page, page size 10/25/50). Card grids (Products, Stock Store) use the same
`ListPageBar`. Bounded lists (Team Members, Facilities, Past Reports,
Subscription history, the Platform Admin tabs) need no pager. The phone keeps
its infinite scroll (`PhoneListScaffold`, `onLoadMore`) over the same
controller.**

Order of work this suggests (owner to decide; none started):

1. Transactions: move the wide table onto `transactionsListController` (it
   exists) and `ListPageBar`; filters become part of the query.
2. Activity Log: cursor pages with `ListPageBar` instead of one 500-row list.
3. Notifications and Team/Subscription history: swap their own footers for
   `ListPageBar` (same behaviour, one widget).
4. Products / Stock Store: `ListPageBar` instead of the numbered pager (UI
   only; the data stays in memory for now).
5. Scalability, separately: Payments date range cap or cursor; Trash limit +
   pager; Facilities card figures from the daily summaries or `count()`
   instead of full reads; the whole-collection Clients and Products streams
   (largest change, needs a design of its own).

## PAGE1 (2026-11-23): the five server-paged lists

Transactions, Payments, Activity Log, Notifications and Trash page on the
server on PC/tablet with the shared `ListPageBar` (10/25/50, default 25,
"Showing a to b", no total count). One pager: `CursorPaginatedListController`
(pageSize + 1 per page, `CursorPage.fromDocs`; visited pages cached, so
Previous reads nothing; a filter, the search or the page size starts at page
1) and `PagedListBody` (skeleton, the page dimmed while Next loads, the error
with Retry). Two-source lists (Payments; an assistant's Activity Log) use
`fetchMergedPage`: one cursor per source, at most 2 x (pageSize + 1) reads a
page (owner-approved). The phone keeps its infinite scroll and its queries.

Reads on open with 120 records (`test/page1_read_cost_test.dart`; extras:
the app's setup, Transactions' daily totals, Payments' 8 aggregates and day
snapshot, the Activity Log's facility and tidy-up, my notification state, the
Trash banner's count):

| Screen | Before PAGE1 | After | Next |
|---|---|---|---|
| Transactions | 30 | 31 | 26 |
| Payments | 523 | 62 | 42 (merged) |
| Activity Log | 242 | 28 | 26 |
| Trash | 121 | 28 | 26 |
| Notifications | 121 (window 200) | 27 | 25 |

Still open: Clients, Products, Stock Store and the Facilities card figures
(**PAGE2 / BE1**); the Debtors and Payments outstanding card still ride
the whole `debts`/`clients` streams.

**PAGE1b (Activity Log category filter).** The chips are back on PC/tablet as
server queries: a category is `actionType ==` (Sales: `in ['Sales', 'Sale']`)
on the paged query, an assistant's two questions both; choosing one starts at
page 1. The numbers are one `count()` per category over the retention window
(All + 9 categories; an assistant adds their two questions, as the app never
logs an entry both by and about the same person), loaded once per window. All
and the first category are counted first; if the index is missing
(`failed-precondition`), the note replaces the chips and nothing more is
asked until the tab is opened again. Reads at 120 records
(`page1_read_cost_test`, `page1b_activity_category_test`): open admin 38
(was 28: + 10 counts), assistant 68; choosing a category one page (at most
pageSize + 1, 2 x for an assistant); index missing on open 29 (the refused
count bills nothing). Types nothing writes any more (`clients`, `settings`,
`admin`) show under All only.

## PAGE2 (2026-11-23): Clients, Products, Stock Store

**Clients (PC/tablet).** `ClientProvider` `byName` sessions over the shared
pager: A to Z by `name` (a cursor of name and document id), pageSize + 1 a
page, Previous from the kept pages, no total count; the type and status
filters in the query; search on the server, a name prefix on `nameLower` or
a phone prefix on `phoneKey` (both written on every save; no new field). The
search waits 300 ms, a slow old answer is dropped (the pager's session
number) and the rows shown stay dimmed until the new ones arrive. Indexes:
docs/PAGE2_INDEXES.md. The phone keeps its newest-first list and query.

Reads, 120 clients (`test/page2_clients_test.dart`):

| | Before PAGE2 (from the code) | After |
|---|---|---|
| Open, app (activation already listening) | 120 (the screen cancelled and restarted the whole-clients listener) + 25 | 26 (pageSize + 1); the listener is reused |
| Open, test harness (no activation: the screen starts the listener) | 120 + 25 + setup | 120 + 26 + 1 setup = 147 |
| Next | 25 | 26 |
| Previous | 0 | 0 |

**Products / Stock Store / Stock Alerts / Add Sale.** One `products` listener a
session (`ProductProvider`, released by `clear()` on sign-out and facility
change). PC/tablet, N products:

| | Before PAGE2 | After |
|---|---|---|
| Facility activation | get: N | listener: N |
| Products opens | listener started: N | 0 |
| Stock Store, Stock Alerts, Add Sale open | 0 (Stock Alerts and Add Sale not live until Products had opened) | 0 (live) |
| A product changes | 1 (once the listener runs) | 1 |
| Listeners open | 1 after Products | 1 from activation |

Remaining limit: the catalogue is read whole once a session and held in
memory. The soft guard (`AppLimits.productCatalogueSoftLimit`, 5,000) logs a
warning once a session; that is the trigger for server-side product search.

~~**Facilities** card figures stay **BE1** (unchanged). The whole-clients stream
behind the Dashboard and the Clients cards stays **BE1**.~~ Both closed by BE1c-2a
(below).

## PAGE2b (2026-11-23): Clients A to Z, case-insensitive

The PC/tablet browse (no search) orders by `nameLower`, so "alice" sorts with
the A names. Firestore leaves a document out of a query ordered by a field it
lacks, so before the first page `ClientProvider._allHaveNameLower` counts the
facility's clients twice (all, and `nameLower >= ''`; single-field indexes).
Equal: order by `nameLower`, and the facility is not checked again that
session. Different, or a count fails: order by `name`, as in PAGE2. Next and
Previous keep the first page's order. Filters use the existing `types` /
`status` + `nameLower` indexes; no new index.

| Reads (`test/page2_clients_test.dart`) | PAGE2 | PAGE2b |
|---|---|---|
| Open, first page | pageSize + 1 | pageSize + 1 + 2 counts (the counts once a session when complete) |
| Next | pageSize + 1 | pageSize + 1 |
| Previous | 0 | 0 |

The phone's newest-first list and its cost are unchanged.

## BE1c-2a (2026-12-08): Facilities counts and the whole-clients stream

Both PAGE2 leftovers are closed. The numbers come from two counters the
server keeps (`facilities/{f}/counters/productStats` and `.../clientStats`,
functions/counters.js; triggers `updateProductCounters` and
`updateClientCounters`, each change counted once; built from the whole
collection inside a transaction when missing, e.g. after a wipe;
`rebuildFacilityCounters` for the owner, Platform Admin only). Until the
server has built a counter (no `rebuiltAt`) the app counts from the
documents, as before.

Measured on the fake Firestore, same seeds and screens, before (commit
60ec2fc) and after:

| Open | Before | After |
|---|---|---|
| Facilities, 3 facilities, 50 products in two (`be1c2a_facilities_reads_test`) | 109 reads | 8 |
| Facilities, same, 5,000 products in two | 10,009 | 8 |
| Clients, PC/tablet, 50 clients (`page2_clients_test`, harness starts the listener) | 79 | 34 |
| Clients, PC/tablet, 500 clients | 529 | 34 |
| Clients, phone, 2 clients (`ph5b_phone_matrix_test`) | 5 | 4 |
| Facility activation, any device, N clients (app) | N (+1 a change) | 1 (+1 a change) |

The 34 is one page (pageSize + 1 = 26) and 8 that do not grow: the counter,
the cards' two queries (new this month: one `count()`; the newest: one
read), PAGE2b's two A to Z counts, the app's setup. The phone reads the
cards' two only when its summary opens.

Every former reader of the whole clients list:

| Use | Now |
|---|---|
| Dashboard Total clients, its trend, All details, the setup "has clients" | `clientStats.total`, live (one listener, one document) |
| Clients cards: total, most active type and % | `clientStats` (on a tie the first type A to Z) |
| Clients cards: new this month, last added | `count()` of `createdAt` in the month; `createdAt` desc, limit 1 |
| Sale and Service details: the client's phone | one read of that client, kept for the session |
| Dashboard search box | server prefix search, `nameLower` or `phoneKey` (owner decision; was "contains" over every client), after a pause in typing, at most the room left of 8 |
| Data export, Clients sheet (a tap) | still every client (that is the export), read in pages of 500, same rows |
| Record Payment's debtor picker (a tap) | unchanged: the clients with `balance > 0` |

Still growing, accepted: the Facilities list reads one document per facility
(and its team), so 300 facilities is 300 reads; the Inventory tab, on open,
reads the facility's products (category breakdown); expired products cost
one read per 1,000 expired. No new index: every new query is on one field.

## BE1c-2b (2026-12-08): Insights from the summaries, the counter check, the read counter

### Step 0: what Insights read

No period picker: the windows are fixed. With 100,000 sales, 20,000 services and 30,000
transactions a year (about 274 sales, 55 services and 82 transactions a day):

| Panel | Read before | Cost before | Source now | Cost now |
|---|---|---|---|---|
| Business Pulse | 5 x `getDashboardTotals` (4 summary range queries each) + yesterday's `dailySnapshots` | up to 93 | unchanged | up to 93 |
| Sales, last 14 days | raw `sales`, `timestamp >= day-29`, no end, no limit (shared with the next) | (in the next) | `dailySummaries.totalAmount` | (in the next) |
| Top 5 products, last 30 days | the same raw sales, items grouped by name | about 8,220 | `dailySummaries` + `breakdown_{day}` | 60 |
| Services by type, last 30 days | raw `services`, `serviceDate >= day-29`, no end | about 1,644 | `dailyServiceSummaries` + `breakdown_{day}` | 60 |
| **A cold open** | | **about 9,950** | | **up to 213** |

Transactions are read only through the Pulse's daily summaries. The day summaries alone could give
the trend; nothing held revenue by product or by service type, so the breakdowns were added
(functions/breakdowns.js, beside each day summary, not inside it: the dashboard listens to the day
summaries and would be sent the breakdown on every sale).

### How the figures stay the raw reading's

- Each breakdown is written in the same transaction, under the same marker, as its day summary:
  counted once, an edit or delete subtracted exactly once, archive and wipe skips unchanged.
- The app compares each day's breakdown count with the day summary's. When they differ (a day
  summarised before the breakdowns existed, or a sale between the two reads) or the day is capped
  (more than 1,000 names, or a name over 300 bytes), it reads that day raw. So no figure depends on
  the summaries being complete. `rebuildInsightsDays` (console: Rebuild Insights) makes old days
  cheap; it is never needed for correctness.
- The window stays open-ended (a record dated ahead counts, as it did).
- **One order changed:** products of exactly equal revenue. Before they stood in the order their
  first sale was read (for up to 32 names; Dart's sort is not stable above that, so in any real
  facility the order was arbitrary); now by name. No number changed.
- Proved on one seed for both sides (test/fixtures/insights_cases.json): the functions test pins the
  documents the triggers write, through edits, a move, a repeat, a delete and restore; the app test
  seeds them and compares the new charts with the old code's (be1c2b_insights_test).

### Measured (the fake Firestore, the whole screen, Business Pulse included)

| Open | Before (charts' raw reads) | After (whole screen) |
|---|---|---|
| Insights, 50 sales and 10 services over 30 days | 60 (+ the Pulse and providers, about 20) | 92 |
| Insights, 5,000 sales and 1,000 services | 6,000 (+ about 20) | 92 |

A very small facility pays a dozen reads more (a document a day instead of its few records); the
cost no longer grows with sales. A day read raw adds that day's records.

### The counter check (BACKEND_AUDIT open item "Counter drift")

`recordDailySnapshots` already pages every product and counts the clients; it now compares
`productStats` and `clientStats` with those figures for three point reads a facility. A mismatch is
one structured log line and an entry in `_jobs/recordDailySnapshots.counterCheck`; never repaired.
The console's "Last counter check" asks `getCounterCheck` (the job document has no rule).

### Read counter: not built

The owner asked for a way to see what a screen costs. Not done in the app: `FirebaseFirestore.instance`
is called directly in 149 places in 80 files, and cloud_firestore has no hook that sees reads, so a
per-screen counter means routing every one of them through a wrapper: a large change across the app
for a debug view, with the risk of a screen bypassing it and showing a wrong figure. What exists
instead: every screen's cost is measured exactly in the tests (`test/helpers/counting_firestore.dart`,
as above), and a live cost can be seen in Cloud Monitoring (docs/BE1C2B_DEPLOY.md, "Reads a screen
costs").

Still raw, next: Home's Product movement (top sellers by quantity, slow movers) and Visit activity
read every sale and service of 7 or 30 days through `InsightsDataLoader` (**BE1c-2c**: the breakdowns
already hold quantity by name; slow movers also need the product ids sold).
