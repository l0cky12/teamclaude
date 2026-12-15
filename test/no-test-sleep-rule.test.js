// The local/no-test-sleep rule (scripts/eslint-rules/no-test-sleep.js): which
// waits it flags and which timers it leaves alone. A rule that silently stops
// matching would let new sleeps through while `npm run lint` stays green.

import { describe, it } from 'node:test';
import { RuleTester } from 'eslint';
import { noTestSleep } from '../scripts/eslint-rules/no-test-sleep.js';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'module' } });
const sleep = [{ messageId: 'sleep' }];

tester.run('no-test-sleep', noTestSleep, {
  valid: [
    // A mock stream that paces its chunks: the timer does work, then resolves.
    'new Promise((resolve) => setTimeout(() => { enqueue(); resolve(); }, 100));',
    // A timer that is not the whole executor.
    'new Promise((resolve) => { const t = setTimeout(resolve, 10); t.unref(); });',
    // Yielding a tick is not a clock wait.
    'await new Promise(setImmediate);',
    'await new Promise((r) => setImmediate(r));',
    // A timer outside a Promise executor.
    'setTimeout(() => {}, 10);',
    // The timer calls something other than the resolver.
    'new Promise((resolve) => setTimeout(() => other(), 10));',
    // setTimeout from timers/promises imported but never called.
    "import { setTimeout as delay } from 'node:timers/promises'; export { delay };",
    // A local function named like the import is not the import.
    'const delay = (fn) => fn(); delay(() => {});',
  ],
  invalid: [
    { code: 'await new Promise(r => setTimeout(r, 50));', errors: sleep },
    { code: 'await new Promise((resolve) => setTimeout(resolve, 50));', errors: sleep },
    { code: 'await new Promise(function (r) { setTimeout(r, 50); });', errors: sleep },
    { code: 'await new Promise((r) => { setTimeout(r, 50); });', errors: sleep },
    { code: 'await new Promise((r) => { return setTimeout(r, 50); });', errors: sleep },
    { code: "await new Promise((r) => setTimeout(() => r('late'), 50));", errors: sleep },
    { code: 'await new Promise((r) => setTimeout(() => { r(); }, 50));', errors: sleep },
    { code: 'await new Promise((r) => setTimeout(() => { return r(); }, 50));', errors: sleep },
    { code: 'await new Promise((r) => setTimeout(function () { r(); }, 50));', errors: sleep },
    { code: "import { setTimeout as delay } from 'node:timers/promises'; await delay(50);", errors: sleep },
    { code: "import { setTimeout } from 'timers/promises'; await setTimeout(50);", errors: sleep },
    {
      code: "import { setTimeout as delay } from 'node:timers/promises'; await delay(5); await delay(10, 'x');",
      errors: [...sleep, ...sleep],
    },
  ],
});
