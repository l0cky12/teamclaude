// The systemd units that keep the trace collector and the trace hub running.
// Apart from the proxy's own unit, so either can stop, fail or use a disk
// without a request noticing, and at low priority for the same reason.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { resolveExec, systemdQuote, systemdUnitPath } from './service.js';

/** @typedef {'hub'|'collect'} Role */
/** @typedef {(args: string[]) => { code: number|null, out: string }} Systemctl */

/** @type {Systemctl} */
const systemctl = args => {
  const r = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};

export const hasSystemd = () => systemctl(['--version']).code === 0;

/** @param {Role} role */
const unitName = role => `teamclaude-traces-${role}.service`;
/** @param {Role} role @param {string} home */
const unitPath = (role, home) => path.join(path.dirname(systemdUnitPath(home)), unitName(role));

/** @param {Role} role @param {{ node: string, entry: string }} exec @param {string|null} configPath */
export function renderTraceUnit(role, { node, entry }, configPath) {
  return `[Unit]
Description=TeamClaude trace ${role === 'hub' ? 'hub' : 'collector'}
StartLimitIntervalSec=0

[Service]
ExecStart=${systemdQuote(node)} ${systemdQuote(entry)} traces ${role}
${configPath ? `Environment=${systemdQuote(`TEAMCLAUDE_CONFIG=${configPath}`)}\n` : ''}Restart=always
RestartSec=30
UMask=0077
Nice=15
IOSchedulingClass=idle

[Install]
WantedBy=default.target
`;
}

/** @param {Role} role @param {{ configPath?: string|null, home?: string, run?: Systemctl, exec?: { node: string, entry: string } }} [options] */
export async function installTraceUnit(role, { configPath = null, home = homedir(), run = systemctl, exec = resolveExec() } = {}) {
  const file = unitPath(role, home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, renderTraceUnit(role, exec, configPath));
  for (const args of [['daemon-reload'], ['enable', unitName(role)], ['restart', unitName(role)]]) {
    const r = run(args);
    if (r.code !== 0) throw new Error(`systemctl --user ${args.join(' ')} failed: ${r.out}`);
  }
  return file;
}

/** @param {Role} role @param {{ home?: string, run?: Systemctl }} [options] */
export async function uninstallTraceUnit(role, { home = homedir(), run = systemctl } = {}) {
  const file = unitPath(role, home);
  if (!existsSync(file)) return false;
  const r = run(['disable', '--now', unitName(role)]);
  if (r.code !== 0) throw new Error(`systemctl --user disable failed: ${r.out}`);
  await rm(file);
  run(['daemon-reload']);
  return true;
}
