# Machines

The dashboard's **Machines** page shows the computers your linked instances run on: whether each is up, how it is connected, its CPU, RAM and disk use, CPU temperature, uptime, and how many T3 Code threads are working on it. It only reads. Nothing on the page can change a machine.

It is off until you turn it on, once per machine: open that machine's dashboard, choose **Machines**, then **Turn on**. That saves `"machines": { "enabled": true }` in its config and takes effect at once. **Turn off here** stops the readings and forgets them.

A machine appears when it runs TeamClaude, has monitoring on, and is a [linked instance](usage.md#linked-instances) of the dashboard you have open. A computer without TeamClaude cannot be shown.

## Add a machine

1. On the dashboard that should show it, open **Machines** and press **Add a machine**.
2. On the new machine, run the first line it gives you:

   ```sh
   npm install -g --prefix ~/.local github:l0cky12/teamclaude && ~/.local/bin/teamclaude join
   ```

3. Paste the link when it asks. Nothing is shown as you paste. The link holds the other proxy's key, so keep it private. It is not accepted on the command line, where your shell history would keep it.

The new machine needs Node 20 or newer, npm, git, and a network path to the other one, such as Tailscale. No root is needed.

`teamclaude join` checks the link first and changes nothing if it is wrong. Then, on the new machine, it:

- turns monitoring on
- sets `proxy.host` to `0.0.0.0` if the proxy listened only on its own machine. Callers from other machines need its key
- sets `autoUpdate` to `false` if it is not set, because the npm release may not have this page
- installs the [service](usage.md#command-reference) and starts it, on Linux and macOS

Last, it has the other dashboard list this machine, and checks that it can read it. It needs no accounts of its own. The link goes one way: the new machine does not keep the other one's key. To see each machine from the other, [link them both ways](usage.md#linked-instances) instead.

| Option | Meaning |
|---|---|
| `--name <name>` | What the page calls it (default: its host name) |
| `--address <url>` | Where the other machine reaches it, such as `http://100.64.0.2:3456` (default: its Tailscale address, then its LAN one) |

Run the same line again to update that machine. If a proxy already runs there another way, such as in Docker, `join` uses it and installs no service.

**On Windows** there is no service: run `npm install -g github:l0cky12/teamclaude`, then `teamclaude join`. It saves the settings and asks you to start the proxy with `teamclaude server` and run it again.

To take a machine off the page, press **Remove** next to it under **Settings**, **Linked instances**.

## All machines together

The figures at the top of the page cover every machine listed.

| Figure | Meaning |
|---|---|
| Machines online | Machines that answer, of all listed. There is one mark per machine: green is up, amber is stale, short red is down and gray has not answered yet. Point at a mark to see the name |
| T3 Code threads | Threads running now, of all threads |
| Average CPU | Busy cores as a share of all cores. A machine with 64 cores counts 16 times as much as one with 4. The line covers the last hour |
| Average memory | Memory used on all machines, as a share of all their memory |
| Average disk | The same for disks. Each machine adds the one file system its row shows |

Only current readings count. A machine that is down or stale is left out of the averages. When a machine is online but has no current reading to add, the figure says how many do, such as "3 of 4 online".

A virtual machine or LXC container uses its host's CPU, memory and disk. To count them once, set [`runsOn`](#settings) on the guest to the host's name as this page lists it. The guest is then left out of an average that already has its host. Without `runsOn`, both are counted.

## What each reading means

Readings are taken every 10 seconds. Threads and containers are read every 30 seconds. The history lives in memory: it covers the last hour and starts over when the proxy restarts.

| Reading | Meaning | Linux | Windows | macOS |
|---|---|---|---|---|
| Up / Down | Whether its TeamClaude answered within 5 seconds. Down can mean the computer is off or only that TeamClaude is. When Tailscale runs here, the row's details say which | same | same | same |
| Stale | It answers, but its last reading is over a minute old | same | same | same |
| Connection | What the default route uses: Ethernet, Wi-Fi, or Virtual network (a bridge, or a container's own network; it does not mean a virtual machine). Below it, how this dashboard's machine reaches it | `/proc/net/route`, `/sys/class/net` | `Get-NetRoute`, `Get-NetAdapter`, every 5 minutes | `route`, `networksetup`, every 5 minutes |
| CPU | Percent of the whole machine since the last reading, 0 to 100. Waiting for a disk counts as idle | `/proc/stat` | Node's `os.cpus()`. Close to "% Processor Time"; Task Manager shows "Processor Utility", which is higher when the CPU is boosting | `os.cpus()` |
| RAM | Memory that is not available to programs. File cache is not counted | `MemTotal − MemAvailable`, as `free` | total − free | app, wired and compressed memory, from `vm_stat` |
| Disk | One file system: used, as a share of what can be used without root, as `df` prints it | `/` | the system drive | `/` |
| Temperature | The CPU's own sensor, in °C | `coretemp`, `k10temp`, `zenpower` or `cpu_thermal` in `/sys/class/hwmon` | not offered | not offered |
| Uptime | Since the machine started. On Windows, a shutdown with Fast Startup does not reset it | `/proc/uptime` | `os.uptime()` | `os.uptime()` |
| T3 threads | Running / all. Running: a thread with a run in progress, subagents included. All: every thread not deleted or archived | see below | same | same |

A reading that does not exist is shown as `–` or in words, never as 0, and the row's details say why. When a machine goes down, its last RAM, disk and thread figures stay, faded, with how old they are.

**macOS support has not been tried on a Mac.** It is written from Apple's documentation.

A virtual machine or LXC container has no way to know the name of its host. Set it with `runsOn`. Where such a guest can see a CPU sensor, it is the host's, and the page says so.

## When a row has no figures

The row says why, and what to do:

| It says | Do this |
|---|---|
| Monitoring is off | Open that machine's own dashboard, choose **Machines**, then **Turn on** |
| Its TeamRouter is too old for readings | Update it there, then turn monitoring on there |
| Never answered | It has not answered since this TeamRouter started. If the computer is on, check its address under **Settings**, **Linked instances**. An address that starts with `172.` is often the machine's own Docker network, which no other computer can reach. A container published only on `127.0.0.1` cannot be reached either: use `tailscale serve --bg --tcp=3456 tcp://127.0.0.1:3456` there, and link its Tailscale address |
| CPU and RAM need extra Docker mounts | See [Docker inside an LXC container](#docker-inside-an-lxc-container) |

## Settings

These go under `machines` in the config file.

| Key | Meaning |
|---|---|
| `enabled` | Take readings on this machine, and ask each linked instance for its own once a minute, so "last seen" is right (default `false`) |
| `kind` | Which group it is in, when the guess is wrong: `linux`, `windows`, `macos`, `vm` or `lxc` |
| `runsOn` | The name of the machine this one runs on, shown in its details. When that machine is listed too, this one is not added to the [averages](#all-machines-together) again |
| `diskPath` | A path on the file system to show. In a container the default is the one the config file is on |
| `docker` | List this machine's Docker containers: `true` for the usual socket, or the path of one (default off; read the warning below) |
| `t3Home` | T3 Code's folder (default `~/.t3`) |

## T3 threads

The two counts come from T3 Code's database, `userdata/statev2.sqlite`, opened read-only in a separate thread. Only the two numbers are read: no titles, messages or paths. This needs Node 22.13 or newer. The database is T3 Code's own and may change in any release. If this version does not know its layout, the page says so instead of guessing.

## Docker containers

> **Warning:** whoever can use the Docker socket can become root on that machine. Mounting it into a container gives that container, and anyone who breaks into it, the same power. `:ro` on the mount does not change that. TeamClaude only sends two `GET` requests to it (the list, and each container's stats), but leave this off unless you accept the risk.

Set `"docker": true`. If TeamClaude itself runs in Docker, also mount the socket: `-v /var/run/docker.sock:/var/run/docker.sock`.

A container's CPU is its share of the whole machine, where `docker stats` prints a share of one core. Its use is already part of its machine's figures. At most 200 containers are listed, running ones first.

## When TeamClaude runs in Docker

CPU, RAM, uptime and temperature are the host's without any extra mount. Two things need help:

- **Connection:** the container sees its own network, shown as Virtual network. With `--network host` it sees the host's.
- **T3 threads:** mount T3 Code's `userdata` folder read-only, hide its secrets, and set `"t3Home": "/t3"`. Mount the folder, not the one file, because SQLite needs the files beside it:

  ```sh
  -v ~/.t3/userdata:/t3/userdata:ro --tmpfs /t3/userdata/secrets
  ```

  The container can then read the rest of that folder, your conversations included.

To have the page say whether a path is direct or relayed, Tailscale's socket has to be mounted: `-v /var/run/tailscale:/var/run/tailscale:ro`. A process running as root can also change Tailscale's settings through it.

### Docker inside an LXC container

There, `/proc` shows the machine around the LXC container, such as the Proxmox host, so CPU, RAM and uptime are left out instead of being wrong. To read the LXC container's own, mount these:

```sh
-v /sys/fs/cgroup:/host/cgroup:ro \
-v /proc/meminfo:/host/proc/meminfo:ro \
-v /proc/1/stat:/host/proc/1/stat:ro
```

Its CPU is then what the LXC container itself uses, as a share of the CPUs it is given. `top` and `vmstat` inside the container can show more, because they may also count what other guests do on the same CPUs.

## The routes

`GET /teamclaude/machine` answers with this machine's readings, and `GET /teamclaude/machines` with every machine's. Both need the proxy key; a client key is refused. A slow or missing machine does not hold up the answer: its last known state is sent instead.
