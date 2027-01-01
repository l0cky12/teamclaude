# Traces

TeamClaude can collect your own AI conversations from all your computers into one private store that you can search. A trace is one conversation as ordered, nested steps: what you said, each answer from the model, each tool call with its result, and each helper (subagent), with times, models, tokens and errors.

It is off by default. It reads the session files that Claude Code, Codex and Grok already write, and never changes or deletes them. It runs as its own process, so the proxy does not wait for it.

There are two parts:

- **The hub** holds the store. It runs on one computer and needs Node 22.15 or later.
- **A collector** runs on each computer whose conversations you want, and sends what is new to the hub.

## Set it up

On the computer that holds the store:

```sh
teamclaude traces hub-install           # listens on this computer's Tailscale address, port 3470
teamclaude traces add-machine laptop    # prints a link for the computer you name
```

On each computer that collects, the hub's own included:

```sh
teamclaude traces connect               # asks for the link; do not put it on the command line
teamclaude traces exclude client-work   # folders to leave out, before anything is sent
teamclaude traces install               # starts collecting, history first
```

To search from a computer, give it the read link as well. `teamclaude traces read-link` on the hub prints it, and `teamclaude traces connect` takes it.

`install` and `hub-install` write systemd user services. Without systemd, as on macOS and Windows, `install` only turns collecting on; then keep `teamclaude traces collect` running in a terminal or from your own scheduler. `uninstall` turns it off again. A systemd service stops when you log out unless you run `loginctl enable-linger` once.

## Use it

```sh
teamclaude traces status                # what each computer has collected, and what is waiting
teamclaude traces search flaky test     # conversations with both words
teamclaude traces show 42               # one conversation, step by step
teamclaude traces show 42 --json        # the same under OpenTelemetry's names
teamclaude traces delete 42             # delete it, its helpers included
teamclaude traces pause                 # stop on this computer
teamclaude traces resume                # go on; what happened meanwhile is collected too
teamclaude traces uninstall             # remove the services; the store stays
```

A deleted conversation is not collected again. The file the app keeps on the computer is untouched.

A chat you delete in T3 Code stays in the store until you delete it here.

## What is left out

**Excluded folders.** `traces.exclude` holds parts of folder paths, matched in any case. A conversation that ran in such a folder, or used a tool on something in it, is not sent, and neither are its helpers. If a conversation reaches an excluded folder later, the hub drops what it had. In any other conversation, a text that names an excluded folder is replaced by a note. Changing the list applies to conversations already collected too, as long as their files are still on the computer. Delete the others by hand if the change concerns them.

An excluded folder is recognized by its name. Text copied from it by hand into another conversation is not.

**Credentials.** Before a line is sent, the collector replaces API keys, tokens, passwords, cookies, authorization headers and private keys with `[REDACTED]`. It finds them by their known shapes, by the name they are assigned to, and by value for every credential in TeamClaude's own config. It cannot recognize a password that stands in a sentence without a name, and may miss the end of an unquoted one with spaces in it. Delete such a conversation, and change the password.

## Who can read it

- The connection is plain HTTP, so it is allowed only over Tailscale, which encrypts it, or within one computer. The hub refuses to listen anywhere else, and a collector refuses to send anywhere else. Nothing goes to a cloud service.
- Each computer has its own key, which can add conversations and cannot read any. Reading, searching and deleting need the read key.
- `teamclaude traces add-machine` with a name that is already there gives it a new key. The old one stops working.
- The store is a folder only you can open. It is not encrypted on its own, so use disk encryption if someone else could take the disk.

## How it keeps count

The hub remembers how far each file was read, and takes new lines only when they follow on from there. Stopping either side, losing the network or running two collectors leaves no gap and nothing double. A line still being written waits until it is complete. A replaced file is read again from its start. The collector notices that by the end of the part it had read, so a change only in the middle of a file is not seen.

The lines are stored as they were sent, compressed, next to the steps read from them. After an update that reads them better, the steps are built again from the stored lines. Record types TeamClaude has no rule for are kept and counted. `teamclaude traces status` lists them.

The hub removes a conversation when nothing was added to it for `keepDays` days. It takes no more when less than 5 GB is free on its disk.

## What it cannot see

- Conversations an app does not save, such as Claude Code runs with session saving turned off. [Request logging](usage.md#request-logging) sees those if they go through the proxy.
- The apps it has no reader for, such as OpenCode and Cursor.
- A single line over 64 MB. The store gets a note of its size, and the line stays in its file. If an excluded folder's name is in it, the whole conversation is left out.
- A Codex or Grok file that does not say yet whose helper it is. It waits, and counts as waiting in `status`, until that is written.
- Thinking that the provider sends encrypted or shortened. Only what is in the file is collected.

## Settings

All under `traces` in the config. The commands above write them.

| Key | Meaning |
|-----|---------|
| `enabled` | Whether the collector runs here (default `false`) |
| `paused` | Set by `pause` and `resume` |
| `url`, `key` | The hub, and this computer's key for adding to it |
| `readKey` | The key for searching, on computers that search |
| `exclude` | Parts of folder paths to leave out |
| `hub.listen` | The Tailscale address and port the hub listens on. Its presence makes this computer a hub |
| `hub.dir` | Where the store is (default `~/.local/share/teamclaude/traces`) |
| `hub.keepDays` | Days to keep a conversation after its last activity (default `365`) |
| `hub.readKey`, `hub.machines` | The keys the hub accepts |

The JSON names follow [OpenTelemetry's GenAI conventions v0.1.0](https://github.com/open-telemetry/semantic-conventions-genai/tree/v0.1.0). They are still in development, so the version is written into every export. What they have no name for is under `teamclaude.*`.
