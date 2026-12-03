# Changelog

## 0.3.0 — 2026-12-03

### Added

- `reconnect_account` tool: force an account to reconnect immediately from any state, including `suspended`.
- `get_new_mail`: top-level `cache_state` (`cold` / `warm`) and `stale`, plus `cache_state`, `stale` and `poller_error` per account under `freshness`. A call on a cold cache waits up to 15 s for the first poll.
- `read_message` / `read_messages`: `links` array (`[{ text, url }]`) from the HTML part, deduplicated, in document order. URLs are returned verbatim and never followed.
- `download_attachment`: `save_path` writes the decoded file to disk and returns `saved_to` instead of base64. Saves are confined to the new `attachments_dir` config setting and never overwrite.
- `list_accounts`: `last_error` / `last_error_at` are now populated for `reconnecting` accounts with a stock reason (e.g. `DNS lookup failed`).

### Changed

- `format: "full"` on `read_message` / `read_messages` now returns the raw message source (headers plus undecoded MIME parts, capped at 1 MB). Use `truncated` with a large `max_chars` for complete decoded text.
- `include_keywords` / `exclude_keywords` on `search_messages` are applied client-side against message flags; `max_results` is applied after filtering.

### Fixed

- Keyword filters matched nothing on iCloud (`include_keywords` returned `[]`, `exclude_keywords` returned everything) and were silently dropped on servers reporting empty `PERMANENTFLAGS` for read-only mailboxes.
- Idle connections were closed by the socket timeout every 90 s, causing constant reconnects. A NOOP heartbeat now keeps them alive and detects dead connections.
- The background poller could freeze permanently when one command never returned. Polls are now per-account, concurrent, time-limited, and retried within 30 s.
- The reconnect loop could stall on a `connect()` that never settled, or exit after an unexpected error while still reporting `reconnecting`.
