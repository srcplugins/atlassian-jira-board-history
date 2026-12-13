// Journaled saved-filter, board and sprint fixtures for Board History's hosted journeys. Filters,
// boards and sprints are site objects that the framework's `owned` fixture doesn't know, so this
// module journals them with the framework's FixtureRun: intent before every create, a failed create
// reconciled by its marker, never repeated, and cleanup that rechecks each object's owner and
// marker before deleting it (sprints first, then boards, then their filters) and confirms the
// deletion with an independent read.
//
// The administrator (the API account) owns every filter and board; the member and restricted
// accounts only read, with their saved browser sessions. Each filter's JQL and each board's
// location name the identity space, which all three can browse.
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  FixtureRun,
  activeTarget,
  markers,
  safeRequest,
} from '@srcplugins/atlassian-forge-test-framework/core';
import { client, identityFixture, site } from '@srcplugins/atlassian-forge-test-framework/jira';

const roles = ['admin', 'member', 'restricted'];
// The identity fixture names the API account "owner"; its saved session is "admin".
const actorKey = (role) => (role === 'admin' ? 'owner' : role);

/** Where board journals live: one JSON file per run, beside the framework's own run journals. */
export const journalDirectory = () => `${activeTarget().directory}/board-history-runs`;
const lockFile = () => `${journalDirectory()}/boards.lock`;
const journalPath = (runId) => `${journalDirectory()}/${runId}.json`;

/** The identity space and the pinned account IDs, by role. */
function identity() {
  const fixture = identityFixture();
  return {
    projectKey: fixture.project.key,
    projectId: fixture.project.id,
    accounts: Object.fromEntries(roles.map((role) => [role, fixture.actors[actorKey(role)]])),
  };
}

/**
 * One request on the site under test that keeps the status: `{ status, body }`. `api` is `agile`
 * (Jira Software REST 1.0) or `jira` (REST v3). Never retried; failures carry no response details.
 */
async function call(request, api, path, method = 'GET', data) {
  if (!path.startsWith('/') || path.includes('://') || path.includes('..'))
    throw Error('Invalid Jira path');
  const base = api === 'agile' ? '/rest/agile/1.0' : '/rest/api/3';
  const response = await safeRequest(
    () =>
      request.fetch(`${site()}${base}${path}`, {
        method,
        ...(data === undefined ? {} : { data }),
        timeout: 30000,
        maxRedirects: 0,
      }),
    `${method} fetch`,
  );
  const text = await safeRequest(() => response.text(), `${method} body read`);
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status(), body };
}

/** A successful call's body; anything else throws with the status only. */
async function ok(request, api, path, method = 'GET', data) {
  const { status, body } = await call(request, api, path, method, data);
  if (status < 200 || status > 299)
    throw Object.assign(Error(`${method} ${api} failed (HTTP ${status})`), {
      status,
      definitiveRejection: status >= 400 && status < 500,
    });
  return body;
}

/** A saved session's request context that sends the site as its Origin, as Jira's pages do. */
const sameOrigin = (request) => ({
  fetch: (url, options = {}) =>
    request.fetch(url, { ...options, headers: { ...options.headers, Origin: site() } }),
});

/**
 * Opens a journaled board run, or recovers one (`recover: runId`). `contexts` maps the member and
 * restricted roles to browser contexts holding their saved sessions; `request` is the API account.
 * @param {{ request: any, contexts: any, recover?: string, title?: string }} options
 */
export async function boardRun({ request, contexts, recover, title }) {
  const ids = identity();
  const requests = {
    admin: request,
    member: sameOrigin(contexts.member.request),
    restricted: sameOrigin(contexts.restricted.request),
  };
  const apis = Object.fromEntries(roles.map((role) => [role, client(requests[role])]));
  for (const role of roles)
    if ((await apis[role]('/myself'))?.accountId !== ids.accounts[role])
      throw Error(`The ${role} session is not its pinned identity account.`);

  const directory = journalDirectory();
  mkdirSync(directory, { recursive: true });
  const id = recover ?? randomUUID();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid run ID');
  // One board run at a time on this site; a dead holder is cleared only by its own recovery.
  if (existsSync(lockFile())) {
    const holder = JSON.parse(readFileSync(lockFile(), 'utf8'));
    if (!recover || holder.runId !== recover)
      throw Error('Board fixtures are locked by another run');
    let alive = true;
    try {
      process.kill(holder.pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') alive = false;
      else throw Error('Cannot verify the board lock owner', { cause: error });
    }
    if (alive) throw Error('The board run is still running');
    unlinkSync(lockFile());
  }
  writeFileSync(lockFile(), JSON.stringify({ runId: id, pid: process.pid }), {
    flag: 'wx',
    mode: 0o600,
  });
  const save = (state) => {
    const path = journalPath(state.runId);
    writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  };
  const admin = requests.admin;
  let run;
  try {
    for (const name of readdirSync(directory).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n))) {
      const state = JSON.parse(readFileSync(`${directory}/${name}`, 'utf8'));
      if (state.status !== 'clean' && state.runId !== recover)
        throw Error(`Unresolved board run ${state.runId}; recover it first`);
    }
    const adapters = {
      filter: {
        create: (expected) =>
          ok(admin, 'jira', '/filter', 'POST', {
            name: expected.name,
            description: `${expected.marker}. Synthetic saved filter.`,
            jql: expected.jqls[0],
            sharePermissions: expected.share,
          }),
        // Jira answers a deleted filter with 400 or 404; the administrator owns every one.
        read: async (filterId) => {
          const { status, body } = await call(admin, 'jira', `/filter/${filterId}`);
          if (status === 200) return body;
          if (status === 400 || status === 404) return null;
          throw Error(`Filter read failed (HTTP ${status})`);
        },
        find: async (expected) => {
          const found = await ok(
            admin,
            'jira',
            `/filter/search?filterName=${encodeURIComponent(expected.name)}&expand=description&maxResults=100`,
          );
          if (!Array.isArray(found?.values) || found.isLast === false)
            throw Error('Invalid or incomplete filter search');
          return found.values.filter((f) => String(f.description ?? '').includes(expected.marker));
        },
        absent: async (expected) => (await adapters.filter.find(expected)).length === 0,
        verify: async (entry, current) => {
          const filter = current ?? (await adapters.filter.read(entry.id));
          if (!filter || String(filter.id) !== entry.id) throw Error('Filter identity mismatch');
          if (filter.owner?.accountId !== ids.accounts.admin) throw Error('Filter owner changed');
          if (!String(filter.description ?? '').includes(entry.expected.marker))
            throw Error('Filter marker missing');
          if (!entry.expected.jqls.includes(filter.jql))
            throw Error('Filter query differs from every recorded intent');
          return filter;
        },
        remove: (entry) => ok(admin, 'jira', `/filter/${entry.id}`, 'DELETE'),
      },
      board: {
        create: (expected) =>
          ok(admin, 'agile', '/board', 'POST', {
            name: expected.names[0],
            type: expected.type,
            filterId: Number(expected.filterId),
            location: { type: 'project', projectKeyOrId: expected.space ?? ids.projectKey },
          }),
        // A deleted board reads 404; so would one the administrator can't see, which none of these
        // is: each is on the administrator's own filter.
        read: async (boardId) => {
          const { status, body } = await call(admin, 'agile', `/board/${boardId}`);
          if (status === 200) return body;
          if (status === 404) return null;
          throw Error(`Board read failed (HTTP ${status})`);
        },
        find: async (expected) => {
          const found = await ok(
            admin,
            'agile',
            `/board?name=${encodeURIComponent(expected.marker)}&maxResults=50`,
          );
          if (!Array.isArray(found?.values) || found.isLast === false)
            throw Error('Invalid or incomplete board search');
          return found.values.filter((b) => expected.names.includes(b.name));
        },
        absent: async (expected) => (await adapters.board.find(expected)).length === 0,
        verify: async (entry, current) => {
          const board = current ?? (await adapters.board.read(entry.id));
          if (!board || String(board.id) !== entry.id) throw Error('Board identity mismatch');
          if (!entry.expected.names.includes(board.name))
            throw Error('Board name differs from every recorded intent');
          const configuration = await ok(admin, 'agile', `/board/${entry.id}/configuration`);
          if (String(configuration?.filter?.id) !== entry.expected.filterId)
            throw Error('Board filter changed');
          return board;
        },
        remove: (entry) => ok(admin, 'agile', `/board/${entry.id}`, 'DELETE'),
      },
      // A sprint of one of this run's boards, made by the administrator, who manages its sprints.
      sprint: {
        create: (expected) =>
          ok(admin, 'agile', '/sprint', 'POST', {
            name: expected.names[0],
            originBoardId: Number(expected.boardId),
            goal: expected.goals[0],
          }),
        read: async (sprintId) => {
          const { status, body } = await call(admin, 'agile', `/sprint/${sprintId}`);
          if (status === 200) return body;
          if (status === 404) return null;
          throw Error(`Sprint read failed (HTTP ${status})`);
        },
        // A board that is gone takes its sprint list with it: nothing to find there.
        find: async (expected) => {
          const { status, body } = await call(
            admin,
            'agile',
            `/board/${expected.boardId}/sprint?state=future,active,closed&maxResults=50`,
          );
          if (status === 404) return [];
          if (status !== 200 || !Array.isArray(body?.values) || body.isLast === false)
            throw Error('Invalid or incomplete sprint search');
          return body.values.filter((sprint) => expected.names.includes(sprint.name));
        },
        absent: async (expected) => (await adapters.sprint.find(expected)).length === 0,
        verify: async (entry, current) => {
          const sprint = current ?? (await adapters.sprint.read(entry.id));
          if (!sprint || String(sprint.id) !== entry.id) throw Error('Sprint identity mismatch');
          if (String(sprint.originBoardId) !== entry.expected.boardId)
            throw Error('Sprint board changed');
          if (!entry.expected.names.includes(sprint.name))
            throw Error('Sprint name differs from every recorded intent');
          return sprint;
        },
        remove: (entry) => ok(admin, 'agile', `/sprint/${entry.id}`, 'DELETE'),
      },
    };
    if (recover) {
      const state = JSON.parse(readFileSync(journalPath(recover), 'utf8'));
      const marker = markers.acceptance('board', recover);
      if (
        state.schemaVersion !== 1 ||
        state.runId !== recover ||
        state.app !== 'board-history' ||
        state.site !== site() ||
        state.projectId !== ids.projectId ||
        roles.some((role) => state.accounts?.[role] !== ids.accounts[role]) ||
        !Array.isArray(state.resources) ||
        state.resources.some(
          (entry) =>
            !['filter', 'board', 'sprint'].includes(entry.kind) ||
            (entry.id !== null && !/^[1-9]\d*$/.test(entry.id)) ||
            entry.expected?.marker !== state.marker ||
            !String(state.marker ?? '').startsWith(marker),
        )
      )
        throw Error('Board run ownership mismatch');
      run = new FixtureRun({ state, save, adapters });
    } else {
      run = FixtureRun.create({
        app: 'board-history',
        site: site(),
        projectId: ids.projectId,
        save,
        adapters,
        runId: id,
      });
      run.state.accounts = ids.accounts;
      run.state.marker = markers.acceptance('board', id);
      run.state.test = title;
      run.persist();
    }
  } catch (error) {
    unlinkSync(lockFile());
    throw error;
  }

  const short = id.replaceAll('-', '').slice(0, 8);
  const marker = run.state.marker;
  return {
    run,
    ids,
    site: site(),
    apis,
    requests,
    short,
    /** A JQL that names the identity space (or `space`) and a label unique to this run and `tag`. */
    jql: (tag, space = ids.projectKey) =>
      `project = ${space} AND labels = bh${short}${tag} ORDER BY Rank ASC`,
    /**
     * A filter of the administrator's whose JQL names the identity space (or `space`): shared with
     * the identity space (every pinned account can read it, and so its boards), or private to the
     * administrator.
     * @param {string} tag
     * @param {{ shared?: boolean, space?: string }} [options]
     */
    filter(tag, { shared = true, space } = {}) {
      return run.create('filter', {
        marker,
        name: `${marker} BH filter ${tag}`,
        jqls: [this.jql(tag, space)],
        share: shared ? [{ type: 'project', project: { id: ids.projectId } }] : [],
      });
    },
    /**
     * A board of the administrator's on `filter`, located in the identity space (or `space`).
     * @param {any} filter
     * @param {string} tag
     * @param {string} [type]
     * @param {{ space?: string }} [options]
     */
    board(filter, tag, type = 'kanban', { space } = {}) {
      return run.create('board', {
        marker,
        names: [`${marker} BH ${tag}`],
        type,
        filterId: filter.id,
        ...(space ? { space } : {}),
      });
    },
    /**
     * A sprint of `board`, made by the administrator with its run marker in its name.
     * @param {any} board
     * @param {string} tag
     * @param {string} goal
     */
    sprint(board, tag, goal) {
      return run.create('sprint', {
        marker,
        names: [`${marker} BH sprint ${tag}`],
        goals: [goal],
        boardId: board.id,
      });
    },
    /**
     * Changes a sprint of this run as the administrator, recording a new name first. Returns
     * Jira's answer: the sprint as the change left it.
     */
    async editSprint(entry, change) {
      await run.adapters.sprint.verify(entry);
      if (change.name !== undefined) {
        if (!change.name.includes(marker)) throw Error('A sprint name must keep its run marker');
        if (!entry.expected.names.includes(change.name)) entry.expected.names.push(change.name);
        run.persist();
      }
      return ok(admin, 'agile', `/sprint/${entry.id}`, 'POST', change);
    },
    /** Deletes a sprint of this run and confirms the deletion independently. */
    async removeSprint(entry) {
      await run.adapters.sprint.verify(entry);
      entry.status = 'deleting';
      run.persist();
      await ok(admin, 'agile', `/sprint/${entry.id}`, 'DELETE');
      if ((await call(admin, 'agile', `/sprint/${entry.id}`)).status !== 404)
        throw Error('Deletion not independently confirmed');
      entry.status = 'removed';
      run.persist();
    },
    /** Records a name the board may hold, before the edit that sets it. */
    allowName(entry, name) {
      if (!name.includes(marker)) throw Error('A board name must keep its run marker');
      if (!entry.expected.names.includes(name)) entry.expected.names.push(name);
      run.persist();
    },
    /** Writes a recorded JQL to a filter, as the administrator. */
    async setJql(entry, jql) {
      if (!entry.expected.jqls.includes(jql)) entry.expected.jqls.push(jql);
      run.persist();
      const filter = await ok(admin, 'jira', `/filter/${entry.id}`);
      await ok(admin, 'jira', `/filter/${entry.id}`, 'PUT', {
        name: filter.name,
        description: filter.description,
        jql,
      });
    },
    /** The board's configuration as `role` reads it: `{ status, body }`. */
    configuration: (entry, role = 'admin') =>
      call(requests[role], 'agile', `/board/${entry.id}/configuration`),
    /** Deletes a board of this run and confirms the deletion independently. */
    async remove(entry) {
      await run.adapters.board.verify(entry);
      entry.status = 'deleting';
      run.persist();
      await ok(admin, 'agile', `/board/${entry.id}`, 'DELETE');
      if ((await call(admin, 'agile', `/board/${entry.id}`)).status !== 404)
        throw Error('Deletion not independently confirmed');
      entry.status = 'removed';
      run.persist();
    },
    async cleanup() {
      try {
        await run.cleanup({ ...(recover ? { absentAfterMs: 300_000 } : {}) });
      } finally {
        if (run.state.status === 'clean') unlinkSync(lockFile());
      }
    },
  };
}

/** The run IDs of board journals that aren't clean. */
export function unresolvedBoardRuns() {
  const directory = journalDirectory();
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(`${directory}/${name}`, 'utf8')))
    .filter((state) => state.status !== 'clean')
    .map((state) => state.runId);
}
