// A board record stays within one stored value however long its filter's JQL changes are.
// Forge KVS: "Maximum size of a single persisted value (in RAW)" is 240 KiB (limits-kvs-ce).
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, configuration, filterUpdated, keys, setup } from './boards.mjs';

for (const [size, changes] of [
  [90_000, 3],
  [10_000, 30],
  [3_000, 99],
]) {
  test(`${changes} changes of a ${size}-character JQL`, async () => {
    const { recorder, storage, visible } = setup({
      boards: { 5: configuration('5') },
      filters: { 10100: 'project = TEAM' },
    });
    visible.add('5');
    await recorder.record(boardEvent('created', '5', 1000));
    for (let n = 1; n <= changes; n++)
      await recorder.record(
        filterUpdated('10100', 1000 + n * 1000, `key in (${'T'.repeat(size - 12)}${n % 10})`),
      );
    const record = storage.data.get('board:5');
    const bytes = Buffer.byteLength(JSON.stringify(record));
    assert.ok(bytes <= 240 * 1024, `record is ${(bytes / 1024).toFixed(0)} KiB`);
  });
}

test("a board whose filter and sub-filter are Jira's longest in wide characters is recorded, and the install baseline goes on past it", async () => {
  // 90,000 three-byte characters each: 270 KB, more than one stored value takes.
  const wide = (word) => `summary ~ "${'語'.repeat(89_900)}${word}"`;
  const { recorder, service, storage, visible } = setup({
    boards: {
      5: configuration('5', { subQuery: wide('sub') }),
      6: configuration('6', { filterId: '10200' }),
      7: configuration('7', { filterId: '10200' }),
    },
    filters: { 10100: wide('main'), 10200: 'project = TEAM' },
    kvs: (inner) => ({
      ...inner.kvs,
      async set(key, value, options) {
        if (Buffer.byteLength(JSON.stringify(value)) > 240 * 1024) throw Error('value too large');
        return inner.kvs.set(key, value, options);
      },
    }),
  });
  await recorder.baseline({ startAt: 0 });
  assert.deepEqual(keys(storage, 'board:'), ['board:5', 'board:6', 'board:7']);
  await recorder.record(filterUpdated('10100', 60_000, wide('changed')));
  visible.add('5');
  const history = await service.history('5');
  const { query, subQuery } = history.entries.at(-1).configuration;
  for (const [kept, whole] of [
    [query, wide('main')],
    [subQuery, wide('sub')],
  ]) {
    assert.ok(kept.endsWith('…') && whole.startsWith(kept.slice(0, -1)));
    assert.ok(Buffer.byteLength(kept) > 85_000);
  }
});
