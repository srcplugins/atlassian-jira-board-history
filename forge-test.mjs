// Hosted acceptance for Board History (`npx forge-test suite <name> [--only a,b]`): delivery to
// the Forge development environment, then the journeys in a fixed order. A failed delivery step
// stops it; a failed journey is cleaned up and the suite moves on, unless that cleanup refuses.
// Journeys journal their saved filters, boards and sprints themselves
// (tests/hosted/support/boards.mjs),
// so their cleanup recovers those journals.

/** The guarded Forge CLI wrapper (only development without the owner's opt-in). */
export const forge = ['node', 'config/forge.mjs'];
/**
 * What the hosted runs change, so other apps' runs can share the site: this app's installation
 * and the boards its journeys create and journal, each on a marked saved filter of its own that no
 * other app's journey reads. Nothing site-wide.
 */
// The journeys create filters for their boards, so they also take filters from other apps' runs.
export const leaseUses = ['app:board-history', 'jira:boards', 'jira:filters'];

const step = (name, command, env = {}, more = {}) => ({ name, command, env, ...more });
const prerequisite = (name, command) => step(name, command, {}, { prerequisite: true });
const forgeTest = (...args) => ['npx', 'forge-test', ...args];

const doctor = prerequisite('Jira credentials', forgeTest('doctor'));
const deploy = prerequisite('Deploy to development', [
  ...forge,
  'deploy',
  '-e',
  'development',
  '--non-interactive',
]);
const install = prerequisite('Install or upgrade on the primary site', forgeTest('install'));
// After a failed lane, every unresolved board journal is recovered.
const journeys = step(
  'Feature journeys with the pinned identity sessions',
  forgeTest('lane', 'features'),
  {},
  { cleanup: ['node', 'tests/hosted/recover-boards.mjs', 'settle'] },
);
const rovo = step(
  'Rovo runner',
  ['node', 'tests/hosted/verify-rovo.mjs', 'run'],
  { BH_ROVO_TESTS: '1' },
  { cleanup: ['node', 'tests/hosted/verify-rovo.mjs', 'cleanup'] },
);

export const suites = {
  features: [doctor, deploy, install, journeys],
  full: [doctor, deploy, install, journeys, rovo],
  // Publish deploys its tagged build to development itself, then runs this.
  release: [doctor, install, journeys, rovo],
};
