// One conversation as spans, under the attribute names OpenTelemetry's GenAI
// conventions use (pinned in trace-format.js). What they have no name for is
// under `teamclaude.*`.

import { SEMCONV } from './trace-format.js';

/** @typedef {{ name: string, spanId: string, parentSpanId: string|null, startTimeUnixMs: number|null, endTimeUnixMs: number|null, status: 'ok'|'error'|'unset', attributes: Record<string, unknown> }} Span */

/** @type {Record<string, string>} */
const OPERATIONS = { model: 'chat', tool: 'execute_tool', user: 'invoke_agent' };

/** @param {any} conversation  as TraceStore.conversation returns it */
export function toSpans(conversation) {
  /** @type {Span[]} */
  const spans = [];

  /** @param {any} c @param {string|null} under */
  const addConversation = (c, under) => {
    const root = `c${c.id}`;
    spans.push({ name: `invoke_agent ${c.app}`, spanId: root, parentSpanId: under, startTimeUnixMs: c.started, endTimeUnixMs: c.ended, status: 'unset', attributes: compact({
      'gen_ai.operation.name': 'invoke_agent', 'gen_ai.provider.name': c.provider, 'gen_ai.conversation.id': c.conversation, 'gen_ai.agent.name': c.app,
      'host.name': c.machine, 'teamclaude.title': c.title, 'teamclaude.cwd': c.cwd, 'teamclaude.pull_requests': c.prs?.length ? c.prs : undefined, 'teamclaude.t3': c.thread }) });
    for (const s of c.steps) addStep(s, root, c);
    for (const h of c.helpers) addConversation(h, root);
  };

  /** @param {any} s @param {string} under @param {any} c */
  const addStep = (s, under, c) => {
    const spanId = `s${s.n}`;
    /** @param {string} part */
    const text = part => s.texts.filter((/** @type {any} */ t) => t.part === part).map((/** @type {any} */ t) => t.text).join('\n') || undefined;
    const tool = s.kind === 'tool';
    const total = s.kind === 'model' ? s.input + s.cache_read + s.cache_write : undefined;
    spans.push({
      name: [OPERATIONS[s.kind] ?? s.kind, tool ? s.name : s.model ?? s.name].filter(Boolean).join(' '),
      spanId, parentSpanId: under, startTimeUnixMs: s.start, endTimeUnixMs: s.end,
      status: s.status === 'ok' ? 'ok' : s.status ? 'error' : 'unset',
      attributes: compact({
        'gen_ai.operation.name': OPERATIONS[s.kind], 'gen_ai.provider.name': s.kind === 'model' ? c.provider : undefined,
        'gen_ai.request.model': s.model, 'gen_ai.request.reasoning.level': s.effort,
        // The convention counts cached input as part of the input.
        'gen_ai.usage.input_tokens': total, 'gen_ai.usage.output_tokens': total === undefined ? undefined : s.output,
        'gen_ai.usage.cache_read.input_tokens': s.cache_read, 'gen_ai.usage.cache_write.input_tokens': s.cache_write, 'gen_ai.usage.reasoning.output_tokens': s.reasoning,
        'gen_ai.tool.name': tool ? s.name : undefined, 'gen_ai.tool.call.id': tool ? s.id.slice(2) : undefined,
        'gen_ai.tool.call.arguments': tool ? text('input') : undefined, 'gen_ai.tool.call.result': tool ? text('output') : undefined,
        'error.type': s.error, 'teamclaude.kind': s.kind, 'teamclaude.name': tool ? undefined : s.name, 'teamclaude.status': s.status,
        'teamclaude.input': tool ? undefined : text('input'), 'teamclaude.output': tool ? undefined : text('output'), 'teamclaude.thinking': text('thinking'),
      }),
    });
    for (const child of s.steps) addStep(child, spanId, c);
    for (const h of s.helpers ?? []) addConversation(h, spanId);
  };

  addConversation(conversation, null);
  return { semconv: SEMCONV, spans };
}

/** @param {Record<string, unknown>} attributes */
function compact(attributes) {
  return Object.fromEntries(Object.entries(attributes).filter(([, v]) => v !== undefined && v !== null));
}
