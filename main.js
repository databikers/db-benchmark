// DianaDB, MongoDB and PostgreSQL on one host, the same documents and the same query for all three.
//
//   node main.js                 all three
//   ONLY=dianadb,postgres node main.js
//
// Settings (environment): DOCS, QUERY_RUNS, MONGO_URL, PG_HOST, PG_PORT, PG_USER, PG_PASSWORD, PG_DATABASE,
// DIANA_HOST, DIANA_PORT, DIANA_USER, DIANA_PASSWORD, DIANA_DATABASE.
const { writeFileSync } = require('fs');
const { MongoClient } = require('mongodb');
const { DataSource, Entity, PrimaryGeneratedColumn, Column } = require('typeorm');
const { DianaDb, Model, Types } = require('@diana-db/odm');

const DOCS = Number(process.env.DOCS || 10000);
const QUERY_RUNS = Number(process.env.QUERY_RUNS || 200);
const WARM_UP = 10;
const LIMIT = 10;
const SKIP = 100;
// A name that about one document in 64 has, so "skip 100, limit 10" has rows to return.
const NAME = 'Diana Smith';
const ONLY = (process.env.ONLY || 'mongodb,dianadb,postgres').split(',').map((name) => name.trim());

// The same documents on every run and for every database: a small seeded generator instead of Math.random().
let seed = 20261127;
function random() {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
const pick = (list) => list[Math.floor(random() * list.length)];
const FIRST = ['Alice', 'Bob', 'Charlie', 'Diana', 'Ethan', 'Fiona', 'George', 'Hana'];
const LAST = ['Smith', 'Johnson', 'Kobayashi', 'Garcia', 'Brown', 'Lee', 'Ivanov', 'Tanaka'];
const SEXES = ['male', 'female', 'non-binary'];
const TAGS = ['tech', 'gaming', 'art', 'finance', 'travel', 'music', 'sports'];
const FROM = Date.UTC(1970, 0, 1);
const TO = Date.UTC(2005, 11, 31);

function generateUser() {
  return {
    name: `${pick(FIRST)} ${pick(LAST)}`,
    sex: pick(SEXES),
    // a whole day, so that a "date" column and a timestamp hold the same value
    birthday: new Date(FROM + Math.floor((random() * (TO - FROM)) / 86400000) * 86400000),
    tags: Array.from(new Set(Array.from({ length: Math.floor(random() * 4) + 1 }, () => pick(TAGS)))),
  };
}
const USERS = Array.from({ length: DOCS }, generateUser);
const EXPECTED = USERS.filter((user) => user.name === NAME).length;

const ms = (from) => Number(process.hrtime.bigint() - from) / 1e6;
const round = (value) => Math.round(value * 1000) / 1000;

async function timeInserts(insertOne) {
  const started = process.hrtime.bigint();
  for (const user of USERS) {
    await insertOne(user);
  }
  const total = ms(started);
  return { totalMs: round(total), perSecond: Math.round((DOCS / total) * 1000) };
}

/** The first run (cold), then the median and the 95th percentile of QUERY_RUNS runs after a warm-up. */
async function timeQuery(query) {
  let started = process.hrtime.bigint();
  const rows = await query();
  const firstMs = ms(started);
  for (let i = 0; i < WARM_UP; i++) {
    await query();
  }
  const times = [];
  for (let i = 0; i < QUERY_RUNS; i++) {
    started = process.hrtime.bigint();
    await query();
    times.push(ms(started));
  }
  times.sort((a, b) => a - b);
  return {
    rows: rows.length,
    firstMs: round(firstMs),
    medianMs: round(times[Math.floor(times.length / 2)]),
    p95Ms: round(times[Math.floor(times.length * 0.95)]),
  };
}

function checkRows(name, result) {
  const expected = Math.max(0, Math.min(LIMIT, EXPECTED - SKIP));
  if (result.rows !== expected) {
    throw new Error(`${name}: the query returned ${result.rows} rows, expected ${expected}`);
  }
}

async function benchmarkMongo() {
  const client = new MongoClient(process.env.MONGO_URL || 'mongodb://localhost:27017');
  await client.connect();
  const db = client.db('benchmark');
  const query = (collection) => () =>
    collection.find({ name: NAME }).sort({ _id: -1 }).skip(SKIP).limit(LIMIT).toArray();
  const results = {};

  // The default write concern: acknowledged, written to the journal within 100 ms.
  await db
    .collection('users')
    .drop()
    .catch(() => undefined);
  const users = db.collection('users');
  results['MongoDB'] = { insert: await timeInserts((user) => users.insertOne({ ...user })) };
  results['MongoDB'].query = await timeQuery(query(users));
  checkRows('MongoDB', results['MongoDB'].query);
  await users.createIndex({ name: 1 });
  results['MongoDB'].queryIndexed = await timeQuery(query(users));

  // j: true waits for the journal on disk before answering, as PostgreSQL and DianaDB do by default.
  await db
    .collection('users_journaled')
    .drop()
    .catch(() => undefined);
  const journaled = db.collection('users_journaled', { writeConcern: { w: 1, j: true } });
  results['MongoDB (j: true)'] = { insert: await timeInserts((user) => journaled.insertOne({ ...user })) };

  await client.close();
  return results;
}

async function benchmarkPostgres() {
  class User {}
  Entity('users')(User);
  PrimaryGeneratedColumn()(User.prototype, 'id');
  Column('text')(User.prototype, 'name');
  Column('text')(User.prototype, 'sex');
  Column('date')(User.prototype, 'birthday');
  Column('text', { array: true })(User.prototype, 'tags');

  const dataSource = new DataSource({
    type: 'postgres',
    host: process.env.PG_HOST || 'localhost',
    port: Number(process.env.PG_PORT || 5432),
    username: process.env.PG_USER || 'benchmark',
    password: process.env.PG_PASSWORD || 'benchmark',
    database: process.env.PG_DATABASE || 'benchmark',
    synchronize: true,
    dropSchema: true,
    logging: false,
    entities: [User],
  });
  await dataSource.initialize();
  const repository = dataSource.getRepository(User);
  // The same query as the others: it had no ORDER BY before.
  const query = () => repository.find({ where: { name: NAME }, order: { id: 'DESC' }, skip: SKIP, take: LIMIT });

  const result = {
    insert: await timeInserts((user) => repository.save(Object.assign(new User(), user))),
  };
  result.query = await timeQuery(query);
  checkRows('PostgreSQL', result.query);
  await dataSource.query('CREATE INDEX users_name ON users (name)');
  await dataSource.query('ANALYZE users');
  result.queryIndexed = await timeQuery(query);
  await dataSource.destroy();
  return { PostgreSQL: result };
}

async function benchmarkDianaDb() {
  const database = process.env.DIANA_DATABASE || 'test';
  const dianaDb = new DianaDb({
    user: process.env.DIANA_USER || 'admin',
    password: process.env.DIANA_PASSWORD || 'admin',
    host: process.env.DIANA_HOST || '127.0.0.1',
    port: Number(process.env.DIANA_PORT || 34567),
    connectionPoolSize: 3,
    connectTimeoutValue: 5000,
    reconnectTimeoutValue: 1000,
  });
  await dianaDb.connect(5000);
  await dianaDb.removeCollection(database, 'user').catch(() => undefined);
  const users = new Model({
    dianaDb,
    database,
    collection: 'user',
    name: 'User',
    schema: {
      name: { type: Types.STRING, required: true },
      sex: { type: Types.STRING, required: true },
      birthday: { type: Types.TIME },
      tags: { type: Types.ARRAY, items: Types.STRING },
    },
  });
  await users.init();

  const result = {
    insert: await timeInserts((user) => users.insert({ ...user, birthday: user.birthday.toISOString() })),
  };
  // Every property is stored with its index: there is no "without an index" for DianaDB.
  result.query = await timeQuery(() => users.find([{ name: NAME }], [], { _id: -1 }, SKIP, LIMIT));
  checkRows('DianaDB', result.query);
  await dianaDb.disconnect();
  return { DianaDB: result };
}

const RUNNERS = { mongodb: benchmarkMongo, dianadb: benchmarkDianaDb, postgres: benchmarkPostgres };

(async () => {
  console.log(`${DOCS} documents, ${EXPECTED} of them named "${NAME}"; the query runs ${QUERY_RUNS} times`);
  console.log('MongoDB is measured twice for inserts: with its default, and with "j: true" (explained below).\n');
  const results = {};
  for (const name of ONLY) {
    if (!RUNNERS[name]) {
      throw new Error(`unknown database "${name}": use mongodb, dianadb, postgres`);
    }
    process.stdout.write(`${name} ... `);
    Object.assign(results, await RUNNERS[name]());
    console.log('done');
  }

  const cell = (value) => (value === undefined ? '-' : value);
  console.log('\nInsert: one document per call, one after another');
  console.table(
    Object.fromEntries(
      Object.entries(results).map(([name, result]) => [
        name,
        { 'total, ms': result.insert.totalMs, 'documents / s': result.insert.perSecond },
      ]),
    ),
  );
  console.log('Each insert waits for its answer before the next one is sent.');
  console.log('  PostgreSQL and DianaDB answer after the write is on disk.');
  if (results['MongoDB']) {
    console.log('  MongoDB          answers before that: its journal reaches the disk within 100 ms (the default).');
    console.log('  MongoDB (j: true) waits for the journal on disk first. Compare this row with the other two.');
  }
  console.log('');
  console.log(`Query: name = "${NAME}", newest first, skip ${SKIP}, limit ${LIMIT} (ms)`);
  console.table(
    Object.fromEntries(
      Object.entries(results)
        .filter(([, result]) => result.query)
        .map(([name, result]) => [
          name,
          {
            'first run': result.query.firstMs,
            median: result.query.medianMs,
            p95: result.query.p95Ms,
            'median, index on name': cell(result.queryIndexed?.medianMs),
            'p95, index on name': cell(result.queryIndexed?.p95Ms),
          },
        ]),
    ),
  );
  console.log('first run: the first time the query is sent. median and p95: of the next runs, after a warm-up.');
  console.log('The last two columns: the same query after an index on "name" was created.');
  console.log('  DianaDB stores every property with its index, so its numbers are always "with an index":');
  console.log('  compare them with the last two columns of the others. Their first columns scan every document.');
  console.log('');
  const summary = { date: new Date().toISOString(), node: process.version, documents: DOCS, queryRuns: QUERY_RUNS, results };
  writeFileSync('results.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log('Written to results.json');
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
