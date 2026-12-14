import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { ACP_AUTH_REQUIRED, ACP_PROTOCOL_VERSION, agentEnvironment, maskAgentText, probeAcpAgent } from '../src/acp-client.js';
import { fakeAcpCommand } from '../test-helpers/fake-acp-agent.js';

// Every test here starts the fake agent (test-helpers/fake-acp-agent.js): a
// real child process speaking the protocol on stdio. No real agent runs.

/**
 * A spawn that records each child and the options it was started with.
 * @param {(child: import('node:child_process').ChildProcess) => void} [onSpawn]
 */
function recordingSpawn(onSpawn) {
  /** @type {Array<{ child: import('node:child_process').ChildProcess, command: string, args: readonly string[], options: Record<string, any> }>} */
  const started = [];
  const spawnProcess = /** @type {typeof spawn} */ (/** @type {unknown} */ ((/** @type {string} */ command, /** @type {readonly string[]} */ args, /** @type {Record<string, any>} */ options) => {
    const child = spawn(command, args, options);
    started.push({ child, command, args, options });
    if (onSpawn) child.once('spawn', () => onSpawn(child));
    return child;
  }));
  return { started, spawnProcess };
}

/** Whether a process id still names a running process. */
function alive(/** @type {number} */ pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('the protocol constants are the ones ACP names', () => {
  assert.equal(ACP_PROTOCOL_VERSION, 1);
  assert.equal(ACP_AUTH_REQUIRED, -32000);
});

test('a signed-in agent answers with its name, version and sign-in methods', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const result = await probeAcpAgent({ command: fakeAcpCommand('signed-in'), spawnProcess });
  assert.equal(result.ok, true);
  assert.equal(result.failure, null);
  assert.deepEqual(result.agent, { name: 'fake-agent', title: 'Fake Agent', version: '1.2.3' });
  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.authMethods, [{ id: 'login', name: 'Sign in with Fake', description: 'Opens the fake sign-in', type: 'agent' }]);
  assert.equal(result.signedIn, true);
  assert.equal(result.authenticated, null, 'no sign-in was asked for');

  assert.equal(started.length, 1);
  assert.equal(started[0].options.shell, false, 'never through a shell');
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false, 'the agent is stopped when the check ends');
  assert.equal(existsSync(started[0].options.cwd), false, 'its temporary folder is removed');
});

test('an agent that needs a sign-in is reported as signed out, not as broken', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('needs-login') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, false);
  assert.match(result.message, /needs a sign-in/);
});

test('the sign-in step sends authenticate, and the session that follows opens', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('needs-login'), authenticate: 'login' });
  assert.equal(result.authenticated, true);
  assert.equal(result.signedIn, true);
});

test('a sign-in method the agent does not offer is not sent', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('needs-login'), authenticate: 'other' });
  assert.equal(result.ok, true);
  assert.equal(result.authenticated, false);
  assert.equal(result.signedIn, null, 'no session was tried');
  assert.match(result.message, /does not offer/);
});

test('authenticate is never sent for a terminal sign-in method', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('terminal-auth'), authenticate: 'tty' });
  assert.equal(result.authMethods[0].type, 'terminal');
  assert.equal(result.authenticated, false);
  assert.match(result.message, /terminal/);
  // The fake writes to stderr if it ever receives authenticate in this mode.
  assert.equal(result.stderr, '');
});

test('a failed sign-in says so, with any token in the agent\'s reason hidden', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('login-fails'), authenticate: 'login' });
  assert.equal(result.authenticated, false);
  assert.match(result.message, /did not complete the sign-in/);
  assert.ok(!result.message.includes('sk-demo'), result.message);
});

test('a request from the agent is refused with method-not-found, and a notification gets no answer', async () => {
  // The fake answers initialize only after its own request came back -32601.
  const result = await probeAcpAgent({ command: fakeAcpCommand('asks-client') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
});

test('the agent is told this client reads no files and runs no terminal, and gets none of the proxy\'s own settings', async () => {
  const result = await probeAcpAgent({
    command: fakeAcpCommand('reports-env'),
    env: { FAKE_ACP_EXTRA: 'yes' },
    baseEnv: { ...process.env, TEAMCLAUDE_CONFIG: '/nonexistent/config.json', TEAMROUTER_API_KEY: 'tc-demo-key' },
  });
  assert.equal(result.agent?.version, 'vars=0 extra=yes fs=false term=false');
});

test('lines on stdout that are not messages are skipped', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('noisy') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
});

test('an agent that will not open a session for another reason is neither signed in nor signed out', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('no-session') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, null);
  assert.match(result.message, /workspace is not trusted/);
});

test('an agent that refuses the handshake is a protocol failure', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('refuses') });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'protocol');
  assert.match(result.message, /unsupported client/);
});

test('a program that is not installed is reported as not found', async () => {
  const result = await probeAcpAgent({ command: ['teamclaude-no-such-program-for-tests'] });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'not-found');
  assert.match(result.message, /not found on this machine/);
});

test('a program that exits early is reported with its exit code, and its stderr is masked', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('exits') });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'exited');
  assert.match(result.message, /exit code 3/);
  assert.match(result.stderr, /cannot start/);
  assert.ok(!result.stderr.includes('sk-demo'), result.stderr);
});

test('a program that never answers times out and is stopped', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const result = await probeAcpAgent({ command: fakeAcpCommand('silent'), timeoutMs: 300, spawnProcess });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'timeout');
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false);
});

test('cancelling stops the agent, even one that ignores a polite stop', async () => {
  const controller = new AbortController();
  // Cancel as soon as the process exists, rather than after a wait.
  const { started, spawnProcess } = recordingSpawn(() => controller.abort());
  const result = await probeAcpAgent({ command: fakeAcpCommand('stubborn'), signal: controller.signal, stopGraceMs: 150, spawnProcess });
  assert.equal(result.failure, 'cancelled');
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false, 'killed after it ignored stdin closing and SIGTERM');
});

test('a run cancelled before it starts starts nothing', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const result = await probeAcpAgent({ command: fakeAcpCommand('signed-in'), signal: AbortSignal.abort(), spawnProcess });
  assert.equal(result.failure, 'cancelled');
  assert.equal(started.length, 0);
});

test('agentEnvironment drops the proxy\'s own variables under both names and adds the extras', () => {
  const env = agentEnvironment({ PATH: '/bin', TEAMCLAUDE_CONFIG: 'a', teamrouter_api_key: 'b', TEAMROUTER_HOST: 'c', EMPTY: undefined }, { EXTRA: '1' });
  assert.deepEqual(env, { PATH: '/bin', EXTRA: '1' });
});

test('maskAgentText hides what looks like a credential and keeps the rest', () => {
  const masked = maskAgentText('failed: Authorization: Bearer abc.def-123 and api_key=sk-demo-1 then token: "quoted value" plus AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA end');
  for (const secret of ['abc.def-123', 'sk-demo-1', 'quoted value', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA']) {
    assert.ok(!masked.includes(secret), `${secret} in: ${masked}`);
  }
  assert.match(masked, /^failed: /);
  assert.match(masked, / end$/);
  assert.ok(maskAgentText('x'.repeat(30) + ' '.repeat(5) + 'y '.repeat(400)).length <= 300);
});
