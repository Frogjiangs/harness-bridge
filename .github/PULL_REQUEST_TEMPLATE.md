## Summary

<!-- What problem does this PR solve, and what changed? Keep it to one focused problem or one independent improvement. -->

-

## Type of change

- [ ] Bug fix (includes a regression test)
- [ ] Feature or improvement
- [ ] Documentation only
- [ ] Refactor or internal cleanup
- [ ] Build, packaging, or CI

## Related issues

<!-- e.g. Fixes #123, Relates to #456 -->

-

## How this was verified

<!-- List the commands you ran and the result, plus any manual steps in the real DSH panel or T3. If an environment limitation prevented a check, say so plainly. -->

```bash
pnpm run check
pnpm test
```

- Platform(s) tested (Windows / macOS / Linux, plus versions):
- Notes:

## Checklist

### Verification

- [ ] `pnpm run check` passes (host, scripts, and client type-check).
- [ ] `pnpm test` passes (Vitest runs in temp directories / simulation mode only — never against a real `DSH_HOME`, real subscription account, or real workspace).
- [ ] I did not use `desktop-session.mjs --send-once` or any real subscription dispatch in tests or CI.
- [ ] Core modules and pure UI components add **zero runtime (value) imports of `@deepseek-ai/*`** (type-only imports are fine). Host coupling stays in the existing adapter/entry files.
- [ ] No new release-breaking coupling: simulation entry points (`0.1.0-sim.2` modules, tests, fixtures) are not shipped or wired into release packages.

### Security boundaries and redaction

- [ ] **Read-only by default**: first pairing still grants read-only access only; send, cancel, parallel dispatch, route switching, and folder selection still require explicit owner authorization in the DSH panel.
- [ ] **Manual pairing code**: the 6-digit confirmation code is still typed and confirmed by the owner in DSH; T3 cannot confirm pairing or grant permissions on the owner's behalf.
- [ ] **Pending-Review resend gate**: an `uncertain` task still stops the affected session from accepting new tasks; nothing is resent automatically, a new `requestId` does not release the gate, and lifting the pause does not mark the task as succeeded.
- [ ] **Local IPC and path hardening**: no TCP port or network listener is introduced; working-folder and authorization path / symlink validation is preserved.
- [ ] **Sensitive-field redaction**: diagnostics (`doctor.mjs --export`, health reports, traces, errors) still expose whitelisted fields only — no task text, model answers, reasoning content, pairing codes, connection names, session IDs, tokens, or absolute paths.
- [ ] If this PR touches any security boundary above, the description explains the threat model and the tests covering it.

### Hygiene and compatibility

- [ ] No secrets, `.npmrc` credentials, personal paths, real accounts, tokens, real task content, internal tracking codes, logs, build artifacts, `*.tgz`, `.env*`, `node_modules/`, or `DSH_HOME` state are committed or pasted into the PR description or attachments.
- [ ] User-visible changes update the relevant docs (`README.md`, `docs/LIVE-BRIDGE.md`, `docs/DEPLOY.md`, `CHANGELOG.md`).
- [ ] Panel interaction changes include a jsdom test and a redacted screenshot or a description of the interaction path.
- [ ] Cross-platform path, symlink, or deploy changes list the tested platforms (or explicitly note untested ones).
- [ ] Compatibility with DSH 0.3 and 0.4, Windows and POSIX, and Node `^24.22.3 || >=26.13.1` is considered; new tool parameters or response fields are backward compatible.

## Screenshots or recordings (UI changes)

<!-- Attach redacted screenshots or a short recording here. -->

## Notes for reviewers

<!-- Known limitations, follow-ups, or open questions. -->
