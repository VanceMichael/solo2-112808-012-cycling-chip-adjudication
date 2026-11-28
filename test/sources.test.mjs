import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { makeSourceServer } from '../sources/serve.mjs';

async function readSample(name) {
  const file = new URL(`../samples/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

const names = await readSample('index');
const samples = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await readSample(name)]))
);

test('资料端提供完整清单和原始记录', async () => {
  const server = await makeSourceServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}/feeds`;
    const index = await fetch(base);
    assert.equal(index.status, 200);
    assert.deepEqual(await index.json(), names);

    await Promise.all(names.map(async (name) => {
      const reply = await fetch(`${base}/${name}`);
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), samples[name], name);
    }));
    assert.equal((await fetch(`${base}/unknown`)).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

test('资料记录的主键与列名一致', () => {
  for (const [name, rows] of Object.entries(samples)) {
    assert.ok(rows.length > 0, name);
    const ids = new Set();
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), Object.keys(rows[0]), name);
      assert.equal(typeof row.id, 'string');
      assert.ok(!ids.has(row.id), `${name} ${row.id}`);
      ids.add(row.id);
    }
  }
});

const references = [
  [
    "riders",
    "course",
    "",
    "courses",
    "id"
  ],
  [
    "leases",
    "rider",
    "",
    "riders",
    "id"
  ],
  [
    "swaps",
    "rider",
    "",
    "riders",
    "id"
  ],
  [
    "swaps",
    "old_chip",
    "",
    "leases",
    "chip"
  ],
  [
    "swaps",
    "new_chip",
    "",
    "leases",
    "chip"
  ],
  [
    "reads",
    "decoder",
    "",
    "decoder_batches",
    "id"
  ],
  [
    "reads",
    "chip",
    "",
    "leases",
    "chip"
  ],
  [
    "team_members",
    "rider",
    "",
    "riders",
    "id"
  ],
  [
    "witness_notes",
    "rider",
    "",
    "riders",
    "id"
  ],
  [
    "course_changes",
    "rider",
    "",
    "riders",
    "id"
  ],
  [
    "course_changes",
    "old_course",
    "",
    "courses",
    "id"
  ],
  [
    "course_changes",
    "new_course",
    "",
    "courses",
    "id"
  ]
];

test('来源中用于关联的记录编号可定位', () => {
  for (const [table, field, flag, target, key] of references) {
    const known = new Set(samples[target].map((row) => row[key]));
    for (const row of samples[table]) {
      const cell = row[field];
      const values = flag === '*' ? cell.split(',') : [cell];
      for (const value of values) {
        if (value === null && flag === '?') continue;
        assert.ok(known.has(value), `${table} ${row.id} 的 ${field} 引用无法定位`);
      }
    }
  }
});

test('原始资料可按业务编号和时点交叉核对', () => {
  assert.ok(Date.parse(samples.reads.find((row) => row.id === 'S1').received_at) > Date.parse(samples.reads.find((row) => row.id === 'S4').received_at));
  const routes = new Map(samples.courses.map(({ id, checkpoint_order }) => [id, checkpoint_order.split(',')]));
  const detectors = new Map(samples.decoder_batches.map(({ id, station }) => [id, station]));
  assert.deepEqual(new Set(samples.reads.filter(({ chip }) => chip === 'C92').map(({ decoder }) => detectors.get(decoder))), new Set(routes.get('LONG')));
  const [change] = samples.course_changes;
  assert.notEqual(routes.get(change.old_course).length, routes.get(change.new_course).length);
  assert.ok(change.received_at > samples.release_codes.find(({ ref }) => ref === 'PINE').published_at);
});
