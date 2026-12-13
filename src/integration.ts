import type { FetchAPI, privacy as forgePrivacy } from '@forge/api';
import type { kvs as forgeKvs, WhereConditions as ForgeWhereConditions } from '@forge/kvs';
import { JiraHttpError, UserError, jiraReader } from './shared/jira.mjs';
import { isRecord } from './shared/response.mjs';
import { idOf, readConfig, type Config } from './board';

export interface JiraDeps {
  api: Pick<FetchAPI, 'asUser'>;
  route: typeof import('@forge/api').route;
}

/** Background work reads as the app: the install baseline, new boards and their filters. */
export interface AppDeps {
  api: Pick<FetchAPI, 'asApp'>;
  route: typeof import('@forge/api').route;
}

export interface StoreDeps {
  kvs: Pick<typeof forgeKvs, 'get' | 'set' | 'delete' | 'query' | 'batchDelete'>;
  WhereConditions: Pick<typeof ForgeWhereConditions, 'beginsWith'>;
}

export interface PrivacyDeps {
  privacy: Pick<typeof forgePrivacy, 'reportPersonalData'>;
}

const unreadable = () => new UserError('Jira returned unreadable data.');

/**
 * A read that Jira answers with one of `missing` is nothing: the item is gone or not visible to the
 * reader. Board reads answer 404; a filter read answers 400 for both.
 */
async function unlessMissing<T>(read: () => Promise<T>, missing = [404]) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof JiraHttpError && missing.includes(error.status)) return undefined;
    throw error;
  }
}

/**
 * A board configuration read: the tracked settings, or nothing when the reader can't see it (Jira
 * answers one of `missing`).
 */
async function configuration(
  read: ReturnType<typeof jiraReader>,
  route: JiraDeps['route'],
  boardId: string,
  missing?: number[],
): Promise<Config | undefined> {
  const body: unknown = await unlessMissing(
    () => read(route`/rest/agile/1.0/board/${boardId}/configuration`),
    missing,
  );
  if (body === undefined) return undefined;
  const config = readConfig(body, boardId);
  if (!config) throw unreadable();
  return config;
}

// Tests substitute the SDK below this boundary, so these exact requests are verified.
/** Reads as the viewer: what they can see decides what the app shows them. */
export function createJira({ api, route }: JiraDeps) {
  const read = jiraReader(api);
  return {
    /**
     * The board's configuration as the viewer reads it, or nothing when they can't: Jira answers 404,
     * or 403 when they can't open the board's filter or space.
     */
    configuration: (boardId: string) => configuration(read, route, boardId, [403, 404]),
    /** Whether the viewer has Jira's Administer Jira permission. */
    async isAdmin() {
      const body: unknown = await read(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
      if (!isRecord(body) || !isRecord(body.permissions) || !isRecord(body.permissions.ADMINISTER))
        throw unreadable();
      return body.permissions.ADMINISTER.havePermission === true;
    },
    /**
     * Whether the viewer can read a filter: Jira answers 400 for a filter that is missing or not
     * shared with them (403 and 404 are treated the same).
     */
    async canReadFilter(filterId: string) {
      const body: unknown = await unlessMissing(
        () => read(route`/rest/api/3/filter/${filterId}`),
        [400, 403, 404],
      );
      return isRecord(body);
    },
    /** Whether the viewer can open a space: Jira answers 404 (or 403) when they can't browse it. */
    async canOpenSpace(spaceId: string) {
      const body: unknown = await unlessMissing(
        () => read(route`/rest/api/3/project/${spaceId}`),
        [403, 404],
      );
      return isRecord(body);
    },
    /** Status names by ID, for the columns comparison. */
    async statuses() {
      const body: unknown = await read(route`/rest/api/3/status`);
      if (!Array.isArray(body)) throw unreadable();
      return Object.fromEntries(
        body
          .filter(isRecord)
          .map((status) => [idOf(status.id), status.name])
          .filter(
            (pair): pair is [string, string] => Boolean(pair[0]) && typeof pair[1] === 'string',
          ),
      );
    },
  };
}

// Jira Software lists boards 50 to a page.
const boardPage = 50;

/** Reads as the app, for recording: what Jira lets the app see, never shown to anyone as such. */
export function createAppJira({ api, route }: AppDeps) {
  // The shared reader with the app's own credentials: same retries, same error handling.
  const read = jiraReader({
    asUser: () => ({
      requestJira: (path, options) =>
        // eslint-disable-next-line no-restricted-properties -- Background recording has no invoking user: the baseline, a new board's configuration and its filter's JQL are read as the app and only stored. Every view and Rovo answer checks the viewer's own asUser read first (service.ts), tested in tests/service.test.mjs.
        api.asApp().requestJira(path, options),
    }),
  } as Pick<FetchAPI, 'asUser'>);
  return {
    configuration: (boardId: string) => configuration(read, route, boardId),
    /** One page of the boards the app can see, and whether it was the last. */
    async boards(startAt: number) {
      const page = { startAt: String(startAt), maxResults: String(boardPage) };
      // Jira lists only boards of software spaces unless asked for service spaces too, each named
      // in its own parameter (measured: one comma-separated value is refused). Should a site refuse
      // the service kind, Jira's own list is read instead.
      const both = new URLSearchParams(page);
      for (const kind of ['software', 'service_desk']) both.append('projectTypeLocation', kind);
      const plain = new URLSearchParams(page);
      const body: unknown =
        (await unlessMissing(() => read(route`/rest/agile/1.0/board?${both}`), [400])) ??
        (await read(route`/rest/agile/1.0/board?${plain}`));
      if (!isRecord(body) || !Array.isArray(body.values)) throw unreadable();
      const ids = body.values.map((board) => (isRecord(board) ? idOf(board.id) : undefined));
      if (ids.some((id) => !id)) throw unreadable();
      return {
        ids: ids as string[],
        last: body.isLast === true || body.values.length === 0,
      };
    },
    /** A filter's JQL, or nothing when the app can't read the filter. */
    async filterQuery(filterId: string) {
      const body: unknown = await unlessMissing(
        () => read(route`/rest/api/3/filter/${filterId}`),
        [400, 403, 404],
      );
      if (body === undefined) return undefined;
      if (!isRecord(body) || typeof body.jql !== 'string') throw unreadable();
      return body.jql;
    },
  };
}

/** App storage failed; the trigger asks Forge to deliver the event again. */
export class StorageUnavailable extends UserError {
  constructor() {
    super('App storage is unavailable. Try again shortly.');
  }
}

async function stored<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    throw new StorageUnavailable();
  }
}

// KVS returns at most 100 entries per query page; a batch delete takes at most 25 keys.
const queryPage = 100;
const deleteBatch = 25;

export function createStore({ kvs, WhereConditions }: StoreDeps) {
  /** Up to `limit` values whose keys begin with `prefix`, in key order. */
  async function list<T>(prefix: string, limit: number) {
    const values: { key: string; value: T }[] = [];
    let cursor: string | undefined;
    do {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(prefix))
        .limit(Math.min(queryPage, limit - values.length));
      if (cursor) query = query.cursor(cursor);
      const page = await stored(() => query.getMany<T>());
      values.push(...page.results);
      cursor = page.nextCursor;
    } while (cursor && values.length < limit);
    return values;
  }
  /** Every value whose key begins with `prefix`, a query page at a time, in key order. */
  async function* pages<T>(prefix: string) {
    let cursor: string | undefined;
    do {
      let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(queryPage);
      if (cursor) query = query.cursor(cursor);
      const page = await stored(() => query.getMany<T>());
      yield page.results;
      cursor = page.nextCursor;
    } while (cursor);
  }
  async function deleteKeys(keys: string[]) {
    for (let start = 0; start < keys.length; start += deleteBatch) {
      const batch = keys.slice(start, start + deleteBatch).map((key) => ({ key }));
      const result = await stored(() => kvs.batchDelete(batch));
      // A key already gone is what a delete wants.
      if (result.failedKeys.some(({ error }) => error.code !== 'KEY_NOT_FOUND'))
        throw new StorageUnavailable();
    }
  }
  return {
    get: <T>(key: string) => stored(() => kvs.get<T>(key)),
    set: <T>(key: string, value: T) => stored(() => kvs.set(key, value)),
    /**
     * Writes the value only if the key is free; false when the key is taken or storage refused the
     * write, which the caller tells apart with a get.
     */
    async create<T>(key: string, value: T) {
      try {
        await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
        return true;
      } catch {
        return false;
      }
    },
    list,
    pages,
    deleteKeys,
    delete: (key: string) => stored(() => kvs.delete(key)),
  };
}

export type Jira = ReturnType<typeof createJira>;
export type AppJira = ReturnType<typeof createAppJira>;
export type Store = ReturnType<typeof createStore>;
