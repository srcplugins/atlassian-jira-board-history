// Forge's bundler gives `import Resolver from '@forge/resolver'` the CommonJS
// module's `default`; Node's own ESM loader gives the whole module. This re-exports the class.
import pkg from '@forge/resolver';
/** @type {any} Node's view of the CommonJS module. */
const loaded = pkg;
export default loaded.default ?? loaded;
