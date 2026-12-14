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
- [x] Tests with fake servers and a fake ACP agent (8 test files, 130 tests)
- [x] `docs/providers.md`, configuration and example config
- [x] All four checks (results below)
- [ ] Dashboard popup. Waits for the dashboard overhaul (PR #89) to merge.
      No dashboard file is touched until then
- [ ] README and `docs/accounts.md` mention. Those files are in the overhaul
      too, so this waits with the popup
- [ ] Review rounds. Round 1 done, see below
- [ ] Pull request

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
