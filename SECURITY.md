# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **perry-agent** — including cryptographic issues, key/secret leaks, vault integrity bypasses, `perry-automerge.yml` validation bypasses, hook/trust-policy bypasses, or unsafe transcript purging — **please do not disclose it in a public GitHub issue**.

Instead, report it privately via **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab).

Please include:
- A clear description of the issue and affected component/file.
- Steps to reproduce or a minimal proof of concept (without real user secrets).
- The expected vs. actual behavior and potential impact.

## Scope & Honest Threat Model

Before reporting, please review [`docs/PRIVACY.md`](docs/PRIVACY.md) ([RU](docs/ru/PRIVACY.md)) for the documented v1 security boundaries:

- **In scope:** AES-256-GCM / AAD / `scrypt` misuse, wrong-key acceptance, plaintext leakage in `vault/` or git commit messages, secret-flag acceptance in CLI/MCP, unintended work-repo ingestion or purging under `perry-only`, non-additive or non-`blob`/`100644` bypasses in `perry-automerge.yml`, path traversal, and destructive adapter/uninstall bugs.
- **Documented v1 boundaries:** active cloud VMs holding `PERRY_VAULT_KEY` in RAM during a cloud session; host AI apps maintaining their own local transcript logs until purged via `perry transcripts archive --purge-source`; defense-in-depth status of `perry_trust` against an already compromised shell (paired with native approval cards, desktop hooks, and Branch Protection / Ruleset + `CODEOWNERS`).

## Supported Versions

Only the latest release on the default branch receives security fixes during the `0.x` series.
