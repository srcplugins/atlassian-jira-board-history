// The real UI Kit resource (src/app.tsx) through the real @forge/react reconciler against a fake
// host bridge: what the overview and a board's history show for each answer of their resolvers.
// Expected words are written from what the viewer should read, never from the component.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, mount, ok, refused, tick } from './support/ui-render.mjs';

const space = { kind: 'space', id: '10000', key: 'TEAM', name: 'Sandbox' };
const context = (extension, extra = {}) => ({
  locale: 'en_US',
  timezone: 'America/New_York',
  extension,
  ...extra,
});
const globalPage = (extra) => context({ type: 'jira:globalPage' }, extra);
const boardMenu = (extra) => context({ type: 'jira:boardAction', board: { id: 5 } }, extra);

// 03:30:05 UTC on 12 December is 22:30:05 on the 11th in New York.
const at = Date.UTC(2026, 11, 12, 3, 30, 5);
const board = (type = 'scrum', name = 'Team board') => ({ id: '5', name, type, location: space });
const history = (over = {}) => ({
  board: board(),
  state: 'active',
  trimmed: false,
  count: 0,
  entries: [],
  sprints: [],
  sprintsTrimmed: false,
  statusNames: {},
  ...over,
});
const renamed = {
  id: 'e1',
  at,
  actor: '',
  kind: 'renamed',
  start: false,
  changes: [{ kind: 'name', before: 'Old board', after: 'Team board' }],
};
const sprint = (over = {}) => ({
  id: 's1',
  at,
  actor: '',
  sprintId: '41',
  event: 'started',
  name: 'Sprint 1',
  goal: 'Ship search',
  start: Date.UTC(2026, 11, 12, 4, 0),
  end: Date.UTC(2026, 11, 26, 4, 0),
  ...over,
});
const row = (boardId, name) => ({ boardId, name, type: 'scrum', location: space, at, actor: '' });
const overview = (over = {}) => ({
  admin: false,
  boards: [],
  partial: false,
  unchecked: false,
  ...over,
});

const tabs = (ui) => ui.all('Tab').map((tab) => ui.textOf(tab));
const empty = (ui) => ui.all('EmptyState').map((state) => state.props.header);
const warnings = (ui) =>
  ui
    .messages()
    .filter((message) => message.appearance === 'warning')
    .map((message) => message.text);
const openBoard = (answer, productContext = boardMenu()) =>
  mount('app.tsx', { productContext, answer: () => ok(answer) });

test('the overview waits for its boards, lists them, filters by name and opens one, then comes back', async () => {
  const loading = deferred();
  const ui = await mount('app.tsx', {
    productContext: globalPage(),
    answer: (name, payload) =>
      name === 'overview'
        ? loading.promise
        : ok(history({ board: { ...board(), id: payload.boardId, name: 'Beta board' } })),
  });
  assert.ok(ui.spinner());
  loading.resolve(ok(overview({ boards: [row('5', 'Alpha board'), row('6', 'Beta board')] })));
  await tick();
  assert.equal(ui.spinner(), null);
  assert.match(ui.text(), /Boards you can see with changes recorded since the app was installed\./);
  // Each listed board is a button that opens its history.
  assert.deepEqual(ui.labels(), ['Alpha board', 'Beta board']);
  // Not an administrator: no Deleted boards tab.
  assert.deepEqual(tabs(ui), []);
  await ui.type('board-search', 'BETA');
  assert.deepEqual(ui.labels(), ['Beta board']);
  await ui.press('Beta board');
  assert.deepEqual(ui.invokes.at(-1), { name: 'history', payload: { boardId: '6' } });
  assert.equal(ui.textOf(ui.all('Heading')[0]), 'Beta board');
  await ui.press('Back to boards');
  // Back shows the loaded overview again, without asking Jira about every board again.
  assert.deepEqual(
    ui.invokes.map((call) => call.name),
    ['overview', 'history'],
  );
  assert.deepEqual(ui.labels(), ['Beta board']);
});

/**
 * The search field as Jira's page shows it, as measured there: a field given a `value` is put back
 * to the last one the page received after each key, until the render that key caused arrives. Here
 * that render always arrives one key late, as on a slow machine. A field without a `value` keeps
 * what was typed; a new field (another key) starts with its `defaultValue`. `shown` is null while
 * the overview, and its field, are away. A real browser proves the same in the hosted journey BH-10.
 */
function hostField(ui) {
  const bridge = ui.bridge;
  const rendered = () => {
    const [field] = ui.all('Textfield');
    return field ? { key: field.key, props: { ...field.props } } : { key: null, props: null };
  };
  const initial = ({ props }) => props && (props.value ?? props.defaultValue ?? '');
  const onItsWay = [];
  let received = rendered();
  let shown = initial(received);
  ui.bridge = (cmd, data) => {
    const answered = bridge(cmd, data);
    if (cmd === 'reconcile') onItsWay.push(rendered());
    return answered;
  };
  const show = () => {
    if (received.props && 'value' in received.props) shown = received.props.value;
  };
  const arrive = (count) => {
    for (const next of onItsWay.splice(0, count)) {
      if (next.key !== received.key) shown = initial(next);
      received = next;
      show();
    }
  };
  const press = async (key) => {
    const before = onItsWay.length;
    shown = key === 'Backspace' ? shown.slice(0, -1) : shown + key;
    ui.all('Textfield')[0].props.onChange({ target: { value: shown } });
    show();
    await new Promise((r) => setImmediate(r));
    arrive(before);
  };
  const settle = async () => {
    await tick();
    arrive(onItsWay.length);
  };
  return {
    shown: () => shown,
    settle,
    /** Presses each key before the page has drawn the one before, then lets the page catch up. */
    async type(keys) {
      for (const key of keys) await press(key);
      await settle();
    },
  };
}

test('a name typed faster than the page renders is kept whole, lists its boards and is there after Back', async () => {
  const names = ['Support queue', 'Support desk', ...Array.from({ length: 30 }, (_, i) => `T${i}`)];
  const ui = await mount('app.tsx', {
    productContext: globalPage(),
    answer: (name, payload) =>
      name === 'overview'
        ? ok(
            overview({
              admin: true,
              boards: names.map((label, i) => row(String(i + 5), label)),
              deleted: [{ ...row('90', 'Support archive'), state: 'deleted' }],
            }),
          )
        : ok(history({ board: { ...board(), id: payload.boardId, name: 'Support queue' } })),
  });
  const table = (label) => ui.all('DynamicTable').find((t) => t.props.label.startsWith(label));
  const listed = () => ui.labels(table('Boards with'));
  const field = hostField(ui);
  assert.equal(field.shown(), '');
  table('Boards with').props.onSetPage(2);
  table('Deleted boards').props.onSetPage(2);
  await field.settle();
  assert.equal(table('Boards with').props.page, 2);
  assert.equal(table('Deleted boards').props.page, 2);
  await field.type('support');
  assert.equal(field.shown(), 'support');
  assert.deepEqual(listed(), ['Support queue', 'Support desk']);
  assert.deepEqual(ui.labels(table('Deleted boards')), ['Support archive']);
  // A search starts at the first page of both tables.
  assert.equal(table('Boards with').props.page, 1);
  assert.equal(table('Deleted boards').props.page, 1);
  await field.type(' queue');
  assert.equal(field.shown(), 'support queue');
  assert.deepEqual(listed(), ['Support queue']);
  assert.deepEqual(ui.labels(table('Deleted boards')), []);

  // Back from a board: a new field, with the text and the focus.
  await ui.press('Support queue');
  await field.settle();
  assert.equal(field.shown(), null);
  await ui.press('Back to boards');
  await field.settle();
  assert.equal(field.shown(), 'support queue');
  assert.equal(ui.all('Textfield')[0].props.autoFocus, true);
  assert.deepEqual(listed(), ['Support queue']);
  await field.type(Array(5).fill('Backspace'));
  assert.equal(field.shown(), 'support ');
  await field.type('desk');
  assert.equal(field.shown(), 'support desk');
  assert.deepEqual(listed(), ['Support desk']);
  await field.type(Array(12).fill('Backspace'));
  assert.equal(field.shown(), '');
  assert.equal(listed().length, 32);
});

test('an overview with no boards says so; one the app ran out of time for says that instead', async () => {
  const none = await mount('app.tsx', {
    productContext: globalPage(),
    answer: () => ok(overview()),
  });
  assert.deepEqual(empty(none), ['No board changes recorded yet']);
  assert.deepEqual(warnings(none), []);

  // The time budget ran out before the app reached a board this viewer can open.
  const spent = await mount('app.tsx', {
    productContext: globalPage(),
    answer: () => ok(overview({ partial: true })),
  });
  assert.deepEqual(empty(spent), []);
  assert.equal(warnings(spent).length, 1);
  assert.match(warnings(spent)[0], /ran out of time before it found a board you can open/);

  // Jira didn't answer for some boards: that warning stands alone, with its retry.
  const unchecked = await mount('app.tsx', {
    productContext: globalPage(),
    answer: () => ok(overview({ unchecked: true })),
  });
  assert.deepEqual(empty(unchecked), []);
  assert.match(warnings(unchecked)[0], /Jira didn't answer for some boards/);
  assert.deepEqual(unchecked.labels(), ['Try again']);

  const partial = await mount('app.tsx', {
    productContext: globalPage(),
    answer: () => ok(overview({ boards: [row('5', 'Alpha board')], partial: true })),
  });
  assert.match(warnings(partial)[0], /Showing only the most recently changed boards you can open/);
  assert.deepEqual(partial.labels(), ['Alpha board']);
});

test('an administrator gets the deleted boards beside the boards', async () => {
  const ui = await mount('app.tsx', {
    productContext: globalPage(),
    answer: () =>
      ok(
        overview({
          admin: true,
          boards: [row('5', 'Alpha board')],
          deleted: [{ ...row('7', 'Gone board'), state: 'deleted' }],
          deletedPartial: true,
        }),
      ),
  });
  assert.deepEqual(tabs(ui), ['Boards', 'Deleted boards (1+)']);
  assert.match(ui.text(), /Only Jira administrators see this\./);
  assert.ok(warnings(ui).includes('Showing the 1,000 most recently deleted boards.'));
});

test('a load that fails shows why with Try again, and loads on the second try', async () => {
  let calls = 0;
  const ui = await mount('app.tsx', {
    productContext: boardMenu(),
    answer: () =>
      ++calls === 1
        ? refused('Jira request failed (HTTP 503). Check your access or try again later.')
        : ok(history({ count: 1, entries: [renamed] })),
  });
  assert.match(ui.messages()[0].text, /Jira request failed \(HTTP 503\)/);
  assert.equal(ui.messages()[0].appearance, 'error');
  await ui.press('Try again');
  assert.deepEqual(ui.messages(), []);
  assert.match(ui.text(), /Scrum · Sandbox · 1 recorded change(?!s)/);
  assert.match(ui.text(), /Dec 11, 2026, 10:30:05\sPM/);

  const denied = await mount('app.tsx', {
    productContext: boardMenu(),
    answer: () => refused("This board isn't available to you."),
  });
  assert.match(denied.messages()[0].text, /This board isn't available to you\./);
  // An answer the screen can't read, and a resolver that throws, show the same plain failure.
  for (const answer of [
    () => ok({ nonsense: true }),
    () => {
      throw Error('boom');
    },
  ]) {
    const broken = await mount('app.tsx', { productContext: boardMenu(), answer });
    assert.match(broken.messages()[0].text, /Board History couldn’t load\. Try again\./);
    assert.doesNotMatch(broken.text(), /boom|nonsense/);
  }
});

test('the board menu without a board says to open one', async () => {
  const ui = await mount('app.tsx', {
    productContext: context({ type: 'jira:boardAction' }),
    answer: () => assert.fail('nothing to load'),
  });
  assert.match(ui.text(), /Open a board in Jira to see its history\./);
});

test('scrum and team-managed boards have a Sprints tab; another board only once it has sprint changes', async () => {
  for (const [type, sprints, expected] of [
    ['scrum', [], ['Board changes (0)', 'Sprints (0)']],
    ['simple', [], ['Board changes (0)', 'Sprints (0)']],
    ['kanban', [], []],
    // A type the app doesn't know.
    ['', [], []],
    ['kanban', [sprint()], ['Board changes (0)', 'Sprints (1)']],
  ]) {
    const ui = await openBoard(history({ board: board(type), sprints }));
    assert.deepEqual(tabs(ui), expected, `type "${type}" with ${sprints.length} sprint changes`);
  }
});

test('a board with no sprint changes says why, by the state it is in', async () => {
  const sprintsEmpty = async (over) => {
    const ui = await openBoard(history(over));
    const state = ui.all('EmptyState').find((found) => /sprint/.test(found.props.header));
    return [state.props.header, state.props.description];
  };
  // Recorded and active: sprint changes will appear.
  assert.deepEqual(await sprintsEmpty({ count: 1, entries: [renamed] }), [
    'No sprint changes recorded yet',
    'Sprints created, started, completed or deleted on this board, and changes to their names, goals and dates, appear here.',
  ]);
  // No history yet: sprints aren't recorded until the board's history starts.
  assert.deepEqual(await sprintsEmpty({}), [
    'No sprint changes recorded yet',
    'The app records this board’s sprints once its history has started: the next time its configuration changes.',
  ]);
  // Gone: nothing more will be recorded.
  const gone = { at, actor: '' };
  assert.deepEqual(await sprintsEmpty({ state: 'deleted', gone, count: 1, entries: [renamed] }), [
    'No sprint changes recorded',
    'None were recorded on this board before it was deleted.',
  ]);
  assert.deepEqual(await sprintsEmpty({ state: 'trashed', gone, count: 1, entries: [renamed] }), [
    'No sprint changes recorded',
    'None were recorded on this board before its space was moved to the trash.',
  ]);
});

test('a deleted or trashed board says who sees its history and until when', async () => {
  const gone = { at, actor: '' };
  const deleted = await openBoard(
    history({
      state: 'deleted',
      gone,
      expires: Date.UTC(2027, 2, 12, 12),
      count: 1,
      entries: [renamed],
    }),
  );
  assert.match(
    warnings(deleted)[0],
    /^This board was deleted on Dec 11, 2026, 10:30:05\sPM\. Only Jira administrators see its history, which is removed on Mar 12, 2027\.$/,
  );
  const trashed = await openBoard(
    history({ state: 'trashed', gone, count: 1, entries: [renamed] }),
  );
  assert.match(warnings(trashed)[0], /space was moved to the trash on Dec 11, 2026/);
});

test('a sprint change shows its time, sprint, words and dates in the viewer’s time zone', async () => {
  const ui = await openBoard(
    history({
      trimmed: true,
      count: 1,
      entries: [renamed],
      sprints: [
        sprint(),
        sprint({
          id: 's0',
          event: 'updated',
          changes: [{ field: 'name', before: 'Sprint one', after: 'Sprint 1' }],
        }),
      ],
      sprintsTrimmed: true,
    }),
  );
  assert.deepEqual(tabs(ui), ['Board changes (1)', 'Sprints (2+)']);
  const information = ui
    .messages()
    .filter((message) => message.appearance === 'information')
    .map((message) => message.text);
  assert.deepEqual(information, [
    'Older changes aren’t kept.',
    'Older sprint changes aren’t kept.',
  ]);
  const text = ui.text();
  assert.match(
    text,
    /Sprint "Sprint 1"Sprint startedGoal: "Ship search"Dates: Dec 11, 2026, 11:00\sPM to Dec 25, 2026, 11:00\sPM/,
  );
  assert.match(text, /Name changed from "Sprint one" to "Sprint 1"/);
});

test('a Jira language the browser doesn’t know keeps the viewer’s time zone', async () => {
  // 03:30:05 UTC is 09:00:05 in India.
  const ui = await openBoard(
    history({ count: 1, entries: [renamed] }),
    boardMenu({ locale: 'not_a_language!', timezone: 'Asia/Kolkata' }),
  );
  assert.match(ui.text(), /\b0?9:00:05\b/);
  // Jira's locale has underscores throughout; every one is replaced.
  const serbian = await openBoard(
    history({ count: 1, entries: [renamed] }),
    boardMenu({ locale: 'sr_Latn_RS', timezone: 'Asia/Kolkata' }),
  );
  assert.match(serbian.text(), /12\. dec 2026\. 09:00:05|12\. 12\. 2026\. 09:00:05/);
});
