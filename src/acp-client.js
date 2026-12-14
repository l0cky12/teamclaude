// Starts an ACP agent and asks it who it is and whether it is signed in.
//
// The Agent Client Protocol is how an editor drives a coding-agent program:
// JSON-RPC 2.0, one message per line, over the program's stdin and stdout.
// This proxy is not an editor and never sends a prompt. It speaks just enough
// of the protocol to answer the two things the dashboard shows for an agent:
//
//   check    `initialize` (name, version, the sign-in methods it offers), then
//            `session/new` in an empty folder, which an agent that needs a
//            sign-in refuses with the protocol's auth-required error
//   sign in  `authenticate` with a method the agent offered, then the check
//
// The agent is given no file or terminal access, and any request it sends
// back is answered "method not found". It is started without a shell, in an
// empty temporary folder, and is stopped as soon as the answer is in.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLine } from './safe-text.js';

/** The protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;
/** JSON-RPC error an agent answers `session/new` with when nobody is signed in. */
export const ACP_AUTH_REQUIRED = -32000;

// One message may not be longer than this. An agent that writes more without
// a line break is not speaking the protocol, and the buffer must not grow
// without limit while it does.
const MAX_LINE_BYTES = 1024 * 1024;
const STDERR_KEEP = 4000;

/** Why an exchange with an agent ended early. Never leaves this module. */
class ProbeFailure extends Error {
  /**
   * @param {NonNullable<AcpProbeResult['failure']>} failure
   * @param {string} message
   */
  constructor(failure, message) {
    super(message);
    this.failure = failure;
  }
}

/**
 * @typedef {object} AcpAuthMethod
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {'agent'|'terminal'} type  a terminal method is a command the owner
 *   runs themselves; a client must not send `authenticate` for it
 */

/**
 * @typedef {object} AcpProbeResult
 * @property {boolean} ok  the agent started and answered `initialize`
 * @property {'not-found'|'spawn-failed'|'exited'|'timeout'|'cancelled'|'protocol'|null} failure
 * @property {string} message  one plain line saying what happened
 * @property {{ name: string, title: string, version: string }|null} agent
 * @property {number|null} protocolVersion
 * @property {AcpAuthMethod[]} authMethods
 * @property {boolean|null} signedIn  null when the agent's answer does not say
 * @property {boolean|null} authenticated  the outcome of `authenticate`, when it was sent
 * @property {string} stderr  the end of what the agent wrote to stderr, cleaned
 */

/**
 * The environment an agent is started with: the proxy's own, without the
 * variables that configure the proxy itself (a config path or a control key
 * is nothing an agent should be handed), plus the agent's extras.
 * @param {Record<string, string|undefined>} base
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function agentEnvironment(base, extra = {}) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (value == null || /^(TEAMCLAUDE|TEAMROUTER)_/i.test(name)) continue;
    env[name] = value;
  }
  return { ...env, ...extra };
}

/**
 * Mask anything that looks like a credential in text an agent printed, then
 * clean and shorten it. An agent's stderr is free text from another program
 * and may quote a token back; it is shown on a page and written to a log.
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function maskAgentText(text, max = 300) {
  const masked = String(text ?? '')
    .replace(/\b(?:bearer\s+|sk-|tc-|ghp_|github_pat_|xai-|eyJ)[\w.+/=-]+/gi, '[hidden]')
    .replace(/\b(?:[\w-]*(?:api[_-]?key|token|password|secret)|authorization)["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s&,;]+)/gi, '[hidden]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[hidden]');
  return safeLine(masked, max);
}

/**
 * @param {unknown} raw
 * @returns {AcpAuthMethod[]}
 */
function readAuthMethods(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {AcpAuthMethod[]} */
  const methods = [];
  for (const m of raw.slice(0, 16)) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) continue;
    methods.push({
      id: safeLine(m.id, 80),
      name: safeLine(typeof m.name === 'string' && m.name ? m.name : m.id, 80),
      description: safeLine(typeof m.description === 'string' ? m.description : '', 240),
      type: m.type === 'terminal' ? 'terminal' : 'agent',
    });
  }
  return methods;
}

/**
 * Start an agent, run the check (and the sign-in step first, when a method is
 * named), stop the agent, and say what it answered. Never throws for anything
 * the agent does: a program that is missing, exits, hangs or talks nonsense
 * comes back as a result with `ok: false`.
 *
 * @param {object} opts
 * @param {readonly string[]} opts.command  the checked argument list
 * @param {Record<string, string>} [opts.env]  the agent's extra environment
 * @param {string|null} [opts.authenticate]  an auth method id to send first
 * @param {number} [opts.timeoutMs]  how long the whole exchange may take
 * @param {number} [opts.stopGraceMs]  how long the agent gets to exit by itself
 * @param {AbortSignal} [opts.signal]  cancels the run
 * @param {string} [opts.clientVersion]
 * @param {Record<string, string|undefined>} [opts.baseEnv]
 * @param {typeof spawn} [opts.spawnProcess]
 * @returns {Promise<AcpProbeResult>}
 */
export async function probeAcpAgent({
  command, env = {}, authenticate = null, timeoutMs = 120_000, stopGraceMs = 2000,
  signal, clientVersion = '0', baseEnv = process.env, spawnProcess = spawn,
}) {
  /** @type {AcpProbeResult} */
  const result = {
    ok: false, failure: null, message: '', agent: null, protocolVersion: null,
    authMethods: [], signedIn: null, authenticated: null, stderr: '',
  };
  if (signal?.aborted) return { ...result, failure: 'cancelled', message: 'cancelled before the agent was started' };

  // An empty folder of its own: an agent told to open a session reads the
  // folder it is pointed at, and the proxy's working folder is none of its
  // business.
  const cwd = await mkdtemp(join(tmpdir(), 'teamclaude-acp-'));
  /** @type {import('node:child_process').ChildProcess} */
  let child;
  try {
    child = spawnProcess(command[0], command.slice(1), {
      shell: false,
      cwd,
      env: agentEnvironment(baseEnv, env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Its own process group, so a wrapper such as npx is stopped together
      // with the agent it started.
      detached: process.platform !== 'win32',
    });
  } catch (err) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    return { ...result, failure: 'spawn-failed', message: `the program could not be started: ${maskAgentText(/** @type {Error} */ (err).message)}` };
  }

  let stderr = '';
  let buffer = '';
  let nextId = 1;
  let exited = false;
  /** @type {Map<number, { resolve: (m: Record<string, any>) => void }>} */
  const waiting = new Map();
  /** @type {(failure: NonNullable<AcpProbeResult['failure']>, message: string) => void} */
  let fail = () => {};
  /** @type {Promise<never>} */
  const failed = new Promise((_, reject) => { fail = (failure, message) => reject(new ProbeFailure(failure, message)); });
  failed.catch(() => {}); // a failure after the exchange finished has nobody waiting on it

  const send = (/** @type {Record<string, any>} */ message) => {
    if (exited || !child.stdin || child.stdin.destroyed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const request = (/** @type {string} */ method, /** @type {Record<string, any>} */ params) => {
    const id = nextId++;
    /** @type {Promise<Record<string, any>>} */
    const answered = new Promise((resolve) => { waiting.set(id, { resolve }); });
    send({ id, method, params });
    return Promise.race([answered, failed]);
  };
  const onLine = (/** @type {string} */ line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; } // a banner or a log line on stdout: not a message
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string') {
      // The agent asking the client for something (a file, a terminal, a
      // permission). This client offers none of it. A notification has no id
      // and gets no answer.
      if (message.id != null) send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const pending = waiting.get(message.id);
    if (pending) { waiting.delete(message.id); pending.resolve(message); }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (/** @type {string} */ chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      onLine(line);
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = '';
      fail('protocol', 'the program wrote more than 1 MB without a line break, which is not ACP');
    }
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (/** @type {string} */ chunk) => { stderr = (stderr + chunk).slice(-STDERR_KEEP); });
  // A write to a program that has already gone raises EPIPE on the stream;
  // the exit handler reports that case.
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});

  /** @type {Promise<void>} */
  const gone = new Promise((resolve) => {
    child.once('error', (/** @type {NodeJS.ErrnoException} */ err) => {
      exited = true;
      if (err.code === 'ENOENT') fail('not-found', `"${safeLine(command[0], 80)}" was not found on this machine. Install it, or give its full path`);
      else fail('spawn-failed', `the program could not be started: ${maskAgentText(err.message)}`);
      resolve();
    });
    child.once('close', (code, sig) => {
      exited = true;
      fail('exited', `the program stopped before it answered (${sig ? `signal ${sig}` : `exit code ${code}`})`);
      resolve();
    });
  });

  const timer = setTimeout(() => fail('timeout', `the program did not answer within ${Math.round(timeoutMs / 1000)} seconds`), timeoutMs);
  timer.unref?.();
  const onAbort = () => fail('cancelled', 'cancelled');
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const init = await request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'teamclaude', title: 'TeamClaude', version: clientVersion },
    });
    if (init.error || !init.result || typeof init.result !== 'object') {
      throw new ProbeFailure('protocol', `the program refused the ACP handshake: ${maskAgentText(init.error?.message ?? 'no result')}`);
    }
    const info = init.result.agentInfo && typeof init.result.agentInfo === 'object' ? init.result.agentInfo : {};
    result.ok = true;
    result.protocolVersion = Number.isInteger(init.result.protocolVersion) ? init.result.protocolVersion : null;
    result.agent = {
      name: safeLine(typeof info.name === 'string' ? info.name : '', 80),
      title: safeLine(typeof info.title === 'string' ? info.title : '', 80),
      version: safeLine(typeof info.version === 'string' ? info.version : '', 40),
    };
    result.authMethods = readAuthMethods(init.result.authMethods);

    if (authenticate != null) {
      const method = result.authMethods.find((m) => m.id === authenticate);
      if (!method) {
        result.authenticated = false;
        result.message = 'the agent does not offer that sign-in method';
        return result;
      }
      if (method.type === 'terminal') {
        result.authenticated = false;
        result.message = 'that sign-in method runs in a terminal. Run the agent\'s own sign-in command there, then check again';
        return result;
      }
      const auth = await request('authenticate', { methodId: authenticate });
      result.authenticated = !auth.error;
      if (auth.error) {
        result.message = `the agent did not complete the sign-in: ${maskAgentText(auth.error.message ?? 'no reason given')}`;
        return result;
      }
    }

    const session = await request('session/new', { cwd, mcpServers: [] });
    if (!session.error && session.result && typeof session.result === 'object') {
      result.signedIn = true;
      result.message = 'the agent started and opened a session: it is signed in';
    } else if (session.error?.code === ACP_AUTH_REQUIRED) {
      result.signedIn = false;
      result.message = 'the agent started and says it needs a sign-in';
    } else {
      result.message = `the agent started, but would not open a session: ${maskAgentText(session.error?.message ?? 'no reason given')}`;
    }
    return result;
  } catch (err) {
    if (!(err instanceof ProbeFailure)) throw err; // a bug in this module, not something the agent did
    result.failure = err.failure;
    result.message = err.message;
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await stopAgent(child, gone, () => exited, stopGraceMs);
    result.stderr = maskAgentText(stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | '));
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Stop an agent: close its stdin (the protocol's way to end), then signal its
 * process group, then kill it. Resolves once the process is gone.
 * @param {import('node:child_process').ChildProcess} child
 * @param {Promise<void>} gone
 * @param {() => boolean} isGone
 * @param {number} graceMs
 */
async function stopAgent(child, gone, isGone, graceMs) {
  if (isGone()) return;
  try { child.stdin?.end(); } catch { /* already closed */ }
  const signalGroup = (/** @type {NodeJS.Signals} */ sig) => {
    if (isGone() || child.pid == null) return;
    try {
      if (process.platform === 'win32') child.kill(sig);
      else process.kill(-child.pid, sig);
    } catch {
      try { child.kill(sig); } catch { /* gone */ }
    }
  };
  for (const sig of /** @type {Array<NodeJS.Signals|null>} */ ([null, 'SIGTERM', 'SIGKILL'])) {
    if (sig) signalGroup(sig);
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, graceMs); });
    await Promise.race([gone, waited]);
    clearTimeout(timer);
    if (isGone()) return;
  }
}
