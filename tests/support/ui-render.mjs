// Shared srcplugins file, synchronized across repositories.
// Runs a UI Kit resource (src/<file>.tsx) through the real @forge/react reconciler against a fake
// host bridge, offline, so a test sees what the resource renders, sends and shows for each answer:
// - Node strips types from .ts but can't read .tsx, so a load hook transpiles .tsx with the
//   plugin's TypeScript (classic JSX: the files import React).
// - Forge bundles the resource; the bundler gives `import ForgeReconciler from '@forge/react'`
//   the package's `exports.default`. A resolve hook applies that rule to the @forge packages the
//   .tsx files import.
// - The host bridge is `globalThis.__bridge.callBridge`, which @forge/bridge captures at load:
//   `reconcile` (the rendered tree), `getContext`, `invoke`, and whatever else the UI calls
//   (close, reload, submit), recorded in `ui.host`.
// It proves the resource's own logic, not Forge's rendering, layout or accessibility, nor how the
// host drives an editor (blur, Enter, Escape): hosted journeys cover those.
import { registerHooks, createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const bundled = (name) => {
  const names = Object.keys(require(name)).filter(
    (k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== 'default',
  );
  return `data:text/javascript,${encodeURIComponent(`
    import { createRequire } from 'node:module';
    const m = createRequire(${JSON.stringify(import.meta.url)})(${JSON.stringify(name)});
    export default m && m.__esModule ? m.default : m;
    ${names.map((k) => `export const ${k} = m[${JSON.stringify(k)}];`).join('\n')}
  `)}`;
};

let session = null;
let beats = 0;
Object.assign(globalThis, { self: globalThis });
globalThis.__bridge = {
  callBridge: (cmd, data) => {
    if (!session) throw Error(`bridge call outside a session: ${cmd}`);
    beats++;
    return session.bridge(cmd, data);
  },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? '';
    if (/\.tsx(\?.*)?$/.test(parent)) {
      if (/^@forge\/(react|bridge)$/.test(specifier))
        return { url: bundled(specifier), shortCircuit: true };
      if (/^\.{1,2}\/[^.]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!/\.tsx(\?.*)?$/.test(url)) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url.replace(/\?.*$/, '')), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
      },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});

/**
 * Waits until the UI is quiet: no bridge call (render, invoke) for several timer turns in a row.
 * A fixed delay is not enough on a busy machine, where a render can span more than one turn.
 */
export const tick = async (ms = 5) => {
  for (let quiet = 0, last = beats; quiet < 4;) {
    await new Promise((r) => setTimeout(r, ms));
    await new Promise((r) => setImmediate(r));
    if (beats === last) quiet++;
    else [quiet, last] = [0, beats];
  }
};
export const ok = (value) => ({ ok: true, value });
export const refused = (error) => ({ ok: false, error });
const walk = (node, visit) => {
  if (!node) return;
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
};
let runs = 0;

/**
 * Mounts `src/<file>` (a fresh copy each time). `answer(name, payload, n)` is what the n-th invoke
 * (1-based, all names) returns: a value, a promise or a thrown error. Every call is recorded in
 * `ui.invokes`; `productContext` is what getContext returns. Any other host call (view.submit's
 * `submit`, permissions.egress's `__permission__egressGet`, …) is recorded by name in `ui.host`
 * and with its data in `ui.hostCalls`, and `host(cmd, data, n)` answers it when given.
 */
export async function mount(
  file,
  { answer, host, productContext = { locale: 'en_GB', timezone: 'UTC' } },
) {
  const ui = { doc: null, invokes: [], host: [], hostCalls: [] };
  ui.bridge = async (cmd, data) => {
    if (cmd === 'reconcile') {
      ui.doc = data.forgeDoc;
      return undefined;
    }
    if (cmd === 'getContext') return structuredClone(productContext);
    if (cmd === 'invoke') {
      ui.invokes.push({ name: data.functionKey, payload: data.payload });
      return answer(data.functionKey, data.payload, ui.invokes.length);
    }
    if (cmd === 'on') return { unsubscribe: () => undefined };
    ui.host.push(cmd);
    ui.hostCalls.push({ cmd, data: structuredClone(data) });
    return host ? host(cmd, data, ui.hostCalls.length) : undefined;
  };
  session = ui;
  await import(`${new URL(`../../src/${file}`, import.meta.url).href}?run=${++runs}`);
  await tick();

  ui.all = (type, root = ui.doc) => {
    const found = [];
    walk(root, (node) => node.type === type && found.push(node));
    return found;
  };
  ui.textOf = (node) => {
    let text = '';
    walk(node, (x) => x.type === 'String' && (text += x.props.text));
    return text;
  };
  /** All visible text, joined. */
  ui.text = () => ui.textOf(ui.doc);
  ui.buttons = (root = ui.doc) => {
    const found = [];
    walk(
      root,
      (node) =>
        (node.type === 'Button' || node.type === 'LoadingButton') &&
        found.push({
          label: ui.textOf(node),
          disabled: Boolean(node.props.isDisabled),
          loading: Boolean(node.props.isLoading),
          node,
        }),
    );
    return found;
  };
  ui.labels = (root) => ui.buttons(root).map((b) => b.label);
  ui.button = (label, root) => {
    const button = ui.buttons(root).find((b) => b.label === label);
    if (!button) throw Error(`No button "${label}"; there are: ${ui.labels(root).join(', ')}`);
    return button;
  };
  /** Clicks as a browser does: the handler runs whatever the host's disabled state. */
  ui.press = async (label, root) => {
    ui.button(label, root).node.props.onClick();
    await tick();
  };
  /** Two clicks before the UI has rendered again, then one on the re-rendered button. */
  ui.pressTwice = async (label, root) => {
    const { node } = ui.button(label, root);
    node.props.onClick();
    node.props.onClick();
    await tick();
    ui.buttons(root)
      .find((b) => b.label === label)
      ?.node.props.onClick();
    await tick();
  };
  /** Types into the field whose id is `id` (UI Kit may prefix ids) through its onChange. */
  ui.type = async (id, value) => {
    const fields = [];
    walk(ui.doc, (node) => typeof node.props?.onChange === 'function' && fields.push(node));
    const field = fields.find((f) => f.props.id === id || String(f.props.id).endsWith(`-${id}`));
    if (!field) throw Error(`No field ${id}`);
    field.props.onChange({ target: { value } });
    await tick();
  };
  ui.messages = () =>
    ui.all('SectionMessage').map((m) => ({
      appearance: m.props.appearance,
      title: m.props.title ?? null,
      text: ui.textOf(m),
    }));
  ui.spinner = () => ui.all('Spinner')[0]?.props.label ?? null;
  ui.count = (name) => ui.invokes.filter((i) => i.name === name).length;
  return ui;
}

/** A promise the test settles by hand, for answers that arrive late or out of order. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
