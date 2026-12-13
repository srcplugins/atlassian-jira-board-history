// Atlassian's personal data reporting: the app stores the account ID of each change's actor, so
// each week it reports those IDs and erases the ones Atlassian says are closed.
import type { PrivacyDeps, Store } from './integration';
import { createLeases, BoardBusy } from './lease';
import {
  accountKey,
  accountPrefix,
  boardKey,
  gonePrefix,
  isBoardId,
  recentPrefix,
  usePrefix,
  withoutAccounts,
  type Account,
  type BoardRecord,
  type Row,
  type Use,
} from './board';
import { sprintsKey } from './sprint-log';

// Erasure stops after this long, inside its function's 900-second limit (manifest); the next
// week's report finds the same accounts closed and continues with the boards left.
const eraseBudget = 840_000;
// The reporting API takes at most 90 accounts per request.
const reportBatch = 90;
// How long erasure waits for a board that is being changed; it comes back to it next week.
const boardWait = 2000;

export function createPrivacyReport({
  store,
  privacy,
  now = Date.now,
}: { store: Store; now?: () => number } & PrivacyDeps) {
  const leases = createLeases({ store, now });

  /**
   * Empties every `actor` naming a closed account in one stored value. It is written only if the
   * value still exists, read just before, so one another step removed meanwhile isn't brought back.
   */
  async function scrub(key: string, closed: Set<string>) {
    const current = await store.get<unknown>(key);
    const scrubbed = current === undefined ? undefined : withoutAccounts(current, closed);
    if (scrubbed !== undefined) await store.set(key, scrubbed);
  }

  /**
   * Erases closed accounts from one board's record, its sprint log and its overview and deleted-boards rows, then
   * removes the account's marker for it, holding the board's lease so a change recorded at the
   * same time can't write them back: a change registers its accounts holding the same lease.
   * Snapshots hold configuration only, never an account.
   */
  async function scrubBoard(boardId: string, closed: Set<string>, marker: string) {
    await leases.hold(boardId, boardWait, async (deadline) => {
      const record = await store.get<BoardRecord>(boardKey(boardId));
      for (const key of [record?.recent, record?.goneKey]) {
        if (!key) continue;
        leases.inTime(deadline);
        await scrub(key, closed);
      }
      leases.inTime(deadline);
      if (record) await scrub(boardKey(boardId), closed);
      leases.inTime(deadline);
      await scrub(sprintsKey(boardId), closed);
      await store.delete(marker);
    });
  }

  /**
   * Erases a closed account from each board marked as holding it, removing each marker once its
   * board is done, so a run that stops continues next week where it stopped. The account is
   * forgotten in two steps a week apart, as a storage query can miss a marker written moments
   * before: this week's report marks it as being erased, and next week's forgets it if it finds no
   * marker. An open account is only forgotten: a marker found for it, written by a change recorded
   * since the report looked, stays, and so does the account. With `keep` the account isn't
   * forgotten this week: a row may still name it. Returns whether the deadline came first, and how
   * many boards failed.
   */
  async function erase(account: Account, closed: Set<string>, deadline: number, keep: boolean) {
    const { accountId } = account;
    let found = false;
    let skipped = false;
    let failed = 0;
    for await (const page of store.pages<Use>(usePrefix(accountId)))
      for (const { key, value } of page) {
        if (!closed.has(accountId)) return { stopped: false, failed };
        if (now() > deadline) return { stopped: true, failed };
        found = true;
        try {
          await scrubBoard(value.boardId, closed, key);
        } catch (error) {
          skipped = true;
          if (!(error instanceof BoardBusy)) failed++;
        }
      }
    if (skipped) return { stopped: false, failed };
    const current = await store.get<Account>(accountKey(accountId));
    if (!current) return { stopped: false, failed };
    if (!current.erasing || found || keep) {
      await store.set<Account>(accountKey(accountId), { ...current, erasing: now() });
      return { stopped: false, failed };
    }
    await store.delete(accountKey(accountId));
    // A change that wrote the account afresh just before this delete left a marker this finds:
    // the account is put back, so next week's report erases what it stored.
    if ((await store.list<Use>(usePrefix(accountId), 1)).length)
      await store.set<Account>(accountKey(accountId), { accountId, since: current.since });
    return { stopped: false, failed };
  }

  /**
   * Erases closed accounts from every overview and deleted-boards row, including one its record no
   * longer names (left by a change whose record write failed), holding the row's board lease.
   * Returns how many rows it couldn't erase, whether any row may still name a closed account (a
   * failed one, or one whose board was being changed) and whether the deadline came first; next
   * week's report tries again.
   */
  async function sweepRows(closed: Set<string>, deadline: number) {
    let failed = 0;
    let left = false;
    for (const prefix of [recentPrefix, gonePrefix])
      for await (const page of store.pages<Row>(prefix))
        for (const { key, value } of page) {
          if (
            typeof value?.actor !== 'string' ||
            !closed.has(value.actor) ||
            !isBoardId(value.boardId)
          )
            continue;
          if (now() > deadline) return { stopped: true, left: true, failed };
          try {
            await leases.hold(value.boardId, boardWait, async (until) => {
              leases.inTime(until);
              await scrub(key, closed);
            });
          } catch (error) {
            // A board another invocation is changing waits for next week, as in `erase`.
            left = true;
            if (!(error instanceof BoardBusy)) failed++;
          }
        }
    return { stopped: false, left, failed };
  }

  return async () => {
    const deadline = now() + eraseBudget;
    const accounts = await store.list<Account>(accountPrefix, Infinity);
    if (!accounts.length) return;
    const reported = new Set(accounts.map(({ value }) => value.accountId));
    // One request per 90 accounts, in turn: a refused request leaves its accounts for next week
    // and the others still count.
    const closed = new Set<string>();
    let failed = 0;
    for (let start = 0; start < accounts.length; start += reportBatch) {
      try {
        const updates = await privacy.reportPersonalData(
          accounts
            .slice(start, start + reportBatch)
            .map(({ value }) => ({ accountId: value.accountId, updatedAt: value.since })),
        );
        // `updated` asks for a fresh copy of personal data the app doesn't keep: only the ID.
        for (const update of updates ?? [])
          if (update.status === 'closed' && reported.has(update.accountId))
            closed.add(update.accountId);
      } catch {
        failed++;
      }
    }
    let unerased = 0;
    let stopped = false;
    // Whether a row may still name a closed account after this week's sweep.
    let rowsLeft = false;
    const each = async (list: Account[]) => {
      for (const account of list) {
        if (stopped || now() > deadline) {
          stopped = true;
          return;
        }
        // An open account that no board holds any more (its entries trimmed away or its boards
        // removed) is forgotten the same way, in two steps: it has no marker to erase.
        if (
          !closed.has(account.accountId) &&
          (await store.list<Use>(usePrefix(account.accountId), 1)).length
        )
          continue;
        let outcome;
        try {
          outcome = await erase(
            account,
            closed,
            deadline,
            rowsLeft && closed.has(account.accountId),
          );
        } catch {
          outcome = { stopped: false, failed: 1 };
        }
        unerased += outcome.failed;
        stopped = outcome.stopped;
      }
    };
    // Closed accounts first, so the checks of the open ones can't use up their time, and their
    // rows before the accounts: a closed account is forgotten only once no row can still name it.
    const all = accounts.map(({ value }) => value);
    if (closed.size) {
      const rows = await sweepRows(closed, deadline);
      unerased += rows.failed;
      stopped = rows.stopped;
      rowsLeft = rows.left;
    }
    await each(all.filter(({ accountId }) => closed.has(accountId)));
    await each(all.filter(({ accountId }) => !closed.has(accountId)));
    // The run fails, so the logs show it, after erasing what the answered requests reported closed.
    // Counts only: never an account ID.
    const problems = [
      ...(failed
        ? [`${failed} of ${Math.ceil(accounts.length / reportBatch)} requests failed`]
        : []),
      ...(unerased
        ? [`${unerased} ${unerased === 1 ? 'board or row' : 'boards or rows'} couldn't be erased`]
        : []),
      ...(stopped ? ['its time ran out before every account was checked'] : []),
    ];
    if (problems.length)
      throw new Error(
        `Personal data report: ${problems.join(' and ')}; next week's report ${unerased || stopped ? 'tries again' : 'sends them again'}.`,
      );
  };
}
