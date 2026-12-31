// Claude Code's session files, ~/.claude/projects/<folder>/<session>.jsonl,
// and the helpers a session started, <session>/subagents/agent-<id>.jsonl.
//
// One answer from the model is written as several lines that share a message
// id and repeat its token counts, so usage is merged per id, never added up. A
// forked session starts with a copy of the lines it was forked from, marked
// `forkedFrom`; those belong to the first session and are skipped here.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { errorType, textsOf, timeOf } from './trace-format.js';

/** @typedef {import('./trace-format.js').StepPatch} StepPatch */
/** @typedef {import('./trace-format.js').Reading} Reading */

// Bookkeeping: request copies, UI state and hook notes. Kept as stored lines.
const QUIET = new Set(['api-request', 'api-request-blob', 'api-request-route', 'api-request-shape', 'atis-latch',
  'queue-operation', 'last-prompt', 'mode', 'call-started', 'tools-used', 'agent-name', 'attachment', 'cost-state',
  'session-owner', 'file-history-snapshot', 'summary', 'progress', 'permission-mode', 'relocated', 'worktree-state']);
const QUIET_SYSTEM = new Set(['stop_hook_summary', 'turn_duration', 'local_command', 'informational', 'away_summary']);

/** @param {any} content */
function plain(content) {
  if (!Array.isArray(content)) return content;
  return content.map(b => typeof b?.text === 'string' ? b.text : `[${b?.type ?? 'item'}]`).join('\n');
}

/** @param {any} r @param {import('./trace-format.js').ReadState} state @returns {Reading} */
function readAssistant(r, state) {
  const m = r.message ?? {};
  const time = timeOf(r.timestamp);
  if (r.isApiErrorMessage) {
    return { steps: [{ id: `e:${r.uuid}`, kind: 'error', parent: state.turn, start: time, status: 'error',
      error: errorType(r.apiErrorStatus, `${r.apiErrorType} ${r.error}`), texts: textsOf([['output', plain(m.content)]]) }] };
  }
  if (m.model === '<synthetic>') return {};
  const u = m.usage ?? {};
  const blocks = Array.isArray(m.content) ? m.content : [];
  const id = `m:${m.id}`;
  /** @type {StepPatch[]} */
  const steps = [{
    id, kind: 'model', parent: state.turn, start: time, end: time, model: m.model, effort: r.effort, status: 'ok',
    usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0, reasoning: u.output_tokens_details?.thinking_tokens ?? 0 },
    texts: textsOf(blocks.flatMap((/** @type {any} */ b) => b.type === 'text' ? [/** @type {['output', any]} */ (['output', b.text])]
      : b.type === 'thinking' ? [/** @type {['thinking', any]} */ (['thinking', b.thinking])] : [])),
  }];
  for (const b of blocks) {
    if (b.type !== 'tool_use') continue;
    steps.push({ id: `t:${b.id}`, kind: 'tool', parent: id, name: b.name, start: time, texts: textsOf([['input', b.input]]) });
  }
  return { steps };
}

/** @param {any} r @param {import('./trace-format.js').ReadState} state @returns {Reading} */
function readUser(r, state) {
  const time = timeOf(r.timestamp);
  const content = r.message?.content;
  const blocks = Array.isArray(content) ? content : [];
  /** @type {StepPatch[]} */
  const steps = [];
  for (const b of blocks) {
    if (b.type !== 'tool_result') continue;
    steps.push({ id: `t:${b.tool_use_id}`, kind: 'tool', end: time, status: r.toolDenialKind ? 'denied' : b.is_error ? 'error' : 'ok',
      texts: textsOf([['output', plain(b.content)]]) });
  }
  if (steps.length) return { steps };
  const text = plain(content);
  if (typeof text === 'string' && text.startsWith('[Request interrupted')) {
    return { steps: [{ id: `i:${r.uuid}`, kind: 'event', name: 'interrupted', parent: state.turn, start: time, status: 'interrupted' }] };
  }
  if (r.isMeta || r.isCompactSummary) return {};
  state.turn = `u:${r.uuid}`;
  return { steps: [{ id: state.turn, kind: 'user', start: time, texts: textsOf([['input', text]]) }] };
}

/** @type {import('./trace-format.js').Adapter} */
export const claude = {
  app: 'claude',
  provider: 'anthropic',
  roots: home => [path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects')],
  identify(relative) {
    const parts = relative.split(path.sep);
    const name = path.basename(relative, '.jsonl');
    if (!relative.endsWith('.jsonl')) return null;
    if (parts.length === 2) return { conversation: name };
    const at = parts.indexOf('subagents');
    return at > 0 && name.startsWith('agent-') ? { conversation: `${parts[at - 1]}/${name}`, parent: parts[at - 1] } : null;
  },
  beside(file) {
    if (!path.basename(file).startsWith('agent-')) return {};
    try {
      const meta = JSON.parse(readFileSync(file.replace(/jsonl$/, 'meta.json'), 'utf8'));
      return { title: meta.description, parentStep: meta.toolUseId && `t:${meta.toolUseId}`, cwd: meta.worktreePath };
    } catch { return {}; }
  },
  touched(r) {
    const blocks = Array.isArray(r.message?.content) ? r.message.content : [];
    const a = r.attachment ?? {};
    // An attached file has its name apart from its contents, like a tool call.
    return [r.cwd, r.relocatedCwd, r.worktreeSession, r.customTitle, r.aiTitle, r.prRepository, a.filename, a.path, a.planFilePath, a.outputFilePath,
      ...blocks.filter((/** @type {any} */ b) => b?.type === 'tool_use').map((/** @type {any} */ b) => b.input)];
  },
  read(r, _at, state) {
    if (r.forkedFrom) return {};
    const facts = r.cwd && !state.cwd ? { cwd: state.cwd = r.cwd } : undefined;
    if (r.type === 'assistant') return { ...readAssistant(r, state), facts };
    if (r.type === 'user') return { ...readUser(r, state), facts };
    if (r.type === 'custom-title') return { facts: { title: r.customTitle } };
    if (r.type === 'ai-title') return { facts: { title: r.aiTitle } };
    if (r.type === 'pr-link') return { facts: { prs: [`${r.prRepository}#${r.prNumber}`] } };
    if (r.type === 'system') {
      const start = timeOf(r.timestamp);
      if (r.subtype === 'compact_boundary') return { facts, steps: [{ id: `c:${r.uuid}`, kind: 'event', name: 'compaction', parent: state.turn, start }] };
      if (r.subtype === 'model_fallback') return { facts, steps: [{ id: `c:${r.uuid}`, kind: 'event', name: 'model_fallback', parent: state.turn, start }] };
      if (r.subtype === 'api_error') {
        return { facts, steps: [{ id: `e:${r.uuid}`, kind: 'error', name: 'retry', parent: state.turn, start, status: 'error',
          error: errorType(r.error?.status, r.error?.isNetworkDown ? 'network' : '') }] };
      }
      return QUIET_SYSTEM.has(r.subtype) ? { facts } : { facts, unknown: `system/${r.subtype}` };
    }
    return QUIET.has(r.type) ? {} : { unknown: String(r.type) };
  },
};
