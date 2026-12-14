// A stand-in ACP agent for the tests: a program that speaks newline-delimited
// JSON-RPC on stdio the way a coding agent does, with one argument choosing
// how it behaves. No real agent, account or network is involved.
//
// It lives outside `test/` so `node --test` does not run it as a test file.
// Start it with `fakeAcpCommand(mode)`.

import { fileURLToPath } from 'node:url';

/** Every way the fake can behave. */
export const FAKE_ACP_MODES = Object.freeze([
  'signed-in',     // answers initialize and opens a session
  'needs-login',   // session/new answers -32000 until `authenticate` with method "login"
  'login-fails',   // `authenticate` answers an error that quotes a token
  'terminal-auth', // offers only a terminal sign-in method, and says so on stderr if a client sends authenticate for it
  'asks-client',   // asks the client for a file first and answers initialize only once refused with -32601
  'no-session',    // session/new answers an ordinary error
  'refuses',       // answers initialize with an error
  'exits',         // prints to stderr and exits 3 without answering
  'silent',        // reads and never answers
  'stubborn',      // never answers, and ignores stdin closing and SIGTERM
  'noisy',         // prints a banner and a non-JSON line on stdout before answering
  'reports-env',   // puts what it sees of its environment and folder in its version
]);

/**
 * The argument list that starts the fake in one mode.
 * @param {typeof FAKE_ACP_MODES[number]} mode
 * @returns {string[]}
 */
export function fakeAcpCommand(mode) {
  return [process.execPath, fileURLToPath(import.meta.url), mode];
}

/** Run as a program: the agent itself. */
function main() {
  const mode = process.argv[2] || 'signed-in';
  let authenticated = false;
  let askedClient = false;
  /** @type {Record<string, any>|null} */
  let heldInitialize = null;

  const send = (/** @type {Record<string, any>} */ message) => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };

  if (mode === 'exits') {
    process.stderr.write('fake agent: cannot start, token=sk-demo-should-be-hidden\n');
    process.exit(3);
  }
  if (mode === 'stubborn') {
    process.on('SIGTERM', () => {});
    // Something to keep the process alive after stdin closes.
    setInterval(() => {}, 1 << 30);
  }
  if (mode === 'noisy') {
    process.stdout.write('Fake Agent v1 starting\n');
    process.stdout.write('{not json\n');
  }

  const authMethods = mode === 'terminal-auth'
    ? [{ id: 'tty', name: 'Sign in from a terminal', type: 'terminal' }]
    : [{ id: 'login', name: 'Sign in with Fake', description: 'Opens the fake sign-in' }];

  const answerInitialize = (/** @type {Record<string, any>} */ message) => {
    // Short on purpose: a client is free to shorten a version it shows.
    const seen = [
      `vars=${Object.keys(process.env).filter((n) => /^(TEAMCLAUDE|TEAMROUTER)_/i.test(n)).length}`,
      `extra=${process.env.FAKE_ACP_EXTRA ?? 'none'}`,
      `fs=${message.params?.clientCapabilities?.fs?.readTextFile}`,
      `term=${message.params?.clientCapabilities?.terminal}`,
    ].join(' ');
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-agent', title: 'Fake Agent', version: mode === 'reports-env' ? seen : '1.2.3' },
        authMethods,
      },
    });
  };

  const onMessage = (/** @type {Record<string, any>} */ message) => {
    if (mode === 'silent' || mode === 'stubborn') return;
    // The client's answer to the request this agent made.
    if (message.method === undefined && message.id === 'ask-1') {
      if (heldInitialize && message.error?.code === -32601) answerInitialize(heldInitialize);
      return;
    }
    if (message.method === 'initialize') {
      if (mode === 'refuses') return send({ id: message.id, error: { code: -32600, message: 'unsupported client' } });
      if (mode === 'asks-client' && !askedClient) {
        askedClient = true;
        heldInitialize = message;
        // A notification first (no id, so no answer is due), then a request.
        send({ method: 'session/update', params: { note: 'hello' } });
        return send({ id: 'ask-1', method: 'fs/read_text_file', params: { path: '/etc/hostname' } });
      }
      return answerInitialize(message);
    }
    if (message.method === 'authenticate') {
      if (mode === 'terminal-auth') process.stderr.write('fake agent: a client sent authenticate for a terminal method\n');
      if (mode === 'login-fails') return send({ id: message.id, error: { code: -32603, message: 'sign-in failed for token=sk-demo-should-be-hidden' } });
      authenticated = message.params?.methodId === 'login';
      return send(authenticated ? { id: message.id, result: {} } : { id: message.id, error: { code: -32602, message: 'unknown method' } });
    }
    if (message.method === 'session/new') {
      if (mode === 'no-session') return send({ id: message.id, error: { code: -32603, message: 'workspace is not trusted' } });
      if ((mode === 'needs-login' || mode === 'login-fails' || mode === 'terminal-auth') && !authenticated) {
        return send({ id: message.id, error: { code: -32000, message: 'Authentication required' } });
      }
      return send({ id: message.id, result: { sessionId: 'fake-session-1' } });
    }
    if (message.id != null) send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      try { onMessage(JSON.parse(line)); } catch { /* not a message */ }
    }
  });
  // An agent ends when its client closes stdin.
  process.stdin.on('end', () => { if (mode !== 'stubborn') process.exit(0); });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
