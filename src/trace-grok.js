// Grok's session files, ~/.grok/sessions/<folder>/<session>/updates.jsonl. The
// title and working folder are not in it but in summary.json beside it.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asText, errorType, textsOf, timeOf } from './trace-format.js';

const QUIET = new Set(['background_tasks', 'current_mode_update', 'hook_annotation', 'hook_execution', 'plan',
  'memory_dream_completed', 'memory_dream_queued', 'memory_dream_started', 'task_backgrounded', 'task_completed',
  'available_commands_update', 'session_info_update', 'usage_update', 'auto_compact_started', 'subagent_finished', 'compaction_checkpoint', 'session_recap']);

/** @param {any} content @returns {string} */
function plain(content) {
  if (Array.isArray(content)) return content.map(plain).join('\n');
  return typeof content?.text === 'string' ? content.text : content?.content ? plain(content.content) : asText(content);
}

/** @type {import('./trace-format.js').Adapter} */
export const grok = {
  app: 'grok',
  provider: 'x_ai',
  roots: home => [path.join(process.env.GROK_HOME || path.join(home, '.grok'), 'sessions')],
  identify(relative) {
    const parts = relative.split(path.sep);
    return parts.length === 3 && parts[2] === 'updates.jsonl' ? { conversation: parts[1] } : null;
  },
  beside(file) {
    try {
      const s = JSON.parse(readFileSync(path.join(path.dirname(file), 'summary.json'), 'utf8'));
      return { title: s.generated_title || undefined, cwd: s.info?.cwd, parent: s.parent_session_id || undefined };
    } catch { return null; }
  },
  touched(r) {
    const u = r.params?.update ?? {};
    const content = Array.isArray(u.content) ? u.content : [u.content];
    return [u.rawInput, u.locations, u.cwd, u.command, content.map((/** @type {any} */ c) => [c?.uri, c?.resource?.uri, c?.path])];
  },
  read(r, at, state) {
    const u = r.params?.update;
    if (!u) return r.method ? {} : { unknown: String(r.type ?? 'no method') };
    const time = timeOf(r.timestamp);
    const kind = u.sessionUpdate;
    switch (kind) {
      case 'user_message_chunk':
        state.turn = `u:${at}`;
        return { steps: [{ id: state.turn, kind: 'user', start: time, texts: textsOf([['input', plain(u.content)]]) }] };
      case 'agent_message_chunk': return { steps: [{ id: `a:${at}`, kind: 'event', name: 'message', parent: state.turn, start: time, texts: textsOf([['output', plain(u.content)]]) }] };
      case 'agent_thought_chunk': return { steps: [{ id: `r:${at}`, kind: 'event', name: 'reasoning', parent: state.turn, start: time, texts: textsOf([['thinking', plain(u.content)]]) }] };
      case 'tool_call': return { steps: [{ id: `t:${u.toolCallId}`, kind: 'tool', name: u._meta?.toolName || u.kind || 'tool', parent: state.turn, start: time, texts: textsOf([['input', u.rawInput]]) }] };
      case 'tool_call_update':
        if (u.status !== 'completed' && u.status !== 'failed') return {};
        return { steps: [{ id: `t:${u.toolCallId}`, kind: 'tool', end: time, status: u.status === 'failed' ? 'error' : 'ok', texts: textsOf([['output', u.content ? plain(u.content) : u.rawOutput]]) }] };
      case 'turn_completed': {
        const failed = !!u.error || u.stop_reason === 'error';
        /** @type {import('./trace-format.js').StepPatch[]} */
        const steps = Object.entries(/** @type {Record<string, any>} */ (u.usage?.modelUsage ?? {})).map(([model, x]) => ({
          id: `m:${u.prompt_id ?? at}:${model}`, kind: 'model', parent: state.turn, start: time, end: time, model, status: 'ok',
          usage: { input: Math.max(0, (x.inputTokens ?? 0) - (x.cachedReadTokens ?? 0)), output: x.outputTokens ?? 0,
            cacheRead: x.cachedReadTokens ?? 0, cacheWrite: x.cacheCreationTokens ?? 0, reasoning: x.reasoningTokens ?? 0 } }));
        if (state.turn) steps.push({ id: state.turn, kind: 'user', end: time, status: failed ? 'error' : u.stop_reason === 'cancelled' ? 'interrupted' : 'ok' });
        return { steps };
      }
      case 'retry_state': return { steps: [{ id: `e:${at}`, kind: 'error', name: u.type === 'retrying' ? 'retry' : undefined, parent: state.turn, start: time, status: 'error', error: errorType(undefined, `${u.error_type} ${u.reason ?? ''}`) }] };
      case 'auto_compact_completed': return { steps: [{ id: `c:${at}`, kind: 'event', name: 'compaction', parent: state.turn, start: time }] };
      case 'subagent_spawned': return { steps: [{ id: `h:${at}`, kind: 'event', name: 'helper', parent: state.turn, start: time }] };
      default: return QUIET.has(kind) ? {} : { unknown: String(kind) };
    }
  },
};
