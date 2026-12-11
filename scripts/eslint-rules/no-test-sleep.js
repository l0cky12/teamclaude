// An ESLint rule that flags fixed-time waits in tests.
//
// test/README.md and AGENTS.md say "assert the mechanism, not the clock". A
// test that sleeps for N ms and then checks passes on a fast machine and
// flakes on a loaded CI runner. The rule catches the two spellings the suite
// uses: `new Promise(r => setTimeout(r, N))`, and calls to `setTimeout`
// imported from `node:timers/promises`. The existing sleeps are held in
// eslint-suppressions.json, so only new ones fail `npm run lint`.

const MESSAGE =
  'Do not sleep in a test: a fixed wait passes on a fast machine and flakes on a slow one. ' +
  'Wait for the real event instead: await the promise the code under test returns, ' +
  "an 'end', 'close' or 'listening' event with events.once(), or the server's ready " +
  'signal: spawnServer() and waitForStatus(port, predicate) in test-helpers/spawn-server.js. ' +
  'See test/README.md.';

/**
 * The executor `fn` when it is the one passed to `new Promise(...)`, else null.
 * @param {any} fn
 */
function promiseExecutor(fn) {
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return null;
  const p = fn.parent;
  return p && p.type === 'NewExpression' && p.callee.type === 'Identifier' &&
    p.callee.name === 'Promise' && p.arguments[0] === fn ? fn : null;
}

/**
 * The single expression a function body consists of: `x => e`,
 * `x => { e; }` or `x => { return e; }`. Null for anything longer.
 * @param {any} fn
 */
function onlyExpression(fn) {
  if (fn.body.type !== 'BlockStatement') return fn.body;
  const [only, ...rest] = fn.body.body;
  if (!only || rest.length) return null;
  if (only.type === 'ExpressionStatement') return only.expression;
  if (only.type === 'ReturnStatement') return only.argument;
  return null;
}

/**
 * True for a timer whose only job is to resolve the promise around it:
 * `new Promise(r => setTimeout(r, N))` or `setTimeout(() => r(v), N)`. A
 * timer that does work first (a mock stream pacing its chunks) is left alone.
 * @param {any} call the `setTimeout(...)` CallExpression
 */
function isSleep(call) {
  const statement = call.parent.type === 'ExpressionStatement' || call.parent.type === 'ReturnStatement';
  const node = statement ? call.parent.parent.parent : call.parent;
  const executor = node && promiseExecutor(node);
  if (!executor || onlyExpression(executor) !== call) return false;
  const resolve = executor.params[0];
  if (!resolve || resolve.type !== 'Identifier') return false;
  const isResolve = (/** @type {any} */ n) => n && n.type === 'Identifier' && n.name === resolve.name;
  const cb = call.arguments[0];
  if (isResolve(cb)) return true;
  if (!cb || (cb.type !== 'ArrowFunctionExpression' && cb.type !== 'FunctionExpression')) return false;
  const body = onlyExpression(cb);
  return Boolean(body && body.type === 'CallExpression' && isResolve(body.callee));
}

/** @type {import('eslint').Rule.RuleModule} */
export const noTestSleep = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow fixed-time sleeps in tests' },
    schema: [],
    messages: { sleep: MESSAGE },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'setTimeout' && isSleep(node)) {
          context.report({ node, messageId: 'sleep' });
        }
      },
      ImportDeclaration(node) {
        if (!/^(node:)?timers\/promises$/.test(String(node.source.value))) return;
        for (const spec of node.specifiers) {
          if (spec.type !== 'ImportSpecifier' || spec.imported.type !== 'Identifier' || spec.imported.name !== 'setTimeout') continue;
          for (const variable of context.sourceCode.getDeclaredVariables(spec)) {
            for (const ref of variable.references) {
              const id = ref.identifier;
              if (id.parent.type === 'CallExpression' && id.parent.callee === id) {
                context.report({ node: id.parent, messageId: 'sleep' });
              }
            }
          }
        }
      },
    };
  },
};
