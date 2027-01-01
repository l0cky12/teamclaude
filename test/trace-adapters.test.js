// What each app's session lines are read as: steps, their nesting, tokens
// counted once, and record types nobody has a rule for.

import assert from 'node:assert/strict';
import test from 'node:test';
import { adapterFor, readLine } from '../src/trace-apps.js';

const time = '2030-01-01T00:00:00.000Z';

/** @param {string} app @param {any[]} records */
function readAll(app, records) {
  const adapter = adapterFor(app);
  assert.ok(adapter);
  const state = {};
  return records.map((r, i) => readLine(adapter, { at: i * 100, text: typeof r === 'string' ? r : JSON.stringify(r) }, state));
}

test('Claude Code: an answer spread over lines is one model call, with its tool call under it', () => {
  const usage = (/** @type {number} */ output) => ({ input_tokens: 5, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 });
  const [ask, first, second, result] = readAll('claude', [
    { type: 'user', uuid: 'u1', timestamp: time, cwd: '/w', message: { content: 'hello' } },
    { type: 'assistant', uuid: 'a1', timestamp: time, message: { id: 'm1', model: 'x', usage: usage(1), content: [{ type: 'thinking', thinking: 'hm' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: time, message: { id: 'm1', model: 'x', usage: usage(9), content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', uuid: 'u2', timestamp: time, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'no' }] } },
  ]);
  assert.equal(ask.facts?.cwd, '/w');
  assert.equal(first.steps?.[0].id, second.steps?.[0].id);
  assert.equal(first.steps?.[0].parent, ask.steps?.[0].id);
  assert.equal(second.steps?.[1].parent, second.steps?.[0].id);
  assert.deepEqual([result.steps?.[0].id, result.steps?.[0].status, result.steps?.[0].texts], [second.steps?.[1].id, 'error', [{ part: 'output', text: 'no' }]]);
});

test('Claude Code: lines copied from the chat this one was forked from are not read twice', () => {
  assert.deepEqual(readAll('claude', [{ type: 'user', uuid: 'u', forkedFrom: { sessionId: 's' }, message: { content: 'old' } }]), [{}]);
});

test('Codex: a current file is read from finished items, an older one from calls and their outputs', () => {
  const meta = (/** @type {object} */ extra) => ({ type: 'session_meta', timestamp: time, payload: { id: 'c1', cwd: '/w', ...extra } });
  const call = { type: 'response_item', timestamp: time, payload: { type: 'custom_tool_call', call_id: 'k', name: 'exec', input: 'ls' } };
  const item = { type: 'event_msg', timestamp: time, payload: { type: 'item_completed', turn_id: 'T', item: { type: 'CommandExecution', id: 'k', command: ['ls'], status: 'failed', aggregated_output: 'x' } } };
  const usage = { type: 'token_usage_record', timestamp: time, payload: { response_id: 'r', turn_id: 'T', model: 'g', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 8 } } };
  const [, skipped, command, tokens] = readAll('codex', [meta({ history_mode: 'paginated' }), call, item, usage]);
  assert.deepEqual(skipped, {});
  assert.deepEqual([command.steps?.[0].name, command.steps?.[0].status, command.steps?.[0].parent], ['command', 'error', 'u:T']);
  assert.deepEqual(tokens.steps?.[0].usage, { input: 40, output: 8, cacheRead: 60, cacheWrite: 0, reasoning: 0 });
  assert.equal(readAll('codex', [meta({}), call])[1].steps?.[0].name, 'exec');
});

test('Codex: a helper skips the copy of its parent it starts with', () => {
  const message = (/** @type {number} */ ordinal) => ({ type: 'event_msg', ordinal, timestamp: time, payload: { type: 'item_completed', turn_id: 'T', item: { type: 'AgentMessage', id: `a${ordinal}`, content: [{ text: 'hi' }] } } });
  const read = readAll('codex', [{ type: 'session_meta', payload: { id: 'h', parent_thread_id: 'p', subagent_history_start_ordinal: 5, history_mode: 'paginated' } }, message(4), message(5)]);
  assert.equal(read[0].facts?.parent, 'p');
  assert.deepEqual(read.map(r => r.steps?.length ?? 0), [0, 0, 1]);
});

test('Codex: the automatic review of a command is a model call of its turn', () => {
  const [, review, failed] = readAll('codex', [{ type: 'session_meta', payload: { id: 'c1', history_mode: 'paginated' } }, ...[null, 'cut off'].map((incomplete_error, i) => (
    { type: 'event_msg', timestamp: time, payload: { type: 'raw_response_completed', response_id: `r${i}`, guardian: { model: 'reviewer', parent_turn_id: 'T', incomplete_error }, token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 8 } } }))]);
  const step = review.steps?.[0];
  assert.deepEqual([step?.kind, step?.name, step?.model, step?.parent, step?.status, step?.usage?.input], ['model', 'review', 'reviewer', 'u:T', 'ok', 40]);
  assert.equal(failed.steps?.[0].status, 'error');
});

test('Grok: messages, a tool call and the tokens of a turn', () => {
  const update = (/** @type {object} */ u) => ({ method: 'session/update', timestamp: time, params: { update: u } });
  const [ask, call, done, end] = readAll('grok', [
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } }),
    update({ sessionUpdate: 'tool_call', toolCallId: 'k', kind: 'execute', rawInput: { command: 'ls' } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'k', status: 'completed', content: [{ content: { text: 'out' } }] }),
    update({ sessionUpdate: 'turn_completed', prompt_id: 'q', usage: { modelUsage: { g: { inputTokens: 10, cachedReadTokens: 4, outputTokens: 2 } } } }),
  ]);
  assert.equal(call.steps?.[0].parent, ask.steps?.[0].id);
  assert.deepEqual([done.steps?.[0].id, done.steps?.[0].texts], [call.steps?.[0].id, [{ part: 'output', text: 'out' }]]);
  assert.deepEqual([end.steps?.[0].model, end.steps?.[0].usage?.input], ['g', 6]);
});

test('a record nobody knows is counted by its type, and a broken line does not stop the next', () => {
  for (const app of ['claude', 'codex', 'grok']) {
    const [broken, strange, empty] = readAll(app, ['{"type":', app === 'grok' ? { method: 'x', params: { update: { sessionUpdate: 'brand_new' } } } : { type: 'brand_new' }, 'null']);
    assert.equal(broken.unknown, 'not JSON');
    assert.equal(strange.unknown, 'brand_new');
    assert.equal(empty.unknown, 'not a record');
  }
});
