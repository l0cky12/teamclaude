// The dashboard's Machines page: its styles, its markup, and the functions
// that turn the fleet's readings (machine-fleet.js) into what is on screen.
//
// Like the dashboard's other helpers, the functions are written into the page
// as their source (dashboard.js), so each may use only the others listed in
// MACHINE_HELPERS and the constants in MACHINE_CONSTS. machinesView decides
// every word and is plain data in, plain data out; drawMachines only builds
// elements, as text, never as markup.

/** @typedef {import('./machine-fleet.js').Machine} Machine */
/** @typedef {import('./machine-monitor.js').Snapshot} Snapshot */
/** @typedef {import('./machine-readings.js').Amount} Amount */
/** @typedef {'up'|'down'|'warn'|'idle'} Tone */
/** @typedef {{ text: string, percent?: number, word?: boolean }} Cell  `word`: it is a reason, not a figure */
/**
 * @typedef {{
 *   key: string, name: string, status: string, tone: Tone, note: string, old: boolean, stopped: boolean,
 *   network: string, path: string, cpu: Cell, memory: Cell, disk: Cell, temperature: Cell, uptime: Cell,
 *   running: string, total: string, busy: boolean, history: (number|null)[], facts: [string, string][],
 * }} MachineRow
 * @typedef {{ key: string, label: string, icon: string, count: string, threads: string, open: boolean, rows: MachineRow[], empty: string }} MachineGroup
 * @typedef {{
 *   key: string, label: string, icon: string, value: string, of: string, note: string,
 *   ticks?: { name: string, status: string, tone: Tone }[], history?: (number|null)[], percent?: number,
 * }} MachineTile  one figure for all machines together; beside it a tick per machine, a line or a bar
 * @typedef {{ tiles: MachineTile[], alerts: string[], groups: MachineGroup[] }} MachinesView
 */

/** A reading older than this is called stale: six rounds were missed. */
const MACHINE_STALE_SECONDS = 60;
const MACHINE_DISK_FULL = 90;

const MACHINE_GROUPS = [
  { key: 'linux', label: 'Linux boxes', icon: 'M3 5h18v11H3zM8 20h8M12 16v4M7 9l2 2-2 2', empty: 'No Linux boxes linked yet.' },
  { key: 'windows', label: 'Windows', icon: 'M4 5l7-1v7H4zM13 4l7-1v8h-7zM4 13h7v7l-7-1zM13 13h7v8l-7-1z', empty: 'No Windows PCs linked yet.' },
  { key: 'macos', label: 'macOS', icon: 'M4 5h16v11H4zM2 20h20', empty: 'No Macs linked yet. Link one and it appears here.' },
  { key: 'vm', label: 'Virtual machines', icon: 'M7 18a4 4 0 010-8 5 5 0 0110-1 4.5 4.5 0 010 9z', empty: 'No virtual machines linked yet.' },
  { key: 'lxc', label: 'LXC containers', icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9', empty: 'No LXC containers linked yet.' },
  { key: 'docker', label: 'Docker containers', icon: 'M3 11h18c0 5-3 8-9 8s-9-3-9-8zM6 11V8h3v3M10 11V8h3v3M10 8V5h3v3M14 11V8h3v3', empty: 'No containers listed. A machine lists its containers once machines.docker is set in its config.' },
  { key: 'unknown', label: 'No details yet', icon: 'M12 3a9 9 0 100 18 9 9 0 000-18M9.5 9.5a2.5 2.5 0 115 0c0 1.7-2.5 2-2.5 4M12 17v.1', empty: '' },
];

export const MACHINE_CONSTS = [
  `var MACHINE_STALE_SECONDS = ${MACHINE_STALE_SECONDS};`,
  `var MACHINE_DISK_FULL = ${MACHINE_DISK_FULL};`,
  `var MACHINE_GROUPS = ${JSON.stringify(MACHINE_GROUPS)};`,
].join('\n');

/** @param {number} n @param {string} word */
function machineCount(n, word) {
  return n.toLocaleString('en-US') + ' ' + word + (n === 1 ? '' : 's');
}

/** "4 seconds", "2 hours": for how long ago. @param {number} seconds */
export function machineAge(seconds) {
  if (seconds < 90) return machineCount(Math.round(seconds), 'second');
  if (seconds < 90 * 60) return machineCount(Math.round(seconds / 60), 'minute');
  if (seconds < 36 * 3600) return machineCount(Math.round(seconds / 3600), 'hour');
  return machineCount(Math.round(seconds / 86400), 'day');
}

/** "12d 4h", for the uptime column. @param {number} seconds */
export function machineUptime(seconds) {
  const m = Math.floor(seconds / 60);
  if (m < 60) return m + 'm';
  if (m < 1440) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  return Math.floor(m / 1440) + 'd ' + Math.floor(m % 1440 / 60) + 'h';
}

/** @param {number} n  0 to 100 */
export function machinePercent(n) {
  return (n > 0 && n < 9.95 ? n.toFixed(1) : String(Math.round(n))) + '%';
}

/** @param {Amount} a  "9.4 of 30.5 GiB" */
export function machineAmount(a) {
  const big = a.total >= 1024 ** 4;
  const size = (/** @type {number} */ n) => {
    const v = n / (big ? 1024 ** 4 : 1024 ** 3);
    return v < 100 ? v.toFixed(1) : String(Math.round(v));
  };
  return size(a.used) + ' of ' + size(a.total) + (big ? ' TiB' : ' GiB');
}

/** "822.1 GiB". @param {number} bytes */
export function machineSize(bytes) {
  const big = bytes >= 1024 ** 4;
  return (bytes / (big ? 1024 ** 4 : 1024 ** 3)).toFixed(1) + (big ? ' TiB' : ' GiB');
}

/**
 * Why a reading is missing, in a sentence.
 * @param {string} what  'cpu', 'memory', 'disk', 'temperature', 'uptime', 'threads' or 'docker'
 * @param {string} reason
 * @param {string} kind
 */
export function machineReason(what, reason, kind) {
  if (reason === 'waiting') return 'The first reading is not in yet.';
  if (reason === 'host-mounts') return 'Docker inside LXC only sees the machine around it. Mount the files listed in docs/machines.md to read this one.';
  if (what === 'temperature') {
    if (reason === 'none') return kind === 'vm' ? 'A virtual machine has no sensor.' : 'No CPU sensor found.';
    if (reason === 'unsupported') return (kind === 'macos' ? 'macOS' : 'Windows') + ' does not offer it without extra software.';
  }
  if (what === 'threads') {
    if (reason === 'none') return 'T3 Code was not found here.';
    if (reason === 'stopped') return 'T3 Code is not running.';
    if (reason === 'schema') return 'This T3 Code version stores threads in a way this proxy does not know.';
    if (reason === 'unsupported') return 'Counting needs Node 22.13 or newer.';
  }
  if (what === 'docker' && reason === 'none') return 'Docker is not running, or its socket is not shared.';
  if (reason === 'denied') return 'No permission to read it.';
  return 'It could not be read.';
}

/**
 * @param {Machine} machine
 * @returns {MachineRow}
 */
export function machineRow(machine) {
  const s = machine.snapshot;
  const kind = s ? s.kind : '';
  const down = machine.state === 'down';
  const stale = machine.state === 'ok' && !!s && s.ageSeconds > MACHINE_STALE_SECONDS;
  const old = down || stale;
  // Docker inside LXC: the one gap in an otherwise good answer that its owner can close.
  const blocked = !!s && s.cpu === 'host-mounts' && s.memory === 'host-mounts';
  const word = { text: '–', word: true };
  /** @param {any} v @returns {Cell} */
  const share = v => {
    const p = v && typeof v === 'object' ? v.used / v.total * 100 : typeof v === 'number' ? v : null;
    return p == null ? word : { text: machinePercent(p), percent: Math.min(100, p) };
  };
  const kinds = /** @type {Record<string, string>} */ ({ linux: 'Linux box', windows: 'Windows PC', macos: 'Mac', vm: 'Virtual machine', lxc: 'LXC container' });
  const paths = { local: 'Local', 'tailscale-direct': 'Tailscale direct', 'tailscale-relayed': 'Tailscale relayed', tailscale: 'Tailscale', lan: 'Local network', remote: 'Internet' };
  const networks = /** @type {Record<string, string>} */ ({ ethernet: 'Ethernet', wifi: 'Wi-Fi', virtual: 'Virtual network' });
  const states = {
    ok: (machine.self ? 'This machine' : kinds[kind]) + (blocked ? '. CPU and RAM need extra Docker mounts, see details' : ''), waiting: 'First readings on the way',
    off: machine.self ? 'Monitoring is off. Turn it on above' : 'Monitoring is off. Turn it on in its own dashboard',
    outdated: 'Its TeamRouter is too old for readings. Update it there', refused: 'Its key is not accepted', error: 'Unreadable answer', checking: 'No answer yet',
    down: machine.seenSeconds == null ? 'Never answered. Check its address in Settings' : 'Seen ' + machineAge(machine.seenSeconds) + ' ago',
  };
  /** @type {[string, string][]} */
  const facts = [];
  if (down) {
    facts.push(['Status', machine.path.online ? 'Tailscale says the computer is on, but its TeamRouter does not answer.'
      : machine.path.online === false ? 'Tailscale says the computer is offline.' : 'Its TeamRouter does not answer. The computer may still be on.']);
    if (machine.seenSeconds == null) facts.push(['Address', 'It has not answered since this TeamRouter started. If it is on, check its address under Settings, Linked instances: one that starts with 172. is often inside its own Docker, where no other computer reaches it.']);
  }
  if (machine.state === 'off') facts.push(['Status', machine.self ? 'Turn monitoring on above.' : 'Open its dashboard and turn on Machines there.']);
  if (machine.state === 'outdated') facts.push(['Status', 'Update TeamRouter on it to see its readings.']);
  if (machine.state === 'refused') facts.push(['Status', 'Check its key under Settings, Linked instances.']);
  if (s) {
    facts.push(['System', s.os + (s.cores ? ', ' + machineCount(s.cores, 'CPU') : '')]);
    if (s.runsOn) facts.push(['Runs on', s.runsOn]);
    /** @param {string} label @param {string} what @param {any} v @param {(v: any) => string} say */
    const fact = (label, what, v, say) => facts.push([label, typeof v === 'string' ? machineReason(what, v, kind) : say(v)]);
    if (typeof s.cpu === 'string') fact('CPU', 'cpu', s.cpu, String);
    fact('RAM', 'memory', s.memory, machineAmount);
    fact('Disk', 'disk', s.disk, machineAmount);
    fact('Temperature', 'temperature', s.temperature, c => Math.round(c) + ' °C' + (kind === 'lxc' || kind === 'vm' ? ', the CPU of the machine it runs on' : ', CPU'));
    if (typeof s.uptimeSeconds === 'string') fact('Uptime', 'uptime', s.uptimeSeconds, String);
    fact('T3 threads', 'threads', s.threads, t => t.running.toLocaleString('en-US') + ' running of ' + t.total.toLocaleString('en-US'));
    if (s.docker !== 'off') fact('Docker', 'docker', s.docker, list => machineCount(list.length, 'container') + ', counted in the figures above');
    facts.push(['Last reading', machineAge(s.ageSeconds) + ' ago']);
  }
  const threads = s && typeof s.threads === 'object' ? s.threads : null;
  return {
    key: machine.name, name: machine.name, old, stopped: false,
    status: down ? 'Down' : machine.state === 'checking' ? 'Checking' : stale ? 'Stale' : 'Up',
    tone: down ? 'down' : machine.state === 'checking' ? 'idle' : stale ? 'warn' : 'up',
    note: stale && s ? 'Read ' + machineAge(s.ageSeconds) + ' ago' : states[machine.state],
    network: s && networks[s.network] || '–', path: paths[machine.path.type],
    // How busy it was is over: only what changes slowly is worth showing late.
    cpu: s && !old ? share(s.cpu) : word, memory: s ? share(s.memory) : word, disk: s ? share(s.disk) : word,
    temperature: !s || old ? word : typeof s.temperature === 'number' ? { text: Math.round(s.temperature) + ' °C' }
      : s.temperature === 'none' ? { text: 'No sensor', word: true } : s.temperature === 'unsupported' ? { text: 'Not offered', word: true } : word,
    uptime: s && !old && typeof s.uptimeSeconds === 'number' ? { text: machineUptime(s.uptimeSeconds) } : word,
    running: threads && !old ? threads.running.toLocaleString('en-US') : '–', total: threads ? threads.total.toLocaleString('en-US') : '', busy: !!threads && !old && threads.running > 0,
    history: s && !old ? s.history : [], facts,
  };
}

/**
 * The rows for one machine's containers. Their resources are part of the
 * machine's own, so no figure anywhere adds the two.
 * @param {Machine} machine
 * @returns {MachineRow[]}
 */
export function containerRows(machine) {
  const s = machine.snapshot;
  if (!s || !Array.isArray(s.docker)) return [];
  const lost = machine.state === 'down' || s.ageSeconds > MACHINE_STALE_SECONDS;
  const word = { text: '–', word: true };
  const names = { up: 'Up', unhealthy: 'Unhealthy', restarting: 'Restarting', paused: 'Paused', stopped: 'Stopped' };
  return s.docker.map(c => {
    const stopped = c.state === 'stopped';
    const cpu = typeof c.cpu === 'number' ? c.cpu : null;
    const memory = typeof c.memory === 'object' ? c.memory : null;
    const network = c.network === 'host' ? 'Host' : /^(default|bridge)$/.test(c.network) ? 'Bridge' : /^container:/.test(c.network) ? 'Shared' : c.network === 'none' ? 'None' : 'Own network';
    /** @type {[string, string][]} */
    const facts = [['Runs on', machine.name + ', which counts it in its own figures'], ['Network', c.network || '–']];
    if (c.since) facts.push([stopped ? 'Stopped' : 'Up', c.since + (stopped ? ' ago' : '')]);
    if (!stopped) facts.push(['CPU', cpu == null ? machineReason('cpu', String(c.cpu), '') : machinePercent(cpu) + ' of the whole machine'], ['RAM', memory ? machineAmount(memory) : machineReason('memory', String(c.memory), '')]);
    facts.push(['Disk and temperature', 'Shared with ' + machine.name]);
    return {
      key: machine.name + '/' + c.name, name: c.name, old: lost, stopped,
      status: lost ? 'Unknown' : names[c.state], tone: lost || stopped || c.state === 'paused' ? 'idle' : c.state === 'up' ? 'up' : 'warn',
      note: 'On ' + machine.name, network, path: 'Via ' + machine.name,
      cpu: cpu == null || lost ? word : { text: machinePercent(cpu), percent: cpu },
      memory: memory ? { text: machinePercent(memory.used / memory.total * 100), percent: Math.min(100, memory.used / memory.total * 100) } : word,
      disk: { text: 'Shared', word: true }, temperature: { text: 'Shared', word: true },
      uptime: stopped || lost || !c.since ? word : { text: c.since.replace(/^About an? /, '1 ').replace(/^(\d+) (mo|[a-z])[a-z]*$/, '$1$2') },
      running: '–', total: '', busy: false, history: [], facts,
    };
  });
}

/**
 * The figures for all machines together. A share is of everything they have
 * between them, so 64 busy cores weigh more than 2 idle ones. A guest whose
 * host is counted too is left out: its use is already part of the host's.
 * @param {Machine[]} machines
 * @returns {MachineTile[]}
 */
export function machineTiles(machines) {
  const rows = machines.map(machineRow);
  const up = rows.filter(r => r.status === 'Up' || r.status === 'Stale').length;
  const down = rows.filter(r => r.status === 'Down').length;
  const live = machines.filter(m => m.state === 'ok' && m.snapshot && m.snapshot.ageSeconds <= MACHINE_STALE_SECONDS);
  /** @param {Machine} m */
  const hostOf = m => {
    const name = m.snapshot ? m.snapshot.runsOn.trim().toLowerCase() : '';
    return name ? live.find(h => h !== m && h.name.trim().toLowerCase() === name) : undefined;
  };
  /** @param {Machine} m @param {Machine[]} counted */
  const within = (m, counted) => {
    const seen = [m];
    for (let h = hostOf(m); h && !seen.includes(h); h = hostOf(h)) {
      if (counted.includes(h)) return true;
      seen.push(h);
    }
    return false;
  };
  /**
   * @param {string} key @param {string} label @param {string} icon
   * @param {(s: Snapshot) => Amount|null} take
   * @param {(all: Amount) => string} say
   * @returns {{ tile: MachineTile, counted: Machine[] }}
   */
  const average = (key, label, icon, take, say) => {
    const read = live.filter(m => m.snapshot && take(m.snapshot));
    const counted = read.filter(m => !within(m, read));
    const all = { used: 0, total: 0 };
    for (const m of counted) {
      const a = m.snapshot && take(m.snapshot);
      if (a) { all.used += a.used; all.total += a.total; }
    }
    if (!all.total) return { tile: { key, label, icon, value: '–', of: '', note: 'No current reading' }, counted };
    const percent = Math.min(100, all.used / all.total * 100);
    // Say so when a machine that is up has no such reading to count.
    const note = say(all) + (read.length < up ? ' · ' + read.length + ' of ' + up + ' online' : '');
    return { tile: { key, label, icon, value: percent.toFixed(1) + '%', of: '', note, percent }, counted };
  };
  const bytes = (/** @type {Amount|string} */ v) => (typeof v === 'object' ? v : null);
  const available = (/** @type {Amount} */ a) => machineSize(Math.max(0, a.total - a.used)) + ' available';
  const cpu = average('cpu', 'Average CPU', 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
    s => (typeof s.cpu === 'number' && s.cores ? { used: s.cpu / 100 * s.cores, total: s.cores } : null), a => machineCount(a.total, 'logical core'));
  const memory = average('memory', 'Average memory', 'M3 7h18v9H3zM7 10v3M12 10v3M17 10v3M6 16v3M10 16v3M14 16v3M18 16v3', s => bytes(s.memory), available);
  const disk = average('disk', 'Average disk', 'M4 6c0-4 16-4 16 0v12c0 4-16 4-16 0zM4 6c0 4 16 4 16 0M4 12c0 4 16 4 16 0', s => bytes(s.disk), available);
  const minutes = Math.max(0, ...cpu.counted.map(m => m.snapshot ? m.snapshot.history.length : 0));
  const history = Array.from({ length: minutes }, (_v, i) => {
    let used = 0, cores = 0;
    for (const { snapshot: s } of cpu.counted) {
      const v = s && s.history[i];
      if (s && v != null) { used += v * s.cores; cores += s.cores; }
    }
    return cores ? used / cores : null;
  });
  let running = 0, total = 0, hosts = 0;
  for (const m of machines) {
    const t = m.snapshot && m.snapshot.threads;
    if (!t || typeof t !== 'object') continue;
    hosts++;
    total += t.total;
    if (live.includes(m)) running += t.running;
  }
  return [
    {
      key: 'online', label: 'Machines online', icon: 'M4 4h16v6H4zM4 14h16v6H4zM8 7v.1M8 17v.1', value: String(up), of: String(rows.length),
      note: down + ' offline' + (up + down < rows.length ? ' · ' + (rows.length - up - down) + ' checking' : ''),
      ticks: rows.map(r => ({ name: r.name, status: r.status, tone: r.tone })),
    },
    {
      key: 'threads', label: 'T3 Code threads', icon: 'M7 8v8M7 8a2 2 0 100-4 2 2 0 000 4M7 20a2 2 0 100-4 2 2 0 000 4M17 8a2 2 0 100-4 2 2 0 000 4M17 8c0 5-10 3-10 8',
      value: hosts ? running.toLocaleString('en-US') : '–', of: hosts ? total.toLocaleString('en-US') : '',
      note: hosts ? 'Running / total · ' + machineCount(hosts, 'host') : 'No current reading',
    },
    { ...cpu.tile, history }, memory.tile, disk.tile,
  ];
}

/**
 * Everything the page says.
 * @param {Machine[]} machines
 * @returns {MachinesView}
 */
export function machinesView(machines) {
  /** @param {Machine} m */
  const isUp = m => m.state !== 'down' && m.state !== 'checking';
  const live = machines.filter(m => m.state === 'ok' && m.snapshot && m.snapshot.ageSeconds <= MACHINE_STALE_SECONDS);
  /** @type {string[]} */
  const alerts = [];
  for (const m of machines) if (m.state === 'down') alerts.push(m.name + ' is down.' + (m.seenSeconds == null ? '' : ' Last seen ' + machineAge(m.seenSeconds) + ' ago.'));
  for (const m of live) {
    const disk = m.snapshot?.disk;
    if (disk && typeof disk === 'object' && disk.used / disk.total * 100 >= MACHINE_DISK_FULL) alerts.push(m.name + '’s disk is ' + Math.round(disk.used / disk.total * 100) + '% full.');
    const list = m.snapshot?.docker;
    if (Array.isArray(list)) for (const c of list) if (c.state === 'unhealthy' || c.state === 'restarting') alerts.push(c.name + ' on ' + m.name + (c.state === 'unhealthy' ? ' is unhealthy.' : ' keeps restarting.'));
  }
  if (alerts.length > 5) alerts.splice(4, alerts.length, 'And ' + (alerts.length - 4) + ' more.');
  const groups = MACHINE_GROUPS.map(g => {
    const mine = machines.filter(m => (m.snapshot ? m.snapshot.kind : 'unknown') === g.key);
    const rows = g.key === 'docker' ? machines.flatMap(containerRows).sort((a, b) => Number(a.stopped) - Number(b.stopped)) : mine.map(machineRow);
    const up = g.key === 'docker' ? rows.filter(r => r.status === 'Up').length : mine.filter(isUp).length;
    let run = 0, total = 0, counted = false;
    for (const m of mine) {
      const t = m.snapshot && m.snapshot.threads;
      if (!t || typeof t !== 'object') continue;
      counted = true;
      total += t.total;
      if (live.includes(m)) run += t.running;
    }
    return {
      key: g.key, label: g.label, icon: g.icon, empty: rows.length ? '' : g.empty, open: g.key !== 'docker', rows,
      count: rows.length ? up + ' / ' + rows.length + ' up' : 'None', threads: counted ? run.toLocaleString('en-US') + ' / ' + total.toLocaleString('en-US') + ' threads' : '',
    };
  }).filter(g => g.rows.length || g.empty);
  return {
    tiles: machineTiles(machines), alerts, groups,
  };
}

/**
 * A line through the readings, broken where a minute has none.
 * @param {(number|null)[]} values
 * @param {number} height
 * @param {number} max
 */
export function machineLine(values, height, max) {
  let d = '', pen = false;
  values.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    const at = (i / Math.max(1, values.length - 1) * 100).toFixed(2) + ' ' + (height - v / max * height).toFixed(2);
    // A lone minute between two gaps is drawn as a dot: a line needs two ends.
    d += pen ? 'L' + at : 'M' + at + 'h.01';
    pen = true;
  });
  return d;
}

/**
 * Draw the figures for all machines together.
 * @param {any} root
 * @param {MachineTile[]} tiles
 * @param {{ el: (tag: string, cls?: string, text?: string) => any, svg: (tag: string, attrs: Record<string, any>, parent?: any) => any }} make
 */
export function drawMachineTiles(root, tiles, make) {
  const { el, svg } = make;
  root.textContent = '';
  tiles.forEach(t => {
    const tile = root.appendChild(el('div', 'mtile ' + t.key));
    const head = tile.appendChild(el('div', 'mtlabel'));
    svg('path', { d: t.icon }, svg('svg', { viewBox: '0 0 24 24', class: 'micon', 'aria-hidden': 'true' }, head));
    head.appendChild(el('span', '', t.label));
    const line = tile.appendChild(el('div', 'mtline'));
    const value = line.appendChild(el('div', 'mtvalue', t.value));
    if (t.of) value.appendChild(el('span', '', ' / ' + t.of));
    if (t.ticks) {
      const ticks = line.appendChild(el('div', 'mticks'));
      ticks.setAttribute('aria-hidden', 'true');
      t.ticks.forEach(m => { ticks.appendChild(el('i', m.tone)).title = m.name + ': ' + m.status; });
    } else if (t.history && t.history.some(v => v != null)) {
      const s = svg('svg', { viewBox: '0 0 100 28', preserveAspectRatio: 'none', class: 'mspark', 'aria-hidden': 'true' }, line);
      svg('path', { d: machineLine(t.history, 28, Math.max(20, ...t.history.map(v => v || 0))) }, s);
    } else if (t.percent != null) {
      const bar = line.appendChild(el('div', 'mbar' + (t.percent >= 90 ? ' bad' : t.percent >= 80 ? ' warn' : '')));
      bar.appendChild(el('i')).style.width = t.percent + '%';
    }
    tile.appendChild(el('div', 'msmall', t.note));
  });
}

/**
 * Draw the list. `memory` keeps what is open and what is pointed at, since a
 * redraw builds the elements anew every few seconds.
 * @param {any} root
 * @param {MachinesView} view
 * @param {{ open: Record<string, boolean>, hover: { key: string, at: number }|null }} memory
 * @param {{ el: (tag: string, cls?: string, text?: string) => any, svg: (tag: string, attrs: Record<string, any>, parent?: any) => any }} make
 */
export function drawMachines(root, view, memory, make) {
  const { el, svg } = make;
  /** @param {string} tag @param {string} cls @param {any[]} [children] */
  const box = (tag, cls, children) => { const n = el(tag, cls); (children || []).forEach(c => n.appendChild(c)); return n; };
  /** @param {string} d @param {string} cls */
  const icon = (d, cls) => { const n = svg('svg', { viewBox: '0 0 24 24', class: cls, 'aria-hidden': 'true' }); svg('path', { d }, n); return n; };
  const chevron = () => icon('M9 5l7 7-7 7', 'mchev');
  /** @param {any} head @param {any} button @param {any} body @param {string} key @param {boolean} open */
  const folds = (head, button, body, key, open) => {
    const show = (/** @type {boolean} */ on) => { button.setAttribute('aria-expanded', String(on)); body.style.display = on ? '' : 'none'; };
    show(memory.open[key] ?? open);
    head.addEventListener('click', () => { memory.open[key] = !(memory.open[key] ?? open); show(memory.open[key]); });
  };
  /** @param {string} label @param {Cell} cell @param {(number|null)[]} [history] */
  const reading = (label, cell, history) => {
    const n = box('div', 'mcell', [el('span', 'mlabel', label), el('div', cell.word ? 'mval msmall' : 'mval', cell.text)]);
    if (history) {
      if (cell.word || !history.some(v => v != null)) return n;
      const s = svg('svg', { viewBox: '0 0 100 20', preserveAspectRatio: 'none', class: 'mspark', 'aria-hidden': 'true' }, n);
      svg('path', { d: machineLine(history, 20, Math.max(20, ...history.map(v => v || 0))) }, s);
    } else if (cell.percent != null) {
      const fill = el('i');
      fill.style.width = cell.percent + '%';
      n.appendChild(box('div', 'mbar' + (cell.percent >= 90 ? ' bad' : cell.percent >= 80 ? ' warn' : ''), [fill]));
    }
    return n;
  };
  /** @param {MachineRow} row */
  const chart = row => {
    if (!row.history.some(v => v != null)) return null;
    const max = Math.ceil(Math.max(20, ...row.history.map(v => v || 0)) / 20) * 20;
    const last = row.history.length - 1;
    const plot = el('div', 'mplot');
    const s = svg('svg', { viewBox: '0 0 100 96', preserveAspectRatio: 'none', class: 'mbig', role: 'img', 'aria-label': 'CPU over the last hour, now ' + row.cpu.text }, plot);
    svg('line', { x1: 0, x2: 100, y1: 48, y2: 48 }, s);
    svg('path', { d: machineLine(row.history, 96, max) }, s);
    const cursor = el('div', 'mcursor'), tip = el('div', 'mtip');
    plot.appendChild(cursor);
    plot.appendChild(tip);
    const point = () => {
      const h = memory.hover && memory.hover.key === row.key ? memory.hover : null;
      cursor.style.display = tip.style.display = h ? '' : 'none';
      if (!h) return;
      const v = row.history[h.at];
      const x = h.at / last * 100;
      tip.textContent = (v == null ? 'No reading' : machinePercent(v)) + ', ' + (h.at === last ? 'now' : last - h.at + ' min ago');
      cursor.style.left = x + '%';
      tip.style.left = x + '%';
      tip.style.transform = 'translateX(' + -x + '%)';
    };
    plot.addEventListener('pointermove', (/** @type {any} */ e) => {
      const r = plot.getBoundingClientRect();
      memory.hover = { key: row.key, at: Math.max(0, Math.min(last, Math.round((e.clientX - r.left) / r.width * last))) };
      point();
    });
    plot.addEventListener('pointerleave', () => { memory.hover = null; point(); });
    point();
    return box('div', 'mchart', [el('div', 'msmall', 'CPU, 0 to ' + max + '%'), plot, box('div', 'maxis msmall', [el('span', '', '1 hour ago'), el('span', '', 'Now')])]);
  };
  root.textContent = '';
  view.groups.forEach(g => {
    const head = box('button', 'mhead', [icon(g.icon, 'micon'), el('b', '', g.label), el('span', 'mcount', g.count), el('span', 'mthreads', g.threads), chevron()]);
    head.type = 'button';
    head.id = 'mg-' + g.key;
    const body = el('div', 'mbody');
    if (g.empty) body.appendChild(el('div', 'mempty', g.empty));
    g.rows.forEach((row, i) => {
      const more = box('button', 'mmore', [chevron()]);
      more.type = 'button';
      more.id = 'mr-' + g.key + '-' + row.key;
      more.setAttribute('aria-label', 'Details for ' + row.name);
      const count = box('div', 'mcell mcountcell', [el('span', 'mlabel', 'T3 threads'), box('div', 'mval', [el('span', row.busy ? 'mrun' : 'mtotal', row.running), el('span', 'mtotal', row.total && ' / ' + row.total)])]);
      const line = box('div', 'mrow', [
        box('div', 'mwho', [el('div', 'mname', row.name), box('div', 'msmall', [el('span', 'mdot ' + row.tone, row.status), el('span', '', ' · ' + row.note)])]),
        box('div', 'mcell', [el('span', 'mlabel', 'Connection'), el('div', 'mval', row.network), el('div', 'msmall', row.path)]),
        reading('CPU', row.cpu, row.history), reading('RAM', row.memory), reading('Disk', row.disk), reading('Temp', row.temperature), reading('Uptime', row.uptime), count, more,
      ]);
      const facts = el('dl', 'mfacts');
      row.facts.forEach(f => { facts.appendChild(el('dt', '', f[0])); facts.appendChild(el('dd', '', f[1])); });
      const big = chart(row);
      const detail = box('div', big ? 'mdetail' : 'mdetail nochart', big ? [big, facts] : [facts]);
      detail.id = 'md-' + g.key + '-' + i;
      more.setAttribute('aria-controls', detail.id);
      folds(line, more, detail, g.key + '/' + row.key, false);
      body.appendChild(box('div', row.old ? 'mach old' : 'mach', [line, detail]));
    });
    folds(head, head, body, g.key, g.open);
    root.appendChild(box('section', 'mgroup', [head, body]));
  });
}

export const MACHINE_HELPERS = [
  machineCount, machineAge, machineUptime, machinePercent, machineAmount, machineSize, machineReason, machineRow, containerRows, machineTiles, machinesView, machineLine, drawMachineTiles, drawMachines,
].map(fn => fn.toString()).join('\n\n');

/** Installs this build, or updates it, for the user who runs it: no root, whoever owns the machine's Node. */
const JOIN_COMMAND = 'npm install -g --prefix ~/.local github:l0cky12/teamclaude && ~/.local/bin/teamclaude join';

export const MACHINES_STYLE = `
  #page-machines { container-type:inline-size; }
  .mtop { display:flex; justify-content:flex-end; margin-bottom:12px; }
  .msetup .line { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:6px 0 14px; }
  .msetup .line input { flex:1 1 220px; min-width:0; font:12px var(--mono); padding:7px 8px; border-radius:6px; border:1px solid var(--line); background:var(--bg); color:var(--text); }
  .msetup .lbl { font-weight:600; }
  #page-machines button { font:inherit; color:inherit; }
  .msum { margin:0 0 16px; color:var(--dim); }
  .mtiles { display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); gap:1px; background:var(--line); border:1px solid var(--line); border-radius:12px; margin-bottom:16px; overflow:hidden; }
  .mtile { grid-column:span 2; background:var(--panel); padding:14px; min-width:0; } .mtile.online,.mtile.threads { grid-column:span 3; }
  .mtlabel { display:flex; gap:7px; align-items:center; font-size:13px; font-weight:600; } .mtlabel .micon { color:var(--accent); }
  .mtile.online .micon { color:var(--ok); } .mtile.threads .micon { color:var(--backend); }
  .mtline { display:flex; align-items:center; justify-content:space-between; gap:12px; height:38px; margin:4px 0 2px; }
  .mtvalue { font-size:27px; font-weight:700; line-height:1; white-space:nowrap; } .mtvalue span { font-size:17px; font-weight:500; color:var(--faint); }
  .mtline > .mspark,.mtline > .mbar,.mticks { flex:0 1 110px; min-width:0; margin:0; } .mtline > .mspark { height:28px; } .mtline > .mbar { height:6px; border-radius:3px; }
  .mticks { display:flex; justify-content:flex-end; gap:2px; height:26px; overflow:hidden; } .mticks i { flex:0 1 4px; min-width:1px; border-radius:1px; background:var(--faint); }
  .mticks .up { background:var(--ok); } .mticks .down { background:var(--bad); height:50%; align-self:flex-end; } .mticks .warn { background:var(--warn); }
  .malert { display:flex; gap:10px; align-items:flex-start; border:1px solid var(--line); background:var(--panel); border-radius:10px; padding:10px 14px; margin-bottom:16px; }
  .malert span { overflow-wrap:anywhere; min-width:0; }
  .micon,.mchev { fill:none; stroke:currentColor; stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round; flex:none; width:18px; height:18px; }
  .malert .micon { color:var(--warn); margin-top:1px; }
  .msetup { border:1px solid var(--line); background:var(--panel); border-radius:12px; padding:18px; margin-bottom:16px; }
  .msetup h2 { margin:0 0 6px; font-size:17px; } .msetup p { margin:0 0 14px; color:var(--dim); max-width:68ch; }
  .mrow,.mcols { display:grid; grid-template-columns:minmax(0,1fr) 92px 66px 50px 50px 58px 58px 72px 16px; gap:10px; align-items:center; padding:0 14px; }
  .mcols { padding-bottom:8px; color:var(--faint); font-size:12px; }
  .mcols :nth-child(8) { text-align:right; }
  .mgroup { background:var(--panel); border:1px solid var(--line); border-radius:12px; margin-bottom:12px; overflow:hidden; }
  .mhead { display:flex; width:100%; align-items:center; gap:10px; padding:11px 14px; background:var(--panel2); border:0; cursor:pointer; text-align:left; min-height:44px; }
  .mhead b { font-size:15px; font-weight:650; } .mcount,.mthreads { color:var(--dim); font-size:13px; } .mthreads { margin-left:auto; text-align:right; }
  .mchev { display:block; width:14px; height:14px; color:var(--faint); transition:transform .15s; }
  [aria-expanded="true"] > .mchev { transform:rotate(90deg); }
  .mhead:focus-visible,.mmore:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
  .mach { border-top:1px solid var(--line); } .mrow { min-height:66px; cursor:pointer; padding-top:8px; padding-bottom:8px; }
  .mrow:hover { background:color-mix(in srgb,var(--panel2) 55%,transparent); }
  .mrow > * { min-width:0; } .mname { font-weight:650; overflow-wrap:anywhere; }
  .msmall { font-size:12px; color:var(--faint); line-height:1.35; overflow-wrap:anywhere; }
  .mlabel { display:none; }
  .mdot { white-space:nowrap; } .mdot::before { content:""; display:inline-block; width:7px; height:7px; border-radius:50%; background:currentColor; margin-right:5px; vertical-align:1px; }
  .mdot.up { color:var(--ok); } .mdot.down { color:var(--bad); } .mdot.down::before { border-radius:1px; } .mdot.warn { color:var(--warn); }
  .mach.old .mcell { opacity:.6; }
  .mbar { height:4px; border-radius:2px; background:var(--track); margin-top:5px; overflow:hidden; } .mbar i { display:block; height:100%; background:var(--accent); }
  .mbar.warn i { background:var(--warn); } .mbar.bad i { background:var(--bad); }
  .mspark { display:block; width:100%; height:20px; margin-top:3px; overflow:visible; }
  .mspark path,.mbig path { fill:none; stroke:var(--accent); stroke-width:1.5; vector-effect:non-scaling-stroke; stroke-linejoin:round; stroke-linecap:round; }
  .mcountcell { text-align:right; } .mrun { font-weight:700; } .mtotal { color:var(--faint); }
  .mmore { background:none; border:0; padding:15px 0; cursor:pointer; }
  .mdetail { padding:4px 14px 16px; display:grid; grid-template-columns:minmax(0,1.5fr) minmax(0,1fr); gap:24px; } .mdetail.nochart { grid-template-columns:minmax(0,1fr); }
  .mplot { position:relative; margin-top:4px; } .mbig { width:100%; height:96px; display:block; border-bottom:1px solid var(--line); } .mbig line { stroke:var(--line); vector-effect:non-scaling-stroke; }
  .maxis { display:flex; justify-content:space-between; margin-top:4px; }
  .mcursor { position:absolute; top:0; height:96px; width:1px; background:var(--faint); pointer-events:none; }
  .mtip { position:absolute; top:0; pointer-events:none; background:var(--panel2); border:1px solid var(--line); border-radius:6px; padding:2px 7px; font-size:12px; white-space:nowrap; }
  .mfacts { margin:0; display:grid; grid-template-columns:auto minmax(0,1fr); gap:4px 14px; font-size:13px; align-content:start; } .mfacts dt { color:var(--faint); } .mfacts dd { margin:0; overflow-wrap:anywhere; }
  .mempty { padding:13px 14px; border-top:1px solid var(--line); color:var(--dim); font-size:13px; }
  .mfoot { color:var(--faint); font-size:12px; margin:14px 0 0; } .mfoot .btn { margin-left:8px; }
  @container (min-width:900px) { .mtiles { grid-template-columns:repeat(5,minmax(0,1fr)); } .mtiles .mtile { grid-column:auto; } }
  @container (min-width:900px) { .mrow,.mcols { grid-template-columns:minmax(0,1fr) 140px 120px 84px 84px 74px 72px 90px 16px; gap:18px; } }
  @container (max-width:660px) {
    .mcols { display:none; } .mlabel { display:block; font-size:12px; color:var(--faint); }
    .mrow { grid-template-columns:repeat(3,minmax(0,1fr)); padding:12px 14px; gap:12px; align-items:start; }
    .mwho { grid-column:1 / 3; } .mmore { grid-column:3; grid-row:1; justify-self:end; padding:8px 0 15px 24px; }
    .mcountcell { text-align:left; } .mdetail { grid-template-columns:minmax(0,1fr); }
  }
  @container (max-width:520px) { .mtiles { grid-template-columns:repeat(2,minmax(0,1fr)); } .mtiles .mtile { grid-column:auto; } .mtiles .online { grid-column:span 2; } }
  @media (prefers-reduced-motion:reduce) { .mchev { transition:none; } }
`;

export const MACHINES_MARKUP = `
    <section id="page-machines" style="display:none">
      <div class="mtop"><button id="machAdd" class="btn" type="button" aria-expanded="false" aria-controls="machAddBox">Add a machine</button></div>
      <div id="machAddBox" class="msetup" style="display:none"></div>
      <p id="machSum" class="msum"></p>
      <div id="machTiles" class="mtiles" style="display:none"></div>
      <div id="machSetup" class="msetup" style="display:none">
        <h2>Watch this machine</h2>
        <p>TeamRouter can read this computer's CPU, RAM, disk, temperature and uptime every 10 seconds, and count its T3 Code threads. It only reads. Linked machines are turned on from their own dashboards.</p>
        <button id="machOn" class="btn primary" type="button">Turn on</button>
      </div>
      <div id="machAlert" class="malert" style="display:none"><svg class="micon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l10 18H2zM12 10v4M12 17v.5"/></svg><span id="machAlertText"></span></div>
      <div id="machCols" class="mcols" aria-hidden="true"><span>Machine</span><span>Connection</span><span>CPU</span><span>RAM</span><span>Disk</span><span>Temp</span><span>Uptime</span><span>T3 threads</span><span></span></div>
      <div id="machList"></div>
      <p id="machFoot" class="mfoot" style="display:none">Threads are running / total. A container's use is part of the machine it runs on.<button id="machOff" class="btn" type="button">Turn off here</button></p>
    </section>
`;

/** The page's own part of the dashboard script: it asks, and hands the answer to the functions above. */
export const MACHINES_SCRIPT = `
  var mach = { data: null, inFlight: false, saving: false, problem: '', memory: { open: {}, hover: null } };

  function pollMachines() {
    if (mach.inFlight || (peer && !peerChecked)) return;
    mach.inFlight = true;
    fetch(at('/teamclaude/machines'), { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        if (res.status === 403) { mach.data = null; mach.problem = 'Only the operator of this proxy can see its machines. A client key cannot.'; return null; }
        if (res.status === 404) { mach.data = null; mach.problem = 'This proxy is an older version with no machine monitoring. Update it to see its machines.'; return null; }
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (d) { if (d) { mach.data = d; mach.problem = ''; } })
      .catch(function (e) { mach.problem = 'Could not read the machines (' + e.message + ').' + (mach.data ? ' Showing the last answer.' : ''); })
      .finally(function () { mach.inFlight = false; renderMachines(); });
  }

  function renderMachines() {
    if (currentPage !== 'machines') return;
    var list = mach.data ? mach.data.machines : [];
    var view = machinesView(list);
    var self = list.filter(function (m) { return m.self; })[0];
    byId('machSum').textContent = mach.problem || (mach.data ? '' : 'Reading the machines…');
    byId('machSum').style.display = byId('machSum').textContent ? '' : 'none';
    byId('machTiles').style.display = mach.data ? '' : 'none';
    drawMachineTiles(byId('machTiles'), view.tiles, { el: el, svg: svgEl });
    byId('machSetup').style.display = self && self.state === 'off' ? '' : 'none';
    byId('machFoot').style.display = mach.data ? '' : 'none';
    byId('machOff').style.display = self && self.state !== 'off' ? '' : 'none';
    byId('machCols').style.display = mach.data ? '' : 'none';
    byId('machAlert').style.display = view.alerts.length ? '' : 'none';
    byId('machAlertText').textContent = displayText(view.alerts.join(' '));
    // The button in use is rebuilt with the rest: put the keyboard back on it.
    var focused = document.activeElement && document.activeElement.id;
    drawMachines(byId('machList'), mach.data ? view : { tiles: [], alerts: [], groups: [] }, mach.memory, { el: el, svg: svgEl });
    if (focused && /^m[gr]-/.test(focused) && byId(focused)) byId(focused).focus({ preventScroll: true });
  }

  function setMachines(on) {
    if (mach.saving) return;
    mach.saving = true;
    fetch(at('/teamclaude/dashboard-setting'), { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': localStorage.getItem(KEY) || '' }, body: JSON.stringify({ setting: 'machines', value: on }) })
      .then(function (res) { return res.ok ? null : res.json().then(function (d) { throw new Error((d.error && d.error.message) || d.error || 'status ' + res.status); }); })
      .then(function () { note('ok', on ? 'Monitoring is on for this machine.' : 'Monitoring is off for this machine.'); })
      .catch(function (e) { note('error', 'Could not change monitoring: ' + e.message); })
      .finally(function () { mach.saving = false; pollMachines(); });
  }

  // Add a machine: the command to run there and the link it asks for. The link
  // holds this proxy's key, so it is read when asked for, shown masked, and
  // gone from the page when the box closes.
  function closeAddMachine() {
    byId('machAddBox').textContent = '';
    byId('machAddBox').style.display = 'none';
    byId('machAdd').setAttribute('aria-expanded', 'false');
    byId('machAdd').textContent = 'Add a machine';
  }
  function openAddMachine() {
    var btn = byId('machAdd'), box = byId('machAddBox'), from = peer;
    btn.disabled = true;
    var headers = { 'x-api-key': localStorage.getItem(KEY) || '' };
    Promise.all([
      fetch(at('/teamclaude/peer-links'), { headers: headers }).then(function (res) { if (!res.ok) throw new Error('status ' + res.status); return res.json(); }),
      postPeerLink('key', {}),
    ]).then(function (got) {
      if (!got[1] || from !== peer) return;
      if (!got[1].ok) throw new Error(got[1].error || 'no proxy key');
      var address = linkSelfOptions(got[0].self, pageOrigin())[0];
      if (!address) throw new Error('this proxy has no address another machine can reach. Set Instance address on the Settings page');
      box.textContent = '';
      box.appendChild(el('h2', '', 'Add a machine'));
      box.appendChild(el('p', '', 'On the new machine you need Node 20 or newer, npm, git, and a network path to this one, such as Tailscale.'));
      snippet(box, '1. Run this there', ${JSON.stringify(JOIN_COMMAND)}, 0);
      snippet(box, '2. Paste this link when it asks. Keep it private: it holds the key of this proxy', instanceLink(address, got[1].key), 0, instanceLink(address, 'masked'));
      box.appendChild(el('p', '', 'The machine appears here within a minute. Run the same command again to update it.'));
      box.style.display = '';
      btn.setAttribute('aria-expanded', 'true');
      btn.textContent = 'Close';
    }).catch(function (e) { note('error', 'Could not prepare the link: ' + e.message + '.'); })
      .finally(function () { btn.disabled = false; });
  }
  byId('machAdd').addEventListener('click', function () { if (byId('machAddBox').style.display === 'none') openAddMachine(); else closeAddMachine(); });
  byId('machOn').addEventListener('click', function () { setMachines(true); });
  byId('machOff').addEventListener('click', function () { setMachines(false); });
`;
