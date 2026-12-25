---
name: perry-files-docs
description: Catalog approved local documents with metadata, tags, and encrypted digests, and gate file moves or deletions with trust checks.
---

# Perry Files & Documents

Use this skill to organize, index, search, and summarize documents from folders the user explicitly approved — without duplicating large binary files into the Git vault.

## Files Index (`perry_files_index`)
- `register` — store metadata and a compact encrypted digest (`id`, `path`, `title`, `tags`, `digest`, `mime_type`, `size_bytes`, `registered_at`).
- `search` — find indexed files quickly (`query`, optional `tag`, `limit`) before scanning disk.
- `remove` — drop an entry from the index (`id`) when a file moves away or should no longer be tracked (this does not delete the actual file).

Only index folders the user approved. Never crawl unrelated work repos, browser profiles, SSH keys, or `.env` files, and never paste secrets into `digest`.

## Organizing & Deleting Files (Trust-Gated)
- Reading and summarizing approved files is `read_only` (`auto`).
- Moving, renaming, or reorganizing files requires `perry_trust` (`check`) with `category: "file_organize"` (default `ask`).
- Deleting files requires `perry_trust` (`check`) with `category: "file_delete"` (default `ask`).
- Whenever `perry_trust` returns `ask`, call `perry_approvals` (`request`) first, show a 4-line preview (action, exact path(s), reversible or permanent impact, confirm prompt), wait for explicit human approval, and finish with `perry_approvals` (`record_outcome`).

## Mobile Output
- Default to 1–4 natural sentences with zero internal plumbing jargon. When listing matches, show compact bullets (title, short 1-line summary, path hint, last tag/date), capped at 5–7 items unless the user asks for more.
