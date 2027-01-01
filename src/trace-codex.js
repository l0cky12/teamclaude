// Codex's session files, ~/.codex/sessions/<date>/rollout-<time>-<id>.jsonl,
// which Codex later moves to archived_sessions under the same name.
//
// Codex has written two forms, told apart by `history_mode` in the first line.
// Current files ("paginated") have one `item_completed` record per finished
// thing. Older ones ("legacy") have a call and its output as two records. In a
// current file the call that wraps several commands is written as well, so
// `custom_tool_call` is read only from the older form.
//
// A helper started from a chat, and a forked chat, begin with a copy of the
// other thread's records. Those carry the other thread's id, or come before
// `subagent_history_start_ordinal`, and are skipped.

import path from 'node:path';
import { asText, errorType, textsOf, timeOf } from './trace-format.js';

/** @typedef {import('./trace-format.js').StepPatch} StepPatch */
/** @typedef {import('./trace-format.js').Reading} Reading */
/** @typedef {import('./trace-format.js').ReadState} ReadState */

const QUIET = new Set(['compacted', 'world_state', 'inter_agent_communication_metadata', 'event_msg/token_count',
  'event_msg/thread_goal_updated', 'event_msg/agent_reasoning', 'event_msg/sub_agent_activity', 'event_msg/patch_apply_end', 'event_msg/web_search_end',
  'event_msg/mcp_tool_call_end', 'event_msg/exec_command_end', 'event_msg/view_image_tool_call',
  'response_item/reasoning', 'response_item/additional_tools', 'response_item/agent_message', 'response_item/message',
  'response_item/ghost_snapshot', 'response_item/tool_search_call', 'response_item/tool_search_output', 'response_item/web_search_call']);

/** @param {any} content */
function plain(content) {
  return Array.isArray(content) ? content.map(c => typeof c?.text === 'string' ? c.text : `[${c?.type ?? 'item'}]`).join('\n') : content;
}

/** @param {any} p @param {ReadState} state @returns {Reading} */
function readItem(p, state) {
  const i = p.item ?? {};
  const turn = p.turn_id ? `u:${p.turn_id}` : state.turn;
  const base = { parent: turn, start: timeOf(p.started_at_ms), end: timeOf(p.completed_at_ms) };
  const status = i.status === 'declined' ? 'denied' : i.status === 'failed' || i.result?.isError === true ? 'error' : 'ok';
  /** @param {string} name @param {StepPatch['texts']} texts @returns {Reading} */
  const tool = (name, texts) => ({ steps: [{ ...base, id: `t:${i.id}`, kind: 'tool', name, status: /** @type {'ok'} */ (status), texts }] });
  switch (i.type) {
    case 'UserMessage': {
      // A turn's first message is the turn. Another one was sent while it ran.
      const first = state.said !== turn;
      state.said = turn;
      return { steps: [{ ...(first ? { start: base.start } : base), id: first && turn ? turn : `u:${i.id}`, kind: 'user', texts: textsOf([['input', plain(i.content)]]) }] };
    }
    case 'AgentMessage': return { steps: [{ ...base, id: `a:${i.id}`, kind: 'event', name: 'message', texts: textsOf([['output', plain(i.content)]]) }] };
    case 'Reasoning': return { steps: textsOf([['thinking', [...(i.summary_text ?? []), ...(i.raw_content ?? [])].map(plain).join('\n')]])
      .map(text => ({ ...base, id: `r:${i.id}`, kind: 'event', name: 'reasoning', texts: [text] })) };
    case 'CommandExecution': return tool('command', textsOf([['input', (i.command ?? []).join?.(' ') ?? i.command], ['output', i.aggregated_output]]));
    case 'McpToolCall': return tool(`mcp__${i.server}__${i.tool}`, textsOf([['input', i.arguments], ['output', i.result ?? i.error]]));
    case 'FileChange': return tool('edit', textsOf([['input', i.changes], ['output', i.stderr]]));
    case 'ImageView': return tool('view_image', textsOf([['input', i.path]]));
    case 'WebSearch': return tool('web_search', textsOf([['input', i.query]]));
    case 'CollabAgentToolCall': return tool(i.tool ?? 'agent', []);
    case 'Extension': return tool(`extension_${i.kind}`, []);
    case 'SubAgentActivity': return { steps: [{ ...base, id: `h:${i.agent_thread_id}`, kind: 'event', name: 'helper', model: i.model ?? undefined }] };
    case 'ContextCompaction': return { steps: [{ ...base, id: `c:${i.id}`, kind: 'event', name: 'compaction' }] };
    case 'EnteredReviewMode': return { steps: [{ ...base, id: `c:${i.id}`, kind: 'event', name: 'review_started' }] };
    case 'ExitedReviewMode': return { steps: [{ ...base, id: `c:${i.id}`, kind: 'event', name: 'review_finished' }] };
    default: return { unknown: `item/${i.type}` };
  }
}

/** @param {any} p @param {number|undefined} time @returns {Reading} */
function readUsage(p, time) {
  const u = p.usage ?? {};
  const cacheRead = u.cached_input_tokens ?? 0;
  const cacheWrite = u.cache_write_input_tokens ?? 0;
  return { steps: [{ id: `m:${p.response_id}`, kind: 'model', parent: p.turn_id && `u:${p.turn_id}`, start: time, end: time, model: p.model, status: 'ok',
    usage: { input: Math.max(0, (u.input_tokens ?? 0) - cacheRead - cacheWrite), output: u.output_tokens ?? 0, cacheRead, cacheWrite, reasoning: u.reasoning_output_tokens ?? 0 } }] };
}

/** @param {any} p @param {number|undefined} time @param {number} at @param {ReadState} state @returns {Reading|null} */
function readLegacy(p, time, at, state) {
  switch (p.type) {
    case 'user_message': state.turn = `u:${at}`; return { steps: [{ id: state.turn, kind: 'user', start: time, texts: textsOf([['input', p.message]]) }] };
    case 'agent_message': return { steps: [{ id: `a:${at}`, kind: 'event', name: 'message', parent: state.turn, start: time, texts: textsOf([['output', p.message]]) }] };
    case 'custom_tool_call': return { steps: [{ id: `t:${p.call_id}`, kind: 'tool', name: p.name, parent: state.turn, start: time, texts: textsOf([['input', p.input]]) }] };
    case 'token_count': {
      // This form has no response ids. The same count is often written twice.
      const u = p.info?.last_token_usage;
      const total = asText(p.info?.total_token_usage);
      if (!u || total === state.total) return {};
      state.total = total;
      const cacheRead = u.cached_input_tokens ?? 0;
      return { steps: [{ id: `m:${at}`, kind: 'model', parent: state.turn, start: time, end: time, model: state.model, effort: state.effort, status: 'ok',
        usage: { input: Math.max(0, (u.input_tokens ?? 0) - cacheRead), output: u.output_tokens ?? 0, cacheRead, cacheWrite: 0, reasoning: u.reasoning_output_tokens ?? 0 } }] };
    }
    default: return null;
  }
}

/** @type {import('./trace-format.js').Adapter} */
export const codex = {
  app: 'codex',
  provider: 'openai',
  roots(home) {
    const base = process.env.CODEX_HOME || path.join(home, '.codex');
    return [path.join(base, 'sessions'), path.join(base, 'archived_sessions')];
  },
  identify(relative) {
    const id = /rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(relative)?.[1];
    return id ? { conversation: id } : null;
  },
  beside: () => ({}),
  touched(r) {
    const p = r.payload ?? {};
    const i = p.item ?? {};
    return [p.cwd, p.workspace_roots, p.runtime_workspace_roots, p.git, p.arguments, r.type === 'response_item' ? p.input : undefined,
      i.command, i.cwd, i.arguments, i.path, Array.isArray(i.content) ? i.content.map((/** @type {any} */ c) => c?.path) : undefined, p.local_images, Object.keys(i.changes ?? p.changes ?? {})];
  },
  read(r, at, state) {
    const p = r.payload ?? {};
    const time = timeOf(r.timestamp);
    if (r.type === 'session_meta') {
      if (state.id) return {};
      state.id = p.id;
      state.legacy = p.history_mode !== 'paginated';
      if (p.parent_thread_id && p.subagent_history_start_ordinal) state.from = p.subagent_history_start_ordinal;
      return { facts: { cwd: p.cwd, parent: p.parent_thread_id ?? undefined, title: p.agent_nickname ?? undefined } };
    }
    if (p.thread_id) state.foreign = p.thread_id !== state.id;
    if (state.foreign || (state.from && r.ordinal < state.from)) return {};
    if (r.type === 'token_usage_record') {
      const read = readUsage(p, time);
      for (const s of read.steps ?? []) { s.model ??= state.model; s.effort = state.effort; }
      return read;
    }
    if (r.type === 'turn_context') { state.model = p.model; state.effort = p.effort; return {}; }
    const type = r.type === 'event_msg' || r.type === 'response_item' ? `${r.type}/${p.type}` : String(r.type);
    const legacy = state.legacy ? readLegacy(p, time, at, state) : null;
    if (legacy) return legacy;
    const turn = p.turn_id ? `u:${p.turn_id}` : state.turn;
    switch (type) {
      case 'event_msg/item_completed': return readItem(p, state);
      case 'event_msg/task_started':
        if (state.legacy) return {};
        state.turn = turn;
        return { steps: [{ id: turn, kind: 'user', start: time }] };
      case 'event_msg/task_complete': {
        const failed = !!p.error;
        /** @type {StepPatch[]} */
        const steps = state.legacy || !turn ? [] : [{ id: turn, kind: 'user', end: time, status: failed ? 'error' : 'ok' }];
        if (failed) steps.push({ id: `e:${p.turn_id ?? at}`, kind: 'error', parent: turn, start: time, status: 'error', error: errorType(undefined, asText(p.error).slice(0, 300)), texts: textsOf([['output', p.error]]) });
        return { steps };
      }
      case 'event_msg/turn_aborted':
        return { steps: [...(state.legacy || !turn ? [] : [/** @type {StepPatch} */ ({ id: turn, kind: 'user', end: time, status: 'interrupted' })]),
          { id: `i:${p.turn_id ?? at}`, kind: 'event', name: 'interrupted', parent: turn, start: time, status: 'interrupted' }] };
      case 'event_msg/raw_response_completed': {
        // A request beside the chat, such as the automatic review of a command. It is in no other record.
        const review = p.guardian;
        if (!review) return {};
        const read = readUsage({ response_id: p.response_id, turn_id: review.parent_turn_id, model: review.model, usage: p.token_usage }, time);
        for (const s of read.steps ?? []) { s.name = 'review'; if (review.incomplete_error) { s.status = 'error'; s.error = 'other'; } }
        return read;
      }
      case 'event_msg/thread_settings_applied': return {};
      case 'response_item/function_call':
        return { steps: [{ id: `t:${p.call_id}`, kind: 'tool', name: p.name, parent: state.turn, start: time, texts: textsOf([['input', p.arguments]]) }] };
      case 'response_item/function_call_output':
        return { steps: [{ id: `t:${p.call_id}`, kind: 'tool', end: time, texts: textsOf([['output', plain(p.output)]]) }] };
      case 'response_item/custom_tool_call': return {};
      case 'response_item/custom_tool_call_output':
        return state.legacy ? { steps: [{ id: `t:${p.call_id}`, kind: 'tool', end: time, texts: textsOf([['output', plain(p.output)]]) }] } : {};
      case 'event_msg/user_message':
      case 'event_msg/agent_message':
      case 'event_msg/context_compacted': return {};
      default: return QUIET.has(type) ? {} : { unknown: type };
    }
  },
};
