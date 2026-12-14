# Progress checkpoint: providers sign-in

Branch `providers-signin`. Updated as the work moves. The audit is in
[providers-signin-audit.md](providers-signin-audit.md).

## Baseline, before any change (commit `0b9459c`, Node 20.19.2, this machine)

- `npm test`: 5351 tests, 5347 pass, 3 fail, 1 skipped.
  - `test/mitm-drain.test.js` "a new request on an h2 session that has
    received GOAWAY cannot be made on it" fails alone as well
    (`ERR_HTTP2_GOAWAY_SESSION`).
  - `test/server-drain.test.js` "a client key, scoped or not, cannot drain or
    undrain" fails alone as well (`fetch failed`).
  - `test/stream-failure-failover.test.js` "a refusal every account shares is
    relayed after exactly one hop" failed in the full run and passed alone.
  - None of the three is touched by this work.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

## Steps

- [x] Read the repo rules and the code the change touches
- [x] Audit written
- [x] Provider catalog (`src/provider-catalog.js`)
- [x] Key-based backend sign-in (`src/provider-signin.js`)
- [x] ACP agent registry, client, check and sign-in (`src/acp-command.js`,
      `src/acp-client.js`, `src/acp-agents.js`)
- [x] Control routes (`src/server.js`) and CLI (`src/providers-cli.js`,
      `src/index.js`)
- [x] Tests with fake servers and a fake ACP agent (9 test files, 142 tests)
- [x] `docs/providers.md`, configuration and example config
- [x] All four checks (results below)
- [ ] Dashboard popup. Waits for the dashboard overhaul (PR #89) to merge.
      No dashboard file is touched until then
- [ ] README and `docs/accounts.md` mention. Those files are in the overhaul
      too, so this waits with the popup
- [x] Review rounds. All three done, see below. The round 3 finding was
      fixed afterwards and that fix is unreviewed
- [ ] Pull request. Opened as a draft, labelled `needs-human-review`

## Real runs

On the development machine, with a throwaway config, `teamclaude acp check`
was run against the installed Grok CLI (`grok agent stdio`) and Cursor's
`agent acp`. Both answered and reported being signed in. No prompt was sent.
Nothing else was run against a real vendor or a real program.

## Review rounds

Reviewer: Codex `gpt-6-astra`, effort `high`. The change is large, so up to
three rounds.

### Round 1, on commit `c856eed`

Seven blocking findings. All seven are fixed, each with a test that fails
without the fix. The details are in the audit under "Changes after the first
review".

1. `teamclaude accounts` sent vendor keys to Anthropic's profile address.
   Fixed in `src/index.js`.
2. A wrapper that exits left the agent running. Fixed in `src/acp-client.js`.
3. Credentials among a command's arguments reached the log, which a client
   key can read. Fixed in `src/acp-command.js` and `src/acp-agents.js`.
4. An agent could print the value of a setting. Fixed in `src/acp-client.js`.
5. Answers piled up when an agent never read them. Fixed in
   `src/acp-client.js`.
6. A cancel during the temporary-folder step was missed. Fixed in
   `src/acp-client.js`.
7. A built-in vendor on this machine skipped the own-address check. Fixed in
   `src/provider-signin.js`.

### Checks after the round 1 fixes (Node 20.19.2, this machine)

- `npm test`: 5481 tests, 5478 pass, 2 fail, 1 skipped. The two failures are
  the `mitm-drain` and `server-drain` tests that fail on the baseline.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

### Round 2, on commit `98fa69b`

The reviewer confirmed the round 1 fixes and found three more blocking
problems. All three are fixed, each with a test. None was disputed. The
details are in the audit under "Changes after the second review".

1. A key in the environment the agent inherits could come back in what the
   agent says. Fixed in `src/acp-client.js` (`inheritedSecrets`).
2. `teamclaude acp check` left its agent running after `SIGTERM` or a closed
   terminal. Fixed in `src/index.js`. `test/cli-acp-signals.test.js` runs the
   real command and sends both signals.
3. Sixteen built-in commands used `npx`, so a check could download packages.
   Each now names an installed program, and the install command is shown as
   text. Fixed in `src/provider-catalog.js`, `src/acp-command.js`
   (`fetchesPackage`), `src/acp-agents.js` and `src/providers-cli.js`.

### Checks after the round 2 fixes (Node 20.19.2, this machine)

- `npm test`, run twice: 5490 tests. Second run: 5487 pass, 2 fail,
  1 skipped. The two failures are the `mitm-drain` and `server-drain` tests
  that fail on the baseline. The first run had one more failure, in
  `test/server-429.test.js`, a file this branch does not change. That test
  passed in the second run and in three runs on its own.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

### Round 3, on commit `132443f`

The reviewer judged all three round 2 fixes adequate and found one more
blocking problem. Three rounds is the limit in `AGENTS.md`, so the pull
request was opened as a draft with this finding open.

1. `src/acp-client.js` kept only the last 4000 characters of what an agent
   writes to its error output, and hid secrets after that cut. When the cut
   fell inside a key, the piece that was left no longer matched the key, so
   it was shown. The reviewer saw a made-up key lose its first character and
   the other 23 appear in the check result.

### After round 3

The owner said to fix the round 3 finding. No reviewer has looked at this
fix, so the pull request stays a draft labelled `needs-human-review`.

- Fixed in `src/acp-client.js` (`stderrTail`): when anything was cut, the
  first line of what is kept is replaced with `[earlier text left out]`.
  `test/acp-client.test.js` cuts a setting's value and an inherited value at
  three places each. Run against the old code, that test showed
  `lain demo value`.
- Found while writing the test, same kind of gap: a value of several lines
  was only known as one piece, and an agent prints it line by line. Each line
  is now hidden by itself (`agentTextCleaner`).

### Checks after the fix (Node 20.19.2, this machine)

- `npm test`: 5493 tests, 5490 pass, 2 fail, 1 skipped. The two failures are
  the `mitm-drain` and `server-drain` tests that fail on the baseline.
- `test/acp-client.test.js` on its own: 32 tests, 32 pass.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.
