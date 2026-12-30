// Hosted journeys for Board History on the development installation: Jira's board, filter and
// sprint events recorded as changes, the global page's overview, history and deleted boards, the board
// menu, and visibility for the identity profile's pinned accounts. Every filter and board is a
// and sprint is a journaled fixture (support/boards.mjs); Jira facts are proved with independent REST reads, and
// what the app shows with the resolver answers the page loaded and the page itself. Jira delivers
// events a few seconds after a change, so the app is polled with a bounded wait.
import { test, expect } from './support/fixture.mjs';
import {
  answer,
  boardUrl,
  historyWhen,
  inlineEdit,
  listedBoards,
  openBoardAction,
  openDeletedTab,
  openOverview,
  overviewWhen,
  redirectHistory,
  settingsUrl,
  typeSearchFast,
  value,
  withoutApp,
} from './support/app.mjs';

const unavailable = "This board isn't available to you.";
// Jira's clock and this machine's may differ a little; entries carry Jira's change time.
const skew = 60_000;
const nameOf = (board) => board.expected.names.at(-1);
const kinds = (history) => history.entries.map((entry) => entry.kind);

/** The board's columns as the administrator reads them in Jira: name, min and max. */
async function jiraColumns(boards, board) {
  const { status, body } = await boards.configuration(board);
  expect(status).toBe(200);
  return body.columnConfig.columns.map(({ name, min, max }) => ({ name, min, max }));
}
/** @param {{ min?: number, max?: number }} column */
const limit = ({ min, max }) => ({
  ...(min === undefined ? {} : { min }),
  ...(max === undefined ? {} : { max }),
});

test('BH-01 a created board, a rename and a WIP limit are changes with their actor and time', async ({
  page,
  boards,
}) => {
  test.setTimeout(420_000);
  const { ids } = boards;
  const filter = await boards.filter('a');
  const board = await boards.board(filter, '01');
  const created = nameOf(board);

  // The created event is the first change: the overview lists the board, its history has one entry.
  let history = await historyWhen(page, created, (h) => expect(kinds(h)).toEqual(['created']));
  expect(history.board).toMatchObject({ id: board.id, name: created, type: 'kanban' });
  expect(history.board.location).toMatchObject({ kind: 'space', key: ids.projectKey });
  expect(history.state).toBe('active');
  expect(history.entries[0].actor).toBe(ids.accounts.admin);
  const overview = await openOverview(page);
  expect(overview.boards.find((row) => row.boardId === board.id)).toMatchObject({
    name: created,
    type: 'kanban',
    actor: ids.accounts.admin,
  });

  // Rename in Jira's own board settings.
  const renamed = `${created} renamed`;
  boards.allowName(board, renamed);
  await page.goto(settingsUrl(boards, board, 'filter'), { waitUntil: 'domcontentloaded' });
  const renameStarted = Date.now();
  await inlineEdit(page, /^Edit board name/, renamed);
  await expect(async () =>
    expect((await boards.configuration(board)).body?.name).toBe(renamed),
  ).toPass({ timeout: 30_000, intervals: [1000, 2000] });
  const renameDone = Date.now();

  // A WIP limit on the third column, in board settings. The placeholder "None" fields are each
  // column's minimum and maximum, in column order.
  const before = await jiraColumns(boards, board);
  await page.goto(settingsUrl(boards, board, 'columns'), { waitUntil: 'domcontentloaded' });
  const max = page.getByPlaceholder('None').nth(5);
  await max.waitFor({ timeout: 45_000 });
  await max.fill('3');
  await max.press('Enter');
  /** @type {{ name: string, min?: number, max?: number }[]} Jira's columns after the edit. */
  let after = [];
  await expect(async () => {
    after = await jiraColumns(boards, board);
    expect(after.filter((column) => column.max === 3)).toHaveLength(1);
  }).toPass({ timeout: 30_000, intervals: [1000, 2000] });
  const index = after.findIndex((column) => column.max === 3);
  expect(after.map((c) => c.name)).toEqual(before.map((c) => c.name));

  history = await historyWhen(page, renamed, (h) =>
    expect(kinds(h)).toEqual(['configured', 'renamed', 'created']),
  );
  const [wip, rename] = history.entries;
  expect(rename.changes).toEqual([{ kind: 'name', before: created, after: renamed }]);
  expect(rename.at).toBeGreaterThan(renameStarted - skew);
  expect(rename.at).toBeLessThan(renameDone + skew);
  expect(wip.changes).toEqual([
    {
      kind: 'wip',
      column: after[index].name,
      before: limit(before[index]),
      after: limit(after[index]),
    },
  ]);
  expect(wip.columns.after[index]).toMatchObject({ name: after[index].name, max: 3 });
  for (const entry of history.entries) expect(entry.actor).toBe(ids.accounts.admin);
  const times = history.entries.map((entry) => entry.at);
  expect([...times].sort((a, b) => b - a)).toEqual(times);
  expect(history.board.name).toBe(renamed);

  // The page shows the change in Jira's words, and the columns before and after on request.
  await expect(page.getByText(`Renamed from "${created}" to "${renamed}"`)).toBeVisible();
  await page.getByRole('button', { name: 'Compare columns' }).first().click();
  await expect(page.getByText('Before', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('After', { exact: true }).first()).toBeVisible();
});

test("BH-02 a board filter's query change is recorded on the board, and the board menu shows its history", async ({
  page,
  pages,
  boards,
}) => {
  test.setTimeout(300_000);
  const { ids } = boards;
  const filter = await boards.filter('a');
  const board = await boards.board(filter, '02');
  const name = nameOf(board);
  await historyWhen(page, name, (h) => expect(kinds(h)).toEqual(['created']));

  // The filter's JQL changes in Jira; the board's configuration doesn't, so no board event fires.
  await boards.setJql(filter, boards.jql('b'));
  expect((await boards.configuration(board)).body?.filter?.id).toBe(filter.id);
  const history = await historyWhen(page, name, (h) =>
    expect(kinds(h)).toEqual(['query', 'created']),
  );
  expect(history.entries[0]).toMatchObject({
    actor: ids.accounts.admin,
    changes: [{ kind: 'query', before: boards.jql('a'), after: boards.jql('b') }],
  });

  // The member can read the board (its filter is shared with the identity space) and opens the
  // same history from the board's ••• menu.
  expect((await boards.configuration(board, 'member')).status).toBe(200);
  const fromMenu = await openBoardAction(pages.member, boardUrl(boards, board));
  expect(fromMenu.board).toMatchObject({ id: board.id, name });
  expect(fromMenu.entries.map((entry) => entry.id)).toEqual(
    history.entries.map((entry) => entry.id),
  );
  await expect(pages.member.getByText(name).first()).toBeVisible();
});

test("BH-03 a board the viewer can't open is left out of their overview and refused by a direct request", async ({
  page,
  pages,
  boards,
}) => {
  test.setTimeout(300_000);
  // The administrator's private filter: only the administrator can open the board.
  const hidden = await boards.board(await boards.filter('p', { shared: false }), '03 private');
  const shown = await boards.board(await boards.filter('s'), '03 shared');
  await historyWhen(page, nameOf(hidden), (h) => expect(kinds(h)).toEqual(['created']));

  for (const role of ['member', 'restricted']) {
    expect((await boards.configuration(hidden, role)).status).toBe(404);
    expect((await boards.configuration(shown, role)).status).toBe(200);
    const viewer = pages[role];
    const overview = await overviewWhen(viewer, (o) =>
      expect(o.boards.some((row) => row.boardId === shown.id)).toBe(true),
    );
    expect(overview.boards.some((row) => row.boardId === hidden.id)).toBe(false);
    expect(JSON.stringify(overview)).not.toContain(nameOf(hidden));
    expect(overview.deleted ?? []).toEqual([]);

    // The same signed-in call a link to the hidden board's history would make.
    const stop = await redirectHistory(viewer, hidden.id);
    const result = await answer(viewer, 'history', () =>
      viewer.getByRole('button', { name: nameOf(shown), exact: true }).click(),
    );
    await stop();
    expect(result).toEqual({ ok: false, error: unavailable });
    await expect(viewer.getByText(unavailable)).toBeVisible();
    await expect(viewer.getByText(nameOf(hidden))).toHaveCount(0);
  }
});

test('BH-04 a deleted board keeps its history for Jira administrators only', async ({
  page,
  pages,
  boards,
}) => {
  test.setTimeout(300_000);
  const { ids } = boards;
  const kept = await boards.board(await boards.filter('k'), '04 kept');
  const filter = await boards.filter('d');
  const board = await boards.board(filter, '04 deleted');
  const name = nameOf(board);
  await historyWhen(page, name, (h) => expect(kinds(h)).toEqual(['created']));
  // A change after the creation, so the last configuration differs from the first.
  await boards.setJql(filter, boards.jql('e'));
  await historyWhen(page, name, (h) => expect(kinds(h)).toEqual(['query', 'created']));

  const started = Date.now();
  await boards.remove(board);
  const done = Date.now();

  const history = await historyWhen(
    page,
    name,
    (h) => expect(kinds(h)).toEqual(['deleted', 'query', 'created']),
    { deleted: true },
  );
  expect(history.state).toBe('deleted');
  expect(history.gone.actor).toBe(ids.accounts.admin);
  expect(history.gone.at).toBeGreaterThan(started - skew);
  expect(history.gone.at).toBeLessThan(done + skew);
  expect(history.expires).toBeGreaterThan(history.gone.at);
  // The last configuration recorded is still shown, on the delete entry: the changed query, not
  // the one the board was created with.
  expect(history.board).toMatchObject({ id: board.id, name, type: 'kanban' });
  expect(history.entries[0].configuration).toMatchObject({
    name,
    filterId: filter.id,
    query: boards.jql('e'),
  });
  expect(history.entries.at(-1).configuration.query).toBe(boards.jql('d'));

  const overview = await openOverview(page);
  expect(overview.boards.some((row) => row.boardId === board.id)).toBe(false);
  expect(overview.deleted.find((row) => row.boardId === board.id)).toMatchObject({
    name,
    state: 'deleted',
    actor: ids.accounts.admin,
  });
  const table = await openDeletedTab(page);
  await expect(table.getByRole('button', { name, exact: true })).toBeVisible();

  // Anyone else learns nothing of it: not in the overview, and refused by a direct request.
  for (const role of ['member', 'restricted']) {
    const viewer = pages[role];
    const theirs = await overviewWhen(viewer, (o) =>
      expect(o.boards.some((row) => row.boardId === kept.id)).toBe(true),
    );
    expect(JSON.stringify(theirs)).not.toContain(name);
    await expect(viewer.getByRole('tab', { name: /^Deleted boards/ })).toHaveCount(0);
    const stop = await redirectHistory(viewer, board.id);
    const result = await answer(viewer, 'history', () =>
      viewer.getByRole('button', { name: nameOf(kept), exact: true }).click(),
    );
    await stop();
    expect(result).toEqual({ ok: false, error: unavailable });
  }
  // The administrator's own history of the kept board is unaffected.
  const keptHistory = await value(page, 'history', async () => {
    await page.getByRole('tab', { name: 'Boards', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search boards', exact: true }).fill(nameOf(kept));
    await page.getByRole('button', { name: nameOf(kept), exact: true }).click();
  });
  expect(keptHistory.state).toBe('active');
});

test('BH-05 a board made while the app was away gets a starting point from the install baseline', async ({
  page,
  boards,
}) => {
  test.setTimeout(600_000);
  // Made while the app is uninstalled, so no event reaches it: only the baseline can record it.
  const board = await withoutApp(async () => boards.board(await boards.filter('i'), '05 baseline'));
  const name = nameOf(board);
  expect((await boards.configuration(board)).status).toBe(200);

  // A board with only its starting point is reached from its own board menu, not the overview.
  /** @type {any} The board menu's history, set inside the retried check. */
  let history;
  await expect(async () => {
    history = await openBoardAction(page, boardUrl(boards, board));
    expect(kinds(history)).toEqual(['baseline']);
  }).toPass({ timeout: 300_000, intervals: [10_000] });
  expect(history.board).toMatchObject({ id: board.id, name, type: 'kanban' });
  expect(history.entries[0].start).toBe(true);
  // The filter's query, read as the app right after the install.
  expect(history.entries[0].configuration.query).toBe(boards.jql('i'));
  expect(history.count).toBe(0);
  await expect(page.getByText('Starting point when the app was installed')).toBeVisible();
  const overview = await openOverview(page);
  expect(overview.boards.some((row) => row.boardId === board.id)).toBe(false);
});

test('BH-07 a query change on a filter more boards share than one trigger records reaches every board', async ({
  page,
  boards,
}) => {
  test.setTimeout(900_000);
  const { ids } = boards;
  const filter = await boards.filter('m');
  // More than the 20 boards a trigger records itself: the app queues them in parts.
  const many = [];
  for (let index = 1; index <= 22; index++)
    many.push(await boards.board(filter, `07 ${String(index).padStart(2, '0')}`));
  const boardIds = many.map((board) => board.id);
  const rowOf = (overview, boardId) => overview.boards.find((row) => row.boardId === boardId);
  const before = await overviewWhen(
    page,
    (o) => expect(boardIds.filter((boardId) => !rowOf(o, boardId))).toEqual([]),
    { timeout: 300_000 },
  );
  const created = new Map(boardIds.map((boardId) => [boardId, rowOf(before, boardId).at]));

  const started = Date.now();
  await boards.setJql(filter, boards.jql('n'));
  const after = await overviewWhen(
    page,
    (o) =>
      expect(boardIds.filter((boardId) => !(rowOf(o, boardId)?.at > created.get(boardId)))).toEqual(
        [],
      ),
    { timeout: 300_000 },
  );
  // Recorded on every board within this many milliseconds of the save.
  console.log(`BH-07: 22 boards recorded the query change within ${Date.now() - started} ms`);
  for (const boardId of boardIds)
    expect(rowOf(after, boardId)).toMatchObject({ actor: ids.accounts.admin });
  const history = await historyWhen(page, nameOf(many.at(-1)), (h) =>
    expect(kinds(h)).toEqual(['query', 'created']),
  );
  expect(history.entries[0].changes).toEqual([
    { kind: 'query', before: boards.jql('m'), after: boards.jql('n') },
  ]);
});

// A measurement, not part of the suites: run with BH_SERVICE_SPACE set to the key of a marked
// company-managed service space on the primary site, and `--grep BH-08`.
test('BH-08 a board located in a service space records its creation, a WIP limit, a query change and its delete', async ({
  page,
  boards,
}) => {
  const space = process.env.BH_SERVICE_SPACE;
  test.skip(!space, 'A measurement: set BH_SERVICE_SPACE to a marked service space key');
  test.setTimeout(600_000);
  const { ids } = boards;
  const project = await boards.apis.admin(`/project/${space}`);
  expect(project?.projectTypeKey).toBe('service_desk');

  const filter = await boards.filter('v', { space });
  const board = await boards.board(filter, '08 service', 'kanban', { space });
  const name = nameOf(board);
  const { status, body } = await boards.configuration(board);
  expect(status).toBe(200);
  console.log(`BH-08: configuration read 200, location ${JSON.stringify(body.location)}`);

  let history = await historyWhen(page, name, (h) => expect(kinds(h)).toEqual(['created']));
  expect(history.board.location).toMatchObject({ kind: 'space', key: space });
  expect(history.entries[0].actor).toBe(ids.accounts.admin);

  // A WIP limit in Jira's own board settings, as BH-01 does in a Software space.
  const before = await jiraColumns(boards, board);
  await page.goto(settingsUrl(boards, board, 'columns'), { waitUntil: 'domcontentloaded' });
  const max = page.getByPlaceholder('None').nth(1);
  await max.waitFor({ timeout: 45_000 });
  await max.fill('4');
  await max.press('Enter');
  /** @type {{ name: string, min?: number, max?: number }[]} Jira's columns after the edit. */
  let after = [];
  await expect(async () => {
    after = await jiraColumns(boards, board);
    expect(after.filter((column) => column.max === 4)).toHaveLength(1);
  }).toPass({ timeout: 30_000, intervals: [1000, 2000] });
  const index = after.findIndex((column) => column.max === 4);
  history = await historyWhen(page, name, (h) =>
    expect(kinds(h)).toEqual(['configured', 'created']),
  );
  expect(history.entries[0].changes).toEqual([
    {
      kind: 'wip',
      column: after[index].name,
      before: limit(before[index]),
      after: limit(after[index]),
    },
  ]);

  await boards.setJql(filter, boards.jql('w', space));
  history = await historyWhen(page, name, (h) =>
    expect(kinds(h)).toEqual(['query', 'configured', 'created']),
  );
  expect(history.entries[0].changes).toEqual([
    { kind: 'query', before: boards.jql('v', space), after: boards.jql('w', space) },
  ]);

  await boards.remove(board);
  history = await historyWhen(
    page,
    name,
    (h) => expect(kinds(h)).toEqual(['deleted', 'query', 'configured', 'created']),
    { deleted: true },
  );
  expect(history.state).toBe('deleted');
  expect(history.gone.actor).toBe(ids.accounts.admin);
});

test("BH-09 a scrum board's sprints: created, renamed, re-goaled, started, completed and deleted, with their actor", async ({
  page,
  boards,
}) => {
  test.setTimeout(420_000);
  const { ids } = boards;
  const filter = await boards.filter('s');
  const board = await boards.board(filter, '09', 'scrum');
  const boardName = nameOf(board);
  // The board's own creation is recorded first, so its sprint events have a board to land on.
  await historyWhen(page, boardName, (h) => expect(kinds(h)).toEqual(['created']));

  const sprint = await boards.sprint(board, 'a', 'Goal one');
  const first = sprint.expected.names[0];
  const renamed = `${first} renamed`;
  await boards.editSprint(sprint, { name: renamed });
  await boards.editSprint(sprint, { goal: 'Goal two' });
  const day = 24 * 60 * 60 * 1000;
  // Jira's Start sprint dialog saves the sprint's name, goal and dates with the start.
  const startedName = `${renamed} go`;
  const startedSprint = await boards.editSprint(sprint, {
    state: 'active',
    name: startedName,
    goal: 'Goal three',
    startDate: new Date(Date.now()).toISOString(),
    endDate: new Date(Date.now() + 14 * day).toISOString(),
  });
  expect(startedSprint.state).toBe('active');
  const closedSprint = await boards.editSprint(sprint, { state: 'closed' });
  expect(closedSprint.state).toBe('closed');
  await boards.removeSprint(sprint);

  // Jira delivers each sprint event on its own, a few seconds after the change: the history lists
  // them newest first, each by the administrator, with only what each one changed.
  const events = (h) => h.sprints.map((entry) => entry.event);
  const history = await historyWhen(page, boardName, (h) =>
    expect([...events(h)].sort()).toEqual(
      ['closed', 'created', 'deleted', 'started', 'updated', 'updated', 'updated'].sort(),
    ),
  );
  expect(events(history).slice(0, 2)).toEqual(['deleted', 'closed']);
  expect(events(history).slice(-3)).toEqual(['updated', 'updated', 'created']);
  const [deleted] = history.sprints;
  const [goal, name, created] = history.sprints.slice(-3);
  const started = history.sprints.find((entry) => entry.event === 'started');
  // Jira sends the start, and beside it an update with the name and goal the start replaced.
  const beside = history.sprints.slice(2, 4).find((entry) => entry.event === 'updated');
  expect(beside.changes).toEqual([
    { field: 'name', before: renamed, after: startedName },
    { field: 'goal', before: 'Goal two', after: 'Goal three' },
  ]);
  expect(started).toMatchObject({ name: startedName, goal: 'Goal three' });
  for (const entry of history.sprints) {
    expect(entry.sprintId).toBe(sprint.id);
    expect(entry.actor).toBe(ids.accounts.admin);
  }
  expect(created).toMatchObject({ name: first, goal: 'Goal one' });
  expect(name.changes).toEqual([{ field: 'name', before: first, after: renamed }]);
  expect(goal.changes).toEqual([{ field: 'goal', before: 'Goal one', after: 'Goal two' }]);
  expect(started.start).toBe(Date.parse(startedSprint.startDate));
  expect(started.end).toBe(Date.parse(startedSprint.endDate));
  expect(deleted).toMatchObject({ name: startedName, goal: 'Goal three' });
  // Sprint events are no board changes.
  expect(history.count).toBe(1);

  // The page shows them on the Sprints tab, in Jira's words.
  await page.getByRole('tab', { name: 'Sprints (7)' }).click();
  await expect(page.getByText(`Name changed from "${first}" to "${renamed}"`)).toBeVisible();
  await expect(page.getByText('Goal changed from "Goal one" to "Goal two"')).toBeVisible();
  await expect(page.getByText(`Name changed from "${renamed}" to "${startedName}"`)).toBeVisible();
  await expect(page.getByText('Goal changed from "Goal two" to "Goal three"')).toBeVisible();
  for (const line of ['Sprint created', 'Sprint started', 'Sprint completed', 'Sprint deleted'])
    await expect(page.getByText(line, { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Board changes (1)' }).click();
  await expect(page.getByText('Board created', { exact: true })).toBeVisible();
});

test('BH-10 a name typed fast on a slow page is searched whole, and is still there after Back', async ({
  page,
  boards,
}) => {
  test.setTimeout(300_000);
  const filter = await boards.filter('t');
  const short = await boards.board(filter, '10 crossing');
  const long = await boards.board(filter, '10 crossing north');
  const overview = await overviewWhen(page, (o) => {
    for (const board of [short, long])
      expect(o.boards.some((row) => row.boardId === board.id)).toBe(true);
  });
  // What the app loaded, matched here on the text typed: the names the table must show.
  const matches = (text) =>
    overview.boards.map((row) => row.name).filter((name) => name.toLowerCase().includes(text));
  const text = 'bh 10 crossing';
  await typeSearchFast(page, text);
  await expect.poll(() => listedBoards(page)).toEqual(matches(text));
  expect(matches(text)).toEqual(expect.arrayContaining([nameOf(short), nameOf(long)]));

  // Back from a board's history keeps the text, and typing goes on where it stopped.
  await value(page, 'history', () =>
    page.getByRole('button', { name: nameOf(short), exact: true }).click(),
  );
  await page.getByRole('button', { name: 'Back to boards' }).click();
  const field = page.getByRole('textbox', { name: 'Search boards', exact: true });
  await expect(field).toHaveValue(text);
  await expect(field).toBeFocused();
  await typeSearchFast(page, ' north');
  await expect.poll(() => listedBoards(page)).toEqual(matches(`${text} north`));
  expect(matches(`${text} north`)).toContain(nameOf(long));
  expect(matches(`${text} north`)).not.toContain(nameOf(short));
});
