// Board History's surfaces in Jira, driven as a person would, and the app's resolver answers
// observed on the wire. A resolver answer is what the app shows; the journeys still prove every
// Jira fact with their own independent reads.
import { spawnSync } from 'node:child_process';
import { expect } from './expect.mjs';
import { activeTarget } from '@srcplugins/atlassian-forge-test-framework/core';
import { installation } from '@srcplugins/atlassian-forge-test-framework/jira';

const target = () => installation('board-history');

// The Forge invocation request for one resolver function of this installation, or null.
function invocation(request) {
  try {
    const input = request.postDataJSON()?.variables?.input;
    const t = target();
    if (
      typeof input?.payload?.call?.functionKey !== 'string' ||
      input.payload.context?.environmentId !== t.environmentId ||
      !String(input.extensionId ?? '').includes(t.appId)
    )
      return null;
    return input;
  } catch {
    return null;
  }
}

/**
 * Runs `exercise` and returns the envelope (`{ ok, value }` or `{ ok, error }`) of the first
 * `action` resolver answer it causes, successful or not.
 */
export async function answer(page, action, exercise, { timeout = 45_000 } = {}) {
  /** @type {any} The envelope, set by the response predicate. */
  let result;
  const response = page.waitForResponse(
    async (candidate) => {
      if (invocation(candidate.request())?.payload.call.functionKey !== action) return false;
      try {
        const body = (await candidate.json())?.data?.invokeExtension?.response?.body;
        if (typeof body?.ok !== 'boolean') return false;
        result = body;
        return true;
      } catch {
        return false;
      }
    },
    { timeout },
  );
  await Promise.all([response, exercise()]);
  return result;
}

/** As `answer`, for an answer that must succeed; returns its value. */
export async function value(page, action, exercise, options) {
  const result = await answer(page, action, exercise, options);
  if (!result?.ok) throw Error(`Resolver ${action} failed: ${result?.error ?? 'no answer'}`);
  return result.value;
}

/**
 * Sends the page's next `history` request for `boardId` instead of the board it asked for: the
 * same signed-in call a direct link to that board's history would make. Returns a function that
 * stops rewriting.
 */
export async function redirectHistory(page, boardId) {
  const handler = async (route) => {
    const request = route.request();
    if (invocation(request)?.payload.call.functionKey !== 'history') return route.fallback();
    const data = request.postDataJSON();
    data.variables.input.payload.call.payload = {
      ...data.variables.input.payload.call.payload,
      boardId,
    };
    await route.continue({ postData: JSON.stringify(data) });
  };
  await page.route('**/gateway/api/graphql/**', handler);
  return () => page.unroute('**/gateway/api/graphql/**', handler);
}

/** Apps → Board History. Resolves with the overview the app loaded. */
export async function openOverview(page) {
  const t = target();
  return value(page, 'overview', () =>
    page.goto(`${activeTarget().site}/jira/apps/${t.appId}/${t.environmentId}`, {
      waitUntil: 'domcontentloaded',
    }),
  );
}

/**
 * Waits until the overview the app loads passes `check(overview)`, reloading between attempts:
 * Jira delivers board and filter events a few seconds after the change. Resolves with it.
 */
export async function overviewWhen(page, check, { timeout = 120_000 } = {}) {
  /** @type {any} The last observed overview, set inside the retried check. */
  let overview;
  await expect(async () => {
    overview = await openOverview(page);
    check(overview);
  }).toPass({ timeout, intervals: [3000, 5000, 10_000] });
  return overview;
}

/** The overview's search field, filled with `name`. */
async function searchOverview(page, name) {
  const field = page.getByRole('textbox', { name: 'Search boards', exact: true });
  await field.fill(name);
  return field;
}

/**
 * Types `text` into the overview's search as a person does, where the caret is, and checks that the
 * field then holds what it held, every key after it, and the focus. Typed once, with a 40 ms key
 * delay on a page slowed 30 times.
 */
export async function typeSearchFast(page, text) {
  const field = page.getByRole('textbox', { name: 'Search boards', exact: true });
  const before = await field.inputValue();
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Emulation.setCPUThrottlingRate', { rate: 30 });
  try {
    await field.pressSequentially(text, { delay: 40, timeout: 60_000 });
  } finally {
    await devtools.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await devtools.detach();
  }
  // Read once the last key's round trip has settled: right after typing, a late write isn't in yet.
  await page.waitForTimeout(500);
  expect(await field.inputValue(), 'the search field holds every key typed').toBe(before + text);
  await expect(field).toBeFocused();
}

/** The names the overview's Boards table shows, in order. */
export const listedBoards = (page) =>
  page
    .getByRole('table', { name: 'Boards with recorded changes, most recently changed first' })
    .locator('tbody tr td:first-child')
    .allInnerTexts();

/** The overview's Deleted boards tab, opened. */
export async function openDeletedTab(page) {
  await page.getByRole('tab', { name: /^Deleted boards/ }).click();
  return page.getByRole('table', { name: 'Deleted boards, most recently deleted first' });
}

/**
 * Opens one board's history from the overview (its Deleted boards tab with `deleted`), searching
 * by its name. Resolves with the history the app loaded.
 */
async function openFromOverview(page, name, { deleted = false } = {}) {
  await searchOverview(page, name);
  if (deleted) await openDeletedTab(page);
  return value(page, 'history', () =>
    page.getByRole('button', { name, exact: true }).click({ timeout: 10_000 }),
  );
}

/**
 * Waits until the global page shows the board, opened from its overview row, with
 * `check(history)` passing, reloading between attempts. Resolves with that history.
 */
export async function historyWhen(page, name, check, { timeout = 120_000, deleted = false } = {}) {
  /** @type {any} The last observed history, set inside the retried check. */
  let history;
  await expect(async () => {
    const overview = await openOverview(page);
    const rows = deleted ? overview.deleted : overview.boards;
    expect(rows.some((row) => row.name === name)).toBe(true);
    history = await openFromOverview(page, name, { deleted });
    check(history);
  }).toPass({ timeout, intervals: [3000, 5000, 10_000] });
  return history;
}

/** A company-managed board's settings tab in its space (the identity space unless it names one). */
export const settingsUrl = (boards, board, tab) =>
  `${boards.site}/jira/software/c/projects/${board.expected.space ?? boards.ids.projectKey}/boards/${board.id}/settings/${tab}`;

/** A company-managed board's own page in the identity space. */
export const boardUrl = (boards, board) =>
  `${boards.site}/jira/software/c/projects/${boards.ids.projectKey}/boards/${board.id}`;

/**
 * An inline-edit field in board settings: its edit button stays hidden, so this clicks the shown
 * value around it, which opens an editor with the focus, then types `text` and saves on Enter.
 */
export async function inlineEdit(page, button, text) {
  const edit = page.getByRole('button', { name: button, includeHidden: true });
  await edit.waitFor({ state: 'attached', timeout: 45_000 });
  await edit.locator('xpath=..').click();
  await page.locator(':focus').waitFor({ timeout: 10_000 });
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

const toured = new WeakSet();

/**
 * Closes Jira's announcements on the board view whenever they cover what a journey clicks: the
 * "We've redesigned the board" popover and, later, the "Welcoming agentic teammates"
 * modal, whose blanket takes every click. Each shows once per account, so only an identity that
 * hasn't seen it gets it (CI's did). Both take Escape, which leaves an open menu open.
 */
async function dismissBoardTour(page) {
  if (toured.has(page)) return;
  toured.add(page);
  for (const text of [/redesigned the board/i, /welcoming agentic teammates/i]) {
    const tour = page.getByRole('dialog').filter({ hasText: text });
    await page.addLocatorHandler(tour, async () => {
      const close = tour.getByRole('button', { name: /^(close|dismiss|got it|ok|done|skip)\b/i });
      if (await close.first().isVisible()) await close.first().click();
      else await page.keyboard.press('Escape');
    });
  }
}

/**
 * The board's ••• menu, then the app's item. Resolves with the history the app loaded in the
 * modal. Jira's board view has two menus that may hold board actions (the toolbar's "More board
 * view actions" and the title's "Board actions for <name>"), and can paint a menu button before the
 * menu is ready, so each is tried in turn until the item shows. Opening a menu writes nothing.
 */
export async function openBoardAction(page, url) {
  await dismissBoardTour(page);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  // This installation's item: Jira marks every environment but production with a badge.
  const name = target().environment === 'production' ? /^Board history$/i : /^Board history/i;
  // The new board view renders app actions as buttons in the menu's last group, not menu items.
  const item = page
    .getByRole('menuitem', { name })
    .or(page.getByRole('menu').getByRole('button', { name }))
    .first();
  const menus = [
    page.getByRole('button', { name: /^More board view actions$/i }),
    page.getByRole('main').getByRole('button', { name: /^Board actions for /i }),
  ];
  let next = 0;
  // Open the menu first: the answer's wait starts only at the click, so a slow board view can't
  // use up the answer's time before the item is even shown.
  await expect(async () => {
    if (!(await item.isVisible())) {
      await page.keyboard.press('Escape');
      await menus[next++ % menus.length].first().click({ timeout: 5000 });
    }
    await expect(item).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 60_000, intervals: [1000] });
  return value(page, 'history', () => item.click({ timeout: 5000 }));
}

/**
 * Removes this development installation from the primary site, runs `during` while the app is
 * gone, then installs it again, also when `during` failed: the reinstall fires Forge's install
 * event, which starts the install baseline. Only the development environment is ever named.
 */
export async function withoutApp(during) {
  const { site, environment } = target();
  if (environment !== 'development') throw Error('Only the development installation is removed');
  const forge = (...args) => {
    const result = spawnSync('node', ['config/forge.mjs', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 180_000,
    });
    if (result.status !== 0)
      throw Error(`forge ${args[0]} failed: ${(result.stderr || result.stdout).slice(-500)}`);
  };
  forge('uninstall', '-e', 'development', '--site', site, '--product', 'Jira');
  let outcome;
  try {
    outcome = { value: await during() };
  } catch (error) {
    outcome = { error };
  }
  const result = spawnSync('npx', ['forge-test', 'install'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (result.status !== 0)
    throw Error(`Reinstall failed: ${(result.stderr || result.stdout).slice(-500)}`, {
      cause: outcome.error,
    });
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
