# Redline Annotation Plugin for DSH and DS Bot

![Redline review entry example](docs/images/redline-preview.png)

[简体中文](./README.md) | [English](./README.en.md)

This plugin provides Markdown document review in the DSH Web GUI. Standard DSH sessions, DS Bot private chats, and group chats share the same host service and a dedicated review window. Each review window is pinned to the Session ID selected when it opens. The original document remains read-only; annotations are stored alongside it in a `<file>.md.redline.json` sidecar containing a JSON array. Revisions are calculated as SHA-256 of the concatenated UTF-8 document bytes, a NUL byte, and the sidecar bytes.

## Usage

Deliver a `.md` or `.markdown` file through `present` to show a `Review in Redline` card below the chat turn; duplicate paths are merged into a single card. Explicit deliveries take priority over incidental edits. Ordinary DSH sessions may fall back to Markdown changes when the turn has no explicit delivery. Bot private chats require an explicit delivery instead of treating background workspace changes as review documents. Click it to open a dedicated review window showing only the document and its annotations. Select text to add a comment, question, or change request. Annotations can be saved, processed, and submitted individually or in batches.

Annotation messages are sent to the session associated with the card when it was clicked, even if you switch chats afterward. Group-chat sessions follow DS Bot's native group-forwarding flow. Through `GET /api/dsh-redline/group?sessionId=`, group cards collect files that members submitted via `deliverables/presented` after the most recent direct user message. Subsequent internal bot progress or task-relay turns do not discard deliveries that still belong to that request. A new direct user message excludes files from the previous request. If the logs have no direct-user-message timestamp, the start of the latest group turn is used instead. Repeated deliveries within the same request are deduplicated by path. The host reads mounted session events or the persisted logs of idle members. The client shows cards only in the room's latest turn and refreshes the current report to discover late deliveries.

The review page refreshes every 3 seconds and checks the sidecar revision. Before sending, it saves the batch text, pinned Session ID, and submission ID as pending. The server validates the current pending submission and sends it only to that session. A submission is marked as sent only after DSH returns `{accepted:true}`. Failed submissions remain pending and retain the same ID for retries. When multiple windows open the same document, only the most recently opened window can write; earlier windows are read-only. Closing the latest window restores write access to the preceding window.

The current host is the Web GUI. Review cards open a draggable, resizable floating review window inside the DSH interface. Drag its title bar to move it within the application; the chat interface remains usable. The review page loads in a same-origin iframe. The desktop build uses the `dsh-app://app/api/...` proxy, while the regular Web GUI uses `/api/...` on its current origin. The floating window is managed by an application-wide overlay, so switching group chats preserves the open document and its original session binding. Closing the floating window releases document write access.

Group cards appear only in the room's latest turn. Member deliveries are scoped to the most recent actual user message, remain available across subsequent bot-relay updates, and are excluded when a new user message arrives. If a user-message timestamp is unavailable, the start of the latest room turn is used as the boundary. When the client detects a new turn, it does not reuse old cards: it issues a new query with `minTurn`, even if an earlier request is still in flight. Older responses cannot overwrite the newer query's cache. The current turn is refreshed periodically to discover deliveries that arrive later. Cards prioritize DSH's native `deliverables/presented`; only ordinary sessions without an explicit delivery fall back to `workspace/changes`. Change summaries can be read only while their session is active and the corresponding endpoint still provides the summary. Private and group-member cards share an internal-file filter: memory, identity, heartbeat, skill instructions, README/CHANGELOG files and language variants, plus memory, skills, logs, cache/temp and tool-internal directories do not generate cards. Genuine multi-document deliveries are not truncated. Explicitly `present` Bot documents intended for review from a non-internal directory.

## Article filtering for `lq-create` (proposed changes, 2026-11-27)

In the `lq-create` group, Redline entries include only `.md` / `.markdown` articles authored by `lq` whose paths are under `01_成稿` or `02_待发布`. Inspection summaries and collection reports from `lq-X`, reports from other members, and local changes from the current group turn do not generate entries. The server returns an author allowlist and a policy disabling turn-local files; the client filters entries accordingly. Other groups and standard sessions retain their existing behavior.

This section describes proposed code. Test execution and loading these changes in a real GUI have not yet been confirmed; see the validation log.

## Installation and validation

Clone the repository locally. In your profile's `package.json`, add the dependency `"dsh-redline-session": "link:../redline-session"`, and add `dsh-redline-session` to `dsh.profile.bundles`. The example dependency path is relative to the profile directory; adjust it to match your setup. After installation, `GET /api/dsh-redline/health` should return `ok: true`.

The current desktop profile already enables the plugin; refresh the GUI to load the latest client cards. See [VALIDATION.md](./VALIDATION.md) for verification of the actual installation and group-chat binding.

Run the tests with:

```sh
node --test tests/client.test.mjs tests/review.test.mjs tests/review-ui.test.mjs
```

These tests cover cards for automatic changes and explicitly delivered files, review-page syntax, sidecar format compatibility, revision conflicts, preservation of the original document, delivery to the pinned session, duplicate submissions, and per-document write access. The host depends on the `webServer` and `sessionController` services provided by the DSH Web bundle.
