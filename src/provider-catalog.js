// The list of providers and coding agents the sign-in popup offers.
//
// "Sign in with X" means one of three different things in this proxy, and the
// catalog exists so each entry says which, in data, instead of the dashboard
// guessing (docs/providers-signin-audit.md has the reasoning):
//
//   signin   a subscription login the proxy already runs (Claude, Codex, Grok)
//   backend  a vendor API that answers Anthropic's Messages format and takes a
//            key. The proxy pools and rotates it like any other account
//   acp      a coding-agent program that speaks the Agent Client Protocol. The
//            proxy keeps its launch command and can start it to read its
//            status. It never sees the agent's own login
//
// An entry may carry more than one (Kimi is a backend and an agent), and
// `unsupported` names what was asked for and cannot be done, with the reason.
// Nothing here is fetched at run time: the addresses and commands were read
// from the vendors' pages and the ACP registry and are shown to the owner
// before anything is saved or started, so a stale one is corrected by hand.

/**
 * @typedef {object} CatalogBackend
 * @property {string} upstream  the base address the account's `upstream` is set to
 * @property {'bearer'|'x-api-key'} auth  the header the vendor documents for the key
 * @property {string} [keyUrl]  where the owner creates a key
 * @property {boolean} [keyOptional]  a server on this machine that takes any key
 * @property {string} [note]
 */

/**
 * @typedef {object} CatalogAcp
 * @property {string[]} command  the argument list that starts the agent
 * @property {string[][]} [alternates]  other spellings of the same command, tried when
 *   the first program is not on PATH (two sources name the binary differently)
 * @property {Record<string, string>} [env]  fixed, public environment the agent needs
 * @property {'vendor'|'third-party'} maker  who publishes the ACP side
 * @property {string} [login]  how the owner signs the agent in, in the agent's own words
 * @property {string} [note]
 */

/**
 * @typedef {object} CatalogEntry
 * @property {string} id
 * @property {string} name
 * @property {string} about  one plain line: what this is
 * @property {boolean} [tile]  shown as a large tile ahead of the searchable list
 * @property {string[]} [aliases]  other names people search by
 * @property {'claude'|'codex'|'grok'} [signin]
 * @property {CatalogBackend} [backend]
 * @property {CatalogAcp} [acp]
 * @property {string} [unsupported]  why the thing asked for cannot be done
 * @property {string} [home]  the vendor's page
 */

/** @type {CatalogEntry[]} */
const ENTRIES = [
  // The tiles, in the order they are shown.
  {
    id: 'claude', name: 'Claude', tile: true, aliases: ['anthropic', 'claude code'],
    about: 'Claude Code subscription. Pooled and rotated by this proxy.',
    signin: 'claude', home: 'https://claude.com/claude-code',
    acp: { command: ['npx', '@agentclientprotocol/claude-agent-acp@0.117.1'], maker: 'vendor' },
  },
  {
    id: 'codex', name: 'Codex', tile: true, aliases: ['openai', 'chatgpt', 'gpt'],
    about: 'ChatGPT subscription for the Codex CLI. Pooled and rotated by this proxy.',
    signin: 'codex', home: 'https://developers.openai.com/codex',
    acp: { command: ['npx', '@agentclientprotocol/codex-acp@2.14.1'], maker: 'vendor' },
  },
  {
    id: 'grok', name: 'Grok', tile: true, aliases: ['xai', 'grok build'],
    about: 'Grok Build subscription. Pooled and rotated by this proxy.',
    signin: 'grok', home: 'https://x.ai',
    acp: { command: ['grok', 'agent', 'stdio'], alternates: [['npx', '@xai-official/grok@1.0.112', 'agent', 'stdio']], maker: 'vendor' },
  },
  {
    id: 'opencode', name: 'OpenCode', tile: true, aliases: ['open code', 'sst'],
    about: 'Open-source terminal coding agent. It keeps its own sign-ins.',
    home: 'https://opencode.ai',
    acp: { command: ['opencode', 'acp'], maker: 'vendor', login: 'opencode auth login' },
  },
  {
    id: 'antigravity', name: 'Antigravity', tile: true, aliases: ['google antigravity', 'agy'],
    about: 'Google\'s agent tool. It signs in with a Google account of its own.',
    home: 'https://antigravity.google',
    acp: {
      command: ['agy', 'acp'], alternates: [['antigravity', 'acp', '--process-per-session']], maker: 'vendor',
      note: 'Google\'s pages name the program agy; the ACP registry names it antigravity. The one found on this machine is used.',
    },
  },
  {
    id: 'muse', name: 'Muse Code', tile: true, aliases: ['meta', 'meta code', 'muse'],
    about: 'Meta\'s terminal coding agent. "Meta Code" is this.',
    home: 'https://dev.meta.ai/docs/muse-code',
    acp: {
      command: ['muse', 'acp'], env: { MUSE_EXPERIMENTAL_ACP: 'on' }, maker: 'vendor', login: 'muse login',
      note: 'Its ACP mode is marked experimental by Meta.',
    },
  },
  {
    id: 'pi', name: 'Pi', tile: true, aliases: ['openpi', 'open pi', 'pi coding agent'],
    about: 'The Pi coding agent from pi.dev. "OpenPi" is most likely this.',
    home: 'https://pi.dev',
    acp: {
      command: ['npx', 'pi-acp@0.0.36'], maker: 'third-party', login: 'run pi, then type /login',
      note: 'Pi has no ACP mode of its own. pi-acp is an adapter by another author and needs pi installed.',
    },
  },

  // Key-based backends: Anthropic's Messages format, so Claude Code can use them.
  {
    id: 'deepseek', name: 'DeepSeek', about: 'DeepSeek model API.',
    home: 'https://platform.deepseek.com',
    backend: { upstream: 'https://api.deepseek.com/anthropic', auth: 'bearer', keyUrl: 'https://platform.deepseek.com/api_keys' },
  },
  {
    id: 'zai', name: 'Z.ai (GLM)', aliases: ['glm', 'zhipu', 'bigmodel', 'z.ai'],
    about: 'GLM models from Z.ai, by key. A third-party GLM agent also exists.',
    home: 'https://z.ai',
    backend: { upstream: 'https://api.z.ai/api/anthropic', auth: 'bearer', keyUrl: 'https://z.ai/manage-apikey/apikey-list' },
    acp: { command: ['npx', 'glm-acp-agent@1.21.0'], maker: 'third-party' },
  },
  {
    id: 'kimi-code', name: 'Kimi Code', aliases: ['kimi', 'moonshot', 'kimi for coding'],
    about: 'Kimi\'s coding subscription, by key, and the Kimi Code agent.',
    home: 'https://www.kimi.com/code',
    backend: { upstream: 'https://api.kimi.com/coding', auth: 'x-api-key', keyUrl: 'https://www.kimi.com/code/console' },
    acp: { command: ['npx', '@moonshot-ai/kimi-code@2.10.0', 'acp'], maker: 'vendor' },
  },
  {
    id: 'moonshot', name: 'Moonshot (Kimi API)', aliases: ['kimi', 'kimi api'],
    about: 'Moonshot\'s pay-as-you-go API for Kimi models.',
    home: 'https://platform.moonshot.ai',
    backend: { upstream: 'https://api.moonshot.ai/anthropic', auth: 'bearer', keyUrl: 'https://platform.moonshot.ai/console/api-keys' },
  },
  {
    id: 'openrouter', name: 'OpenRouter', about: 'Model router. Model names look like vendor/model.',
    home: 'https://openrouter.ai',
    backend: {
      upstream: 'https://openrouter.ai/api', auth: 'bearer', keyUrl: 'https://openrouter.ai/settings/keys',
      note: 'This key serves requests. The OpenRouter key under Settings is a different one that only reads spending.',
    },
  },
  {
    id: 'nanogpt', name: 'NanoGPT', aliases: ['nano-gpt', 'nano gpt'], about: 'NanoGPT subscription or balance, by key.',
    home: 'https://nano-gpt.com',
    backend: { upstream: 'https://api.nano-gpt.com/api', auth: 'bearer', keyUrl: 'https://nano-gpt.com/api' },
  },
  {
    id: 'minimax', name: 'MiniMax', about: 'MiniMax model API, by key, and the MiniMax Code agent.',
    home: 'https://platform.minimax.io',
    backend: { upstream: 'https://api.minimax.io/anthropic', auth: 'bearer', keyUrl: 'https://platform.minimax.io' },
    acp: { command: ['npx', '@minimax-ai/code-acp@0.8.8', 'acp'], maker: 'vendor' },
  },
  {
    id: 'alibaba-coding', name: 'Alibaba Coding Plan', aliases: ['qwen', 'dashscope', 'model studio', 'bailian'],
    about: 'Alibaba Cloud Model Studio coding plan, by key.',
    home: 'https://www.alibabacloud.com/product/modelstudio',
    backend: { upstream: 'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic', auth: 'bearer' },
  },
  {
    id: 'fireworks', name: 'Fireworks AI', about: 'Fireworks model API, by key.',
    home: 'https://fireworks.ai',
    backend: { upstream: 'https://api.fireworks.ai/inference', auth: 'bearer', keyUrl: 'https://app.fireworks.ai/settings/users/api-keys' },
  },
  {
    id: 'novita', name: 'Novita AI', about: 'Novita model API, by key.',
    home: 'https://novita.ai',
    backend: { upstream: 'https://api.novita.ai/anthropic', auth: 'bearer', keyUrl: 'https://novita.ai/settings/key-management' },
  },
  {
    id: 'siliconflow', name: 'SiliconFlow', about: 'SiliconFlow model API, by key.',
    home: 'https://siliconflow.com',
    backend: { upstream: 'https://api.siliconflow.com', auth: 'x-api-key', keyUrl: 'https://cloud.siliconflow.com/account/ak' },
  },
  {
    id: 'ollama', name: 'Ollama (this machine)', aliases: ['local'],
    about: 'Models served by Ollama on this machine.',
    home: 'https://ollama.com',
    backend: { upstream: 'http://localhost:11434', auth: 'bearer', keyOptional: true, note: 'Ollama must be running on the machine the proxy runs on.' },
  },
  {
    id: 'lmstudio', name: 'LM Studio (this machine)', aliases: ['lm studio', 'local'],
    about: 'Models served by LM Studio on this machine.',
    home: 'https://lmstudio.ai',
    backend: { upstream: 'http://localhost:1234', auth: 'bearer', keyOptional: true, note: 'LM Studio\'s server must be running on the machine the proxy runs on.' },
  },

  // Coding agents: registered and started over ACP. Their logins stay with them.
  {
    id: 'gemini', name: 'Gemini CLI', aliases: ['google', 'gemini'],
    about: 'Google\'s terminal agent. The Gemini API itself cannot be a backend.',
    home: 'https://github.com/google-gemini/gemini-cli',
    acp: { command: ['npx', '@google/gemini-cli@0.73.0', '--acp'], maker: 'vendor' },
    unsupported: 'The Gemini API answers OpenAI\'s format only, and this proxy does not translate formats. Gemini CLI works as a coding agent.',
  },
  {
    id: 'amp', name: 'Amp', aliases: ['sourcegraph', 'ampcode'],
    about: 'Sourcegraph\'s coding agent, through an adapter.',
    home: 'https://ampcode.com',
    acp: { command: ['amp-acp'], maker: 'third-party', note: 'Amp has no ACP mode of its own. amp-acp is an adapter by another author and must be installed first.' },
  },
  {
    id: 'kiro', name: 'Kiro', aliases: ['aws', 'amazon', 'kiro cli'], about: 'Amazon\'s Kiro CLI agent.',
    home: 'https://kiro.dev',
    acp: { command: ['kiro-cli', 'acp'], maker: 'vendor', login: 'kiro-cli login' },
  },
  {
    id: 'cursor', name: 'Cursor', aliases: ['cursor agent', 'cursor cli'], about: 'Cursor\'s terminal agent.',
    home: 'https://cursor.com/cli',
    acp: { command: ['cursor-agent', 'acp'], alternates: [['agent', 'acp']], maker: 'vendor' },
  },
  {
    id: 'copilot', name: 'GitHub Copilot CLI', aliases: ['github', 'copilot'], about: 'GitHub\'s terminal agent.',
    home: 'https://github.com/features/copilot/cli',
    acp: { command: ['npx', '@github/copilot@1.0.125', '--acp'], maker: 'vendor' },
  },
  {
    id: 'qwen-code', name: 'Qwen Code', aliases: ['qwen', 'alibaba'], about: 'Alibaba\'s terminal agent.',
    home: 'https://github.com/QwenLM/qwen-code',
    acp: { command: ['npx', '@qwen-code/qwen-code@0.29.10', '--acp', '--experimental-skills'], maker: 'vendor' },
  },
  {
    id: 'goose', name: 'Goose', aliases: ['block'], about: 'Block\'s open-source agent.',
    home: 'https://block.github.io/goose',
    acp: { command: ['goose', 'acp'], maker: 'vendor' },
  },
  {
    id: 'cline', name: 'Cline', about: 'The Cline coding agent.',
    home: 'https://cline.bot',
    acp: { command: ['npx', 'cline@3.0.76', '--acp'], maker: 'vendor' },
  },
  {
    id: 'auggie', name: 'Auggie', aliases: ['augment', 'augment code'], about: 'Augment Code\'s terminal agent.',
    home: 'https://www.augmentcode.com',
    acp: { command: ['npx', '@augmentcode/auggie@0.37.0', '--acp'], env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' }, maker: 'vendor' },
  },
  {
    id: 'mistral-vibe', name: 'Mistral Vibe', aliases: ['mistral', 'vibe'], about: 'Mistral\'s terminal agent.',
    home: 'https://mistral.ai',
    acp: { command: ['vibe-acp'], maker: 'vendor' },
  },
  {
    id: 'junie', name: 'Junie', aliases: ['jetbrains'], about: 'JetBrains\' coding agent.',
    home: 'https://www.jetbrains.com/junie',
    acp: { command: ['junie', '--acp=true'], maker: 'vendor' },
  },
  {
    id: 'droid', name: 'Droid', aliases: ['factory', 'factory droid'], about: 'Factory\'s coding agent.',
    home: 'https://factory.ai',
    acp: {
      command: ['npx', 'droid@1.33.0', 'exec', '--output-format', 'acp-daemon'], maker: 'vendor',
      // The registry's own settings: without them the agent updates itself on start.
      env: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' },
    },
  },
  {
    id: 'qoder', name: 'Qoder', about: 'The Qoder CLI agent.',
    home: 'https://qoder.com',
    acp: { command: ['npx', '@qoder-ai/qodercli@1.1.111', '--acp'], maker: 'vendor' },
  },
  {
    id: 'kilo', name: 'Kilo Code', aliases: ['kilocode'], about: 'The Kilo Code CLI agent.',
    home: 'https://kilocode.ai',
    acp: { command: ['npx', '@kilocode/cli@7.8.32', 'acp'], maker: 'vendor' },
  },
  {
    id: 'devin', name: 'Devin', aliases: ['cognition'], about: 'Cognition\'s Devin CLI.',
    home: 'https://devin.ai',
    acp: { command: ['devin', 'acp'], maker: 'vendor' },
  },
  {
    id: 'agoragentic', name: 'Agoragentic', aliases: ['agora', 'triptych'],
    about: 'An agent marketplace and task router. It is not a model provider.',
    home: 'https://agoragentic.com',
    acp: {
      command: ['npx', 'agoragentic-mcp@1.3.0', '--acp'], maker: 'vendor',
      note: 'It sells tasks from other agents and takes payment from a wallet. Read its terms before signing in.',
    },
    unsupported: 'It has no chat endpoint, so it cannot be a pooled backend. It can only be registered as a coding agent.',
  },

  // Asked for or likely to be searched, and not possible.
  {
    id: 'groq', name: 'Groq', about: 'Groq model API.', home: 'https://groq.com',
    unsupported: 'Groq answers OpenAI\'s format only, and this proxy does not translate formats.',
  },
  {
    id: 'xai-api', name: 'xAI API', aliases: ['grok api'], about: 'xAI\'s key-based API.', home: 'https://x.ai/api',
    unsupported: 'xAI has deprecated its Anthropic-format endpoint. Use the Grok tile to sign in with a Grok subscription.',
  },
];

/** Every entry, tiles first. */
export const PROVIDER_CATALOG = Object.freeze(ENTRIES);

/** The id of the entry for a backend whose address the owner types in. */
export const CUSTOM_BACKEND_ID = 'custom';

/**
 * The catalog entry with this id.
 * @param {unknown} id
 * @returns {CatalogEntry|null}
 */
export function catalogEntry(id) {
  if (typeof id !== 'string') return null;
  return PROVIDER_CATALOG.find((e) => e.id === id) || null;
}

/**
 * Entries matching what was typed into the search box: every word must appear
 * in the name, the id or an alias. An empty search lists everything.
 * @param {string} text
 * @param {readonly CatalogEntry[]} [entries]
 * @returns {CatalogEntry[]}
 */
export function searchCatalog(text, entries = PROVIDER_CATALOG) {
  const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...entries];
  return entries.filter((e) => {
    const hay = [e.id, e.name, ...(e.aliases || [])].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * The kinds an entry offers, in the order the popup lists them.
 * @param {CatalogEntry} entry
 * @returns {Array<'signin'|'backend'|'acp'>}
 */
export function entryKinds(entry) {
  /** @type {Array<'signin'|'backend'|'acp'>} */
  const kinds = [];
  if (entry.signin) kinds.push('signin');
  if (entry.backend) kinds.push('backend');
  if (entry.acp) kinds.push('acp');
  return kinds;
}
