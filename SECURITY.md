# Security Policy

## Reporting a vulnerability

If it could be exploited on a normal, correctly configured Atlas install, do not open a public issue.
[Report it privately](https://github.com/mistermobilka-com/atlas/security/advisories/new) through GitHub's
private vulnerability reporting.

Ideas that harden Atlas but are **not** exploitable go through the
[Security hardening issue form](https://github.com/mistermobilka-com/atlas/issues/new?template=security-hardening.yml).

A problem in NanoClaw itself (containers, mailboxes, channels, the credential gateway) is best reported to
[NanoClaw](https://github.com/nanocoai/nanoclaw/security/advisories/new) as well.

## Security model

- NanoClaw's threat model, trust boundaries and container isolation: [docs/SECURITY.md](docs/SECURITY.md) and
  [docs.nanoclaw.dev/concepts/security](https://docs.nanoclaw.dev/concepts/security).
- What Atlas adds: the dashboard listens on `127.0.0.1` by default or on a Tailscale address, and only the
  logins in `dashboard.allowedLogins` (or the local token) may chat, pause or compact. See
  [atlas.config.md](atlas.config.md) and [docs/ATLAS.md](docs/ATLAS.md).
