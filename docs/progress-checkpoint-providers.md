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
- [ ] Provider catalog
- [ ] Key-based backend sign-in
- [ ] ACP agent registry, client, check and sign-in
- [ ] Control routes and CLI
- [ ] Tests with fake servers and a fake ACP agent
- [ ] `docs/providers.md`, configuration and example config
- [ ] All four checks
- [ ] Dashboard popup (waits for the dashboard overhaul to merge)
- [ ] Review rounds
- [ ] Pull request
