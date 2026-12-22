# Contributing to perry-agent

Thank you for helping improve **perry-agent**!

## Development Requirements

- Node.js `>= 22.0.0`
- Zero runtime npm dependencies: code in `src/**` may import **only** Node.js built-ins (`node:*`) and relative local modules. Never add entries to `dependencies` in `package.json`.
- Zero native addons (`node-gyp`).

## Local Setup & Verification

```bash
npm ci
npm run typecheck
npm run build
npm run bundle:workspace
npm test
```

All pull requests should pass TypeScript typechecking, build, workspace bundle regeneration (when `src/**` or `assets/**` changes), and the full test suite (`unit`, `integration`, `assets`, `template`, and `e2e`).

## Core Invariants to Preserve

- **Zero plaintext at rest:** never write user text, task titles, personal facts, or keys into `vault/` filenames, unencrypted payloads, or git commit messages (`perry: sync <ISO>`).
- **No secrets in LLM context:** never add flags or MCP parameters that accept `PERRY_VAULT_KEY`, recovery passphrases, or `.perry` archive passphrases.
- **Defense-in-depth trust:** agent-callable `perry_trust` may check, list, and tighten (`auto -> ask -> deny`) only — never loosen.
- **Core rule budget:** keep [`assets/rules/PERRY_CORE.md`](assets/rules/PERRY_CORE.md) under 4,000 bytes, preserving smart activation and mobile-first formatting.
- **Bilingual docs:** when changing user-facing behavior, install flows, models, connectors, or privacy guarantees, update both English and Russian docs (`README.md` / `README.ru.md`, `docs/*.md` / `docs/ru/*.md`).

## Submitting Changes

1. Open a focused branch with minimal, well-tested changes.
2. Run `npm run typecheck && npm run build && npm run bundle:workspace && npm test`.
3. Never commit `.env`, keys matching `perry_v1_*`, or personal vault contents.
4. For security-sensitive issues, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue.
