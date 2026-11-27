# db-benchmark

DianaDB, MongoDB and PostgreSQL on one host: the same 10 000 documents and the same query for all three.

## Run it

1. Install dependencies:

```shell
npm i
```

2. Start the three servers. The DianaDB image is built from `databikers/diana-db:alpine`: pull it first, so that
   the benchmark runs the current release.

```shell
docker pull databikers/diana-db:alpine
docker compose build --no-cache diana-db
docker compose up -d
```

3. Run the benchmark:

```shell
npm start
```

It prints two tables and writes the same numbers to `results.json`. To run a part of it:
`ONLY=dianadb,postgres npm start`. Every host, port and login can be set in the environment; the names are at the
top of `main.js`.

4. Stop the servers and remove their data:

```shell
docker compose down -v
```

## What is measured

**Documents.** `name` (one of 64 names), `sex`, `birthday` (a day between 1970 and 2005) and `tags` (1 to 4
strings). They come from a seeded generator: every run and every database gets the same documents.

**Insert.** One document per call, each awaited before the next, 10 000 times. No batches and no pipelining, so
the number is the time of one round trip with a durable write, times 10 000.

**Query.** `name = "Diana Smith"`, newest first, skip 100, limit 10. About 150 documents have that name, so the
query returns 10 rows; the script stops if a database returns another number. It runs once (the "first run"),
then 10 times to warm up, then 200 times: the table shows the median and the 95th percentile of those 200.

## What to keep in mind when reading the numbers

- **Durability differs by default.** PostgreSQL and DianaDB write to disk before they answer an insert. MongoDB's
  default answers first and writes its journal within 100 ms. The row `MongoDB (j: true)` is MongoDB waiting for
  the journal, which is the like-for-like comparison.
- **Indexes.** DianaDB stores every property with its index, so its query always uses one. MongoDB and
  PostgreSQL are measured twice: as created (no index on `name`: a scan of 10 000 documents) and with an index on
  `name`. Compare DianaDB with the indexed columns for a fair read; the columns without an index show what a
  missing index costs.
- **Clients.** MongoDB through its native driver, PostgreSQL through TypeORM, DianaDB through `@diana-db/odm`.
  TypeORM adds work per call that the native `pg` driver would not.
- **Size.** 10 000 small documents fit in memory and in every cache. This says nothing about large collections,
  concurrent clients or mixed load.
- **One host, one client process.** The servers share the machine with each other and with the benchmark.
