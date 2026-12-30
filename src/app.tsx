import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Label,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
  User,
  useProductContext,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { PublicResponseError, isRecord } from './shared/response.mjs';
import {
  readHistory,
  readOverview,
  type DeletedRow,
  type HistoryEntry,
  type OverviewRow,
} from './client';
import {
  changedColumns,
  describe,
  eventText,
  type Column,
  type Location,
  type ShownState,
} from './board';
import { describeSprint, type SprintEntry } from './sprints';

// Dates follow the viewer's Jira language and time zone, set once the product context loads.
// Change times show seconds, so quick edits in a row can be told apart.
let dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
let dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
// A sprint's start and end dates, to the minute as Jira sets them.
let sprintFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function setJiraDates(locale: unknown, timeZone: unknown) {
  const language = typeof locale === 'string' && locale ? locale.replace(/_/g, '-') : undefined;
  const zone = typeof timeZone === 'string' && timeZone ? { timeZone } : {};
  // A language the browser doesn't know keeps the viewer's time zone, and a zone it doesn't know
  // their language; with neither, the browser's stay.
  for (const [spoken, place] of [
    [language, zone],
    [undefined, zone],
    [language, {}],
  ] as const)
    try {
      const formats = [
        new Intl.DateTimeFormat(spoken, { dateStyle: 'medium', timeStyle: 'medium', ...place }),
        new Intl.DateTimeFormat(spoken, { dateStyle: 'medium', ...place }),
        new Intl.DateTimeFormat(spoken, { dateStyle: 'medium', timeStyle: 'short', ...place }),
      ] as const;
      [dateFormat, dayFormat, sprintFormat] = formats;
      return;
    } catch {
      // Tried without the part the browser refused.
    }
}
const when = (at: number) => dateFormat.format(new Date(at));
// The cleanup runs daily, so its dates have no time.
const day = (at: number) => dayFormat.format(new Date(at));
const sprintDay = (at: number) => sprintFormat.format(new Date(at));

const loadFailed = 'Board History couldn’t load. Try again.';
const failure = (error: unknown) =>
  error instanceof PublicResponseError ? error.message : loadFailed;

// Why a history can start late or miss changes: shown wherever it begins.
const gapNote =
  'Changes from before the app was installed, or made while the site had no active subscription, aren’t recorded.';

const typeLabels: Record<string, string> = {
  scrum: 'Scrum',
  kanban: 'Kanban',
  simple: 'Team-managed',
};
const typeOf = (type: string) => typeLabels[type] ?? type;
const spaceOf = (location: Location | null) =>
  !location
    ? ''
    : location.kind === 'user'
      ? 'A person’s own location'
      : location.kind === 'hidden'
        ? 'A space you can’t open'
        : location.name || location.key;

const tabPanel = xcss({ width: '100%', paddingBlockStart: 'space.200' });
const card = xcss({
  padding: 'space.200',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});
// The two sides of a comparison sit side by side and wrap under each other when space is narrow.
const side = xcss({ flexGrow: '1', width: '22rem', maxWidth: '100%', minWidth: '0' });
const changed = xcss({
  padding: 'space.100',
  borderRadius: 'radius.small',
  backgroundColor: 'color.background.accent.yellow.subtlest',
});
const plain = xcss({ padding: 'space.100' });

/** Loads a resolver value on mount and when `reload` is called. */
function useLoad<T>(load: () => Promise<T>, key: string) {
  const [state, setState] = useState<{ value?: T; error?: string; loading: boolean }>({
    loading: true,
  });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    setState((previous) => ({ ...previous, loading: true }));
    load().then(
      (value) => current && setState({ value, loading: false }),
      // The last loaded value stays on screen under the error.
      (error: unknown) =>
        current && setState((previous) => ({ ...previous, error: failure(error), loading: false })),
    );
    return () => {
      current = false;
    };
    // `load` is rebuilt each render; `key` and `round` say when to load again.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reloads only on key or round
  }, [key, round]);
  return { ...state, reload: () => setRound((value) => value + 1) };
}

/** A recorded account; one Jira didn't send, or erased for a closed account, is not reported. */
function Person({ accountId }: { accountId: string }) {
  return accountId ? <User accountId={accountId} /> : <Text>Not reported by Jira</Text>;
}

/** Loads again; it stays on screen while loading, so keyboard focus stays on it. */
function Retry({ loading, onRetry }: { loading: boolean; onRetry: () => void }) {
  return (
    <Box>
      <LoadingButton isLoading={loading} onClick={onRetry}>
        Try again
      </LoadingButton>
    </Box>
  );
}

/** A failed load, with a way to load again; any earlier answer stays on screen below it. */
function LoadError({
  message,
  loading,
  onRetry,
}: {
  message: string | undefined;
  loading: boolean;
  onRetry: () => void;
}) {
  return (
    <SectionMessage appearance="error">
      <Stack space="space.100">
        <Text>{message ?? loadFailed}</Text>
        <Retry loading={loading} onRetry={onRetry} />
      </Stack>
    </SectionMessage>
  );
}

const wipText = ({ min, max }: { min?: number; max?: number }) =>
  [min === undefined ? '' : `Min ${min}`, max === undefined ? '' : `Max ${max}`]
    .filter(Boolean)
    .join(' · ');

/** One side of a columns comparison, with the columns that differ from the other side marked. */
function ColumnsSide({
  label,
  columns,
  other,
  status,
}: {
  label: string;
  columns: Column[];
  other: Column[];
  status: (id: string) => string;
}) {
  const marked = changedColumns(columns, other);
  return (
    <Box xcss={side}>
      <Stack space="space.100">
        <Heading size="xsmall">{label}</Heading>
        {columns.length ? (
          columns.map((column, index) => {
            const differs = marked[index];
            const limits = wipText(column);
            return (
              <Box key={`${index}-${column.name}`} xcss={differs ? changed : plain}>
                <Stack space="space.050">
                  <Text weight="bold">
                    {column.name}
                    {differs ? ' (changed)' : ''}
                  </Text>
                  {limits && <Text>WIP limit: {limits}</Text>}
                  <Text>
                    {column.statuses.length
                      ? column.statuses.map(status).join(', ')
                      : 'No statuses'}
                  </Text>
                </Stack>
              </Box>
            );
          })
        ) : (
          <Text>No columns</Text>
        )}
      </Stack>
    </Box>
  );
}

function CompareColumns({
  columns,
  status,
}: {
  columns: { before: Column[]; after: Column[] };
  status: (id: string) => string;
}) {
  return (
    <Inline space="space.200" shouldWrap>
      <ColumnsSide label="Before" columns={columns.before} other={columns.after} status={status} />
      <ColumnsSide label="After" columns={columns.after} other={columns.before} status={status} />
    </Inline>
  );
}

const constraintLabels: Record<string, string> = {
  none: 'None',
  issueCount: 'Work item count',
  issueCountExclSubs: 'Work item count, excluding subtasks',
};

/** A board's whole recorded configuration at one point. */
const unreadable = 'Not readable by the app';

function Configuration({ state, status }: { state: ShownState; status: (id: string) => string }) {
  // Every board the app can read has a filter: without one, only the name and type are known.
  const readable = Boolean(state.filterId);
  const facts: [string, string][] = [
    ['Name', state.name],
    ['Type', typeOf(state.type)],
    ['Location', readable ? spaceOf(state.location) || 'Unknown' : unreadable],
    ['Board filter', readable ? `Filter ${state.filterId}` : unreadable],
    [
      'Filter query',
      state.query === null ? 'Hidden: you can’t open this filter' : state.query || unreadable,
    ],
    ...(state.subQuery ? ([['Kanban sub-filter', state.subQuery]] as [string, string][]) : []),
    [
      'Column constraint',
      readable ? (constraintLabels[state.constraint] ?? (state.constraint || 'None')) : unreadable,
    ],
    ...(state.estimation ? ([['Estimation', state.estimation]] as [string, string][]) : []),
  ];
  return (
    <Stack space="space.150">
      <Stack space="space.050">
        {facts.map(([label, value]) => (
          <Text key={label}>
            {label}: {value}
          </Text>
        ))}
      </Stack>
      {readable ? (
        <ColumnsSide
          label="Columns"
          columns={state.columns}
          other={state.columns}
          status={status}
        />
      ) : (
        <Text>Columns: {unreadable}</Text>
      )}
    </Stack>
  );
}

const startText = (entry: HistoryEntry) =>
  entry.kind === 'earlier'
    ? 'Starting point: older changes aren’t kept'
    : entry.kind === 'baseline'
      ? 'Starting point when the app was installed'
      : 'Starting point: the first configuration the app recorded';

function EntryCard({ entry, status }: { entry: HistoryEntry; status: (id: string) => string }) {
  const [open, setOpen] = useState(false);
  const lines = entry.start
    ? [startText(entry)]
    : entry.changes.length
      ? entry.changes.map((change) => describe(change, (id) => `“${status(id)}”`))
      : [eventText[entry.kind as keyof typeof eventText] ?? 'Changed'];
  const detail = entry.columns
    ? 'Compare columns'
    : entry.configuration
      ? 'Show configuration'
      : '';
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text weight="bold">{when(entry.at)}</Text>
          {entry.start ? <Lozenge>Starting point</Lozenge> : <Person accountId={entry.actor} />}
        </Inline>
        <Stack space="space.050">
          {lines.map((line, index) => (
            <Text key={index}>{line}</Text>
          ))}
        </Stack>
        {detail && (
          <Box>
            <Button appearance="subtle" onClick={() => setOpen(!open)}>
              {open ? `Hide ${detail.split(' ')[1]}` : detail}
            </Button>
          </Box>
        )}
        {open && entry.columns && <CompareColumns columns={entry.columns} status={status} />}
        {open && !entry.columns && entry.configuration && (
          <Configuration state={entry.configuration} status={status} />
        )}
      </Stack>
    </Box>
  );
}

function SprintCard({ entry }: { entry: SprintEntry }) {
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text weight="bold">{when(entry.at)}</Text>
          <Person accountId={entry.actor} />
        </Inline>
        <Text weight="medium">{`Sprint "${entry.name}"`}</Text>
        <Stack space="space.050">
          {describeSprint(entry, sprintDay).map((line, index) => (
            <Text key={index}>{line}</Text>
          ))}
        </Stack>
      </Stack>
    </Box>
  );
}

/** Why a board shows no sprint changes: sprints are recorded only for a board with a history. */
function noSprints(state: string, started: boolean) {
  if (state === 'deleted')
    return {
      header: 'No sprint changes recorded',
      description: 'None were recorded on this board before it was deleted.',
    };
  if (state !== 'active')
    return {
      header: 'No sprint changes recorded',
      description: 'None were recorded on this board before its space was moved to the trash.',
    };
  if (!started)
    return {
      header: 'No sprint changes recorded yet',
      description:
        'The app records this board’s sprints once its history has started: the next time its configuration changes.',
    };
  return {
    header: 'No sprint changes recorded yet',
    description:
      'Sprints created, started, completed or deleted on this board, and changes to their names, goals and dates, appear here.',
  };
}

function Sprints({
  sprints,
  trimmed,
  state,
  started,
}: {
  sprints: SprintEntry[];
  trimmed: boolean;
  state: string;
  started: boolean;
}) {
  return (
    <Stack space="space.200">
      {trimmed && (
        <SectionMessage appearance="information">
          <Text>Older sprint changes aren’t kept.</Text>
        </SectionMessage>
      )}
      {sprints.length ? (
        sprints.map((entry) => <SprintCard key={entry.id} entry={entry} />)
      ) : (
        <EmptyState {...noSprints(state, started)} />
      )}
    </Stack>
  );
}

function BoardHistory({ boardId, onBack }: { boardId: string; onBack?: () => void }) {
  const history = useLoad(
    async () => readHistory(await invoke<unknown>('history', { boardId })),
    boardId,
  );
  const [section, setSection] = useState(0);
  // Opened from the overview, focus moves to Back, the first control of the new screen.
  const back = onBack && (
    <Box>
      <Button appearance="subtle" autoFocus onClick={onBack}>
        Back to boards
      </Button>
    </Box>
  );
  if (!history.value && !history.error)
    return (
      <Stack space="space.200">
        {back}
        <Spinner label="Loading board history" />
      </Stack>
    );
  if (!history.value)
    return (
      <Stack space="space.200">
        {back}
        <LoadError message={history.error} loading={history.loading} onRetry={history.reload} />
      </Stack>
    );
  const {
    board,
    state,
    gone,
    expires,
    trimmed,
    count,
    entries,
    sprints,
    sprintsTrimmed,
    statusNames,
  } = history.value;
  const status = (id: string) => statusNames[id] ?? `Status ${id}`;
  const facts = [typeOf(board.type), spaceOf(board.location)].filter(Boolean).join(' · ');
  // Scrum and team-managed boards have sprints; any other board shows the ones it has recorded.
  const hasSprints = sprints.length > 0 || board.type === 'scrum' || board.type === 'simple';
  const changes = (
    <Stack space="space.200">
      {trimmed && (
        <SectionMessage appearance="information">
          <Text>Older changes aren’t kept.</Text>
        </SectionMessage>
      )}
      {entries.length ? (
        entries.map((entry) => <EntryCard key={entry.id} entry={entry} status={status} />)
      ) : (
        <EmptyState
          header="No changes recorded yet"
          description="The app starts this board’s history the next time its configuration changes."
        />
      )}
    </Stack>
  );
  return (
    <Stack space="space.200">
      {back}
      {history.error && (
        <LoadError message={history.error} loading={history.loading} onRetry={history.reload} />
      )}
      <Stack space="space.050">
        <Heading size="medium">{board.name}</Heading>
        <Text>
          {facts}
          {facts ? ' · ' : ''}
          {count === 1 ? '1 recorded change' : `${count} recorded changes`}
        </Text>
      </Stack>
      {state !== 'active' && gone && (
        <SectionMessage appearance="warning">
          <Text>
            {state === 'deleted'
              ? `This board was deleted on ${when(gone.at)}. Only Jira administrators see its history${expires ? `, which is removed on ${day(expires)}` : ''}.`
              : `This board’s space was moved to the trash on ${when(gone.at)}. Only Jira administrators see its history while the space is in the trash.`}
          </Text>
        </SectionMessage>
      )}
      {hasSprints ? (
        <Tabs id="board-history-sections" selected={section} onChange={setSection}>
          <TabList>
            <Tab>{`Board changes (${count})`}</Tab>
            <Tab>{`Sprints (${sprints.length}${sprintsTrimmed ? '+' : ''})`}</Tab>
          </TabList>
          <TabPanel>
            <Box xcss={tabPanel}>{changes}</Box>
          </TabPanel>
          <TabPanel>
            <Box xcss={tabPanel}>
              <Sprints
                sprints={sprints}
                trimmed={sprintsTrimmed}
                state={state}
                started={entries.length > 0}
              />
            </Box>
          </TabPanel>
        </Tabs>
      ) : (
        changes
      )}
      <Text>{gapNote}</Text>
    </Stack>
  );
}

/** A table's page, kept while a board's history is open. */
interface Paging {
  page: number;
  onPage: (page: number) => void;
}

function BoardList({
  boards,
  partial,
  unchecked,
  term,
  paging,
  onOpen,
}: {
  boards: OverviewRow[];
  partial: boolean;
  unchecked: boolean;
  term: string;
  paging: Paging;
  onOpen: (boardId: string) => void;
}) {
  // With boards Jira didn't answer for, an empty list says nothing: the warning above stands alone.
  if (!boards.length && unchecked) return null;
  // The app stopped looking before it reached a board the viewer can open: it may have some.
  if (!boards.length && partial)
    return (
      <SectionMessage appearance="warning">
        <Text>
          Board History ran out of time before it found a board you can open among the most recently
          changed. Open a board’s history from Board history in its ••• menu.
        </Text>
      </SectionMessage>
    );
  if (!boards.length)
    return (
      <EmptyState
        header="No board changes recorded yet"
        description={`When someone changes a board you can see, it appears here. A board with no changes shows its starting point from its own ••• menu. ${gapNote}`}
      />
    );
  const shown = boards.filter((row) => row.name.toLowerCase().includes(term));
  return (
    <Stack space="space.200">
      <Text>Boards you can see with changes recorded since the app was installed.</Text>
      {partial && (
        <SectionMessage appearance="warning">
          <Text>
            Showing only the most recently changed boards you can open. Open any other from Board
            history in its board’s ••• menu.
          </Text>
        </SectionMessage>
      )}
      <DynamicTable
        label="Boards with recorded changes, most recently changed first"
        head={{
          cells: [
            { key: 'name', content: 'Board' },
            { key: 'space', content: 'Space' },
            { key: 'type', content: 'Type' },
            { key: 'at', content: 'Last changed' },
            { key: 'actor', content: 'Changed by' },
          ],
        }}
        rows={shown.map((row) => ({
          key: row.boardId,
          cells: [
            {
              key: 'name',
              content: (
                <Button appearance="subtle" onClick={() => onOpen(row.boardId)}>
                  {row.name}
                </Button>
              ),
            },
            { key: 'space', content: spaceOf(row.location) },
            { key: 'type', content: typeOf(row.type) },
            { key: 'at', content: when(row.at) },
            { key: 'actor', content: <Person accountId={row.actor} /> },
          ],
        }))}
        rowsPerPage={25}
        page={paging.page}
        onSetPage={paging.onPage}
        emptyView={<Text>No board matches that name.</Text>}
      />
    </Stack>
  );
}

function DeletedList({
  deleted,
  partial,
  term,
  paging,
  onOpen,
}: {
  deleted: DeletedRow[];
  partial: boolean;
  term: string;
  paging: Paging;
  onOpen: (boardId: string) => void;
}) {
  const shown = deleted.filter((row) => row.name.toLowerCase().includes(term));
  return (
    <Stack space="space.200">
      <Text>
        Boards that were deleted, or whose space is in the trash. Only Jira administrators see this.
        History is kept for 90 days after a board is deleted.
      </Text>
      {partial && (
        <SectionMessage appearance="warning">
          <Text>Showing the 1,000 most recently deleted boards.</Text>
        </SectionMessage>
      )}
      <DynamicTable
        label="Deleted boards, most recently deleted first"
        head={{
          cells: [
            { key: 'name', content: 'Board' },
            { key: 'space', content: 'Space' },
            { key: 'at', content: 'Deleted' },
            { key: 'actor', content: 'Deleted by' },
            { key: 'state', content: 'State' },
          ],
        }}
        rows={shown.map((row) => ({
          key: row.boardId,
          cells: [
            {
              key: 'name',
              content: (
                <Button appearance="subtle" onClick={() => onOpen(row.boardId)}>
                  {row.name}
                </Button>
              ),
            },
            { key: 'space', content: spaceOf(row.location) },
            { key: 'at', content: when(row.at) },
            { key: 'actor', content: <Person accountId={row.actor} /> },
            { key: 'state', content: row.state === 'deleted' ? 'Deleted' : 'Space in trash' },
          ],
        }))}
        rowsPerPage={25}
        page={paging.page}
        onSetPage={paging.onPage}
        emptyView={
          <Text>
            {deleted.length ? 'No deleted board matches that name.' : 'No deleted boards.'}
          </Text>
        }
      />
    </Stack>
  );
}

/** What the overview keeps while a board's history is open: its tab, search and table pages. */
interface OverviewView {
  tab: number;
  search: string;
  page: number;
  deletedPage: number;
  /** Back from a board: focus returns to the search field. */
  returned: boolean;
}

function Overview({
  overview,
  view,
  onView,
  onOpen,
}: {
  overview: ReturnType<typeof useLoad<ReturnType<typeof readOverview>>>;
  view: OverviewView;
  onView: (change: Partial<OverviewView>) => void;
  onOpen: (boardId: string) => void;
}) {
  if (!overview.value && !overview.error) return <Spinner label="Loading boards" />;
  if (!overview.value)
    return (
      <LoadError message={overview.error} loading={overview.loading} onRetry={overview.reload} />
    );
  const { admin, boards, partial, unchecked, deleted, deletedPartial } = overview.value;
  const term = view.search.trim().toLowerCase();
  const tab = view.tab;
  const onTab = (next: number) => onView({ tab: next });
  const list = (
    <BoardList
      boards={boards}
      partial={partial}
      unchecked={unchecked}
      term={term}
      paging={{ page: view.page, onPage: (page) => onView({ page }) }}
      onOpen={onOpen}
    />
  );
  return (
    <Stack space="space.200">
      {overview.error && (
        <LoadError message={overview.error} loading={overview.loading} onRetry={overview.reload} />
      )}
      {unchecked && !overview.error && (
        <SectionMessage appearance="warning">
          <Stack space="space.100">
            <Text>Jira didn't answer for some boards, so they aren't shown.</Text>
            <Retry loading={overview.loading} onRetry={overview.reload} />
          </Stack>
        </SectionMessage>
      )}
      <Stack space="space.050">
        <Label labelFor="board-search">Search boards</Label>
        {/*
          No `value`: UI Kit puts a field with one back to its last rendered text after each key,
          until the next render crosses the bridge, so a key pressed meanwhile would lose letters.
          `defaultValue` is only the text a new field starts with, as after Back.
        */}
        <Textfield
          id="board-search"
          defaultValue={view.search}
          autoFocus={view.returned}
          onChange={(event) => onView({ search: event.target.value, page: 1, deletedPage: 1 })}
        />
      </Stack>
      {admin ? (
        <Tabs id="board-history-tabs" selected={tab} onChange={onTab}>
          <TabList>
            <Tab>Boards</Tab>
            <Tab>{`Deleted boards (${deleted.length}${deletedPartial ? '+' : ''})`}</Tab>
          </TabList>
          <TabPanel>
            <Box xcss={tabPanel}>{list}</Box>
          </TabPanel>
          <TabPanel>
            <Box xcss={tabPanel}>
              <DeletedList
                deleted={deleted}
                partial={deletedPartial}
                term={term}
                paging={{
                  page: view.deletedPage,
                  onPage: (deletedPage) => onView({ deletedPage }),
                }}
                onOpen={onOpen}
              />
            </Box>
          </TabPanel>
        </Tabs>
      ) : (
        list
      )}
    </Stack>
  );
}

function GlobalPage() {
  const [open, setOpen] = useState<string>();
  // The overview loads once here and stays loaded, with its view, while a board's history is open:
  // Back shows it again without asking Jira about every board again.
  const overview = useLoad(async () => readOverview(await invoke<unknown>('overview')), 'overview');
  const [view, setView] = useState<OverviewView>({
    tab: 0,
    search: '',
    page: 1,
    deletedPage: 1,
    returned: false,
  });
  const onView = (change: Partial<OverviewView>) =>
    setView((previous) => ({ ...previous, ...change }));
  const back = () => {
    onView({ returned: true });
    setOpen(undefined);
  };
  return open ? (
    <BoardHistory key={open} boardId={open} onBack={back} />
  ) : (
    <Overview overview={overview} view={view} onView={onView} onOpen={setOpen} />
  );
}

/** The board ID Jira gives the board menu, as a number or a string. */
const boardIdOf = (extension: Record<string, unknown>) => {
  const board = isRecord(extension.board) ? extension.board : undefined;
  const id = typeof board?.id === 'number' ? String(board.id) : board?.id;
  return typeof id === 'string' && /^[1-9]\d{0,17}$/.test(id) ? id : undefined;
};

function App() {
  const context = useProductContext();
  if (!context) return <Spinner label="Loading" />;
  setJiraDates(context.locale, context.timezone);
  const extension: unknown = context.extension;
  if (isRecord(extension) && extension.type === 'jira:boardAction') {
    const boardId = boardIdOf(extension);
    return boardId ? (
      <BoardHistory boardId={boardId} />
    ) : (
      <SectionMessage appearance="information">
        <Text>Open a board in Jira to see its history.</Text>
      </SectionMessage>
    );
  }
  return <GlobalPage />;
}
ForgeReconciler.render(<App />);
