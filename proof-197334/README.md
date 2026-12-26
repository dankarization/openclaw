# Reset-aware naming in OpenClaw #197334

Tested 26 December 2026 on Windows with Node 24.24.0. [PR](https://github.com/openclaw/openclaw/pull/197334) · [Source](https://github.com/dankarization/openclaw/commit/ef344b75bf661592110a520cadfd65159c43a5fa) · [Review request](https://github.com/openclaw/openclaw/pull/197334#issuecomment-6805881134)

- Head `ef344b75bf661592110a520cadfd65159c43a5fa`, tree `1a001918f7e1e1fde7c64b1381baf05b70f24147`. The runtime build recorded the same head with clean inputs. The identifier on the candidate screenshots is the local branch.
- Each Gateway ran against a private synthetic state directory and loopback services. An HTTP model fixture emitted fixed names so the comparison and persistence paths could be checked independently of model quality. Telegram used real OpenClaw polling and a loopback Bot API fixture. No Telegram account, Test Server or production state was involved.
- This is a redacted observation record. The only message text shown is synthetic. Database files, profile IDs, absolute paths, runtime configuration, raw packets, logs and connection information are omitted.

## Dashboard in Chrome

I opened the connected chat in a fresh browser profile, submitted `/clear` through the composer and checked the successful `sessions.reset` response. Both resets changed the lifecycle revision while keeping the same physical session ID and name. The next message was sent with the Send button. I compared the visible title with the stored session and inspected the reply in `chat.history`.

| Case | npm 2026.12.21 | PR build |
| --- | --- | --- |
| Continue the garden project | QA Garden | [QA Garden](same.png) |
| Reset before switching subjects | QA Garden | [QA Garden](reset.png) |
| Switch to telescope observations | [QA Garden](stable-2026.12.21.png) | [QA Astronomy](different.png) |

The candidate sent one comparison containing the old title on each new subject check. The release kept the old name without calling the naming model in either case.

## Upgrade and cold restart

I started each published package independently, created two Dashboard sessions and two Telegram topics through the Gateway, then stopped it. I preserved a full copy and checked SHA-256 equality of the copied agent and global SQLite databases before loading the candidate. The fixture endpoints used fresh loopback ports. No title state was backfilled by the test.

| Source package | First start | Cold restart |
| --- | --- | --- |
| 2026.12.17 | Passed | Passed |
| 2026.12.21 | Passed | Passed |

On each start, both Dashboard IDs matched through the API and SQLite. Hashes of ordered history roles and content matched their respective stable snapshots. The generated name and manual label survived. For each Telegram topic I delivered an ordinary user message through polling and waited for a reply. The existing session ID, topic name, cache name and revision stayed intact. No topic edit was sent. One topic had an established, manually selected `New Chat` and neither provenance flag. It remained `New Chat` on both starts.

## Dashboard queue

The opening model response was held while six distinct `chat.send` requests with `queueMode: "collect"` were accepted, then released. I checked the committed user records, SQLite refinement state and synthetic markers in the local model requests.

| Route | User records including opening | Follow-up markers per record | Remaining | Retained excerpts |
| --- | ---: | --- | ---: | ---: |
| Built Gateway, WebSocket operator | 7 | 0, 1, 1, 1, 1, 1, 1 | 0 | 7 |
| Source Gateway, in-process `chat.send` | 2 | 0, 6 | 0 | 7 |
| Source Gateway, six individually rewritten inputs | 2 | 0, 6 | 0 | 7 |
| Source Gateway, attempted aggregate rewrite | 2 | 0, 3 | 3 | 4 |

The first route dispatched six separate turns. In a diagnostic run on the release, the operator turns carried skill authoring, which [requires individual delivery](https://github.com/dankarization/openclaw/blob/ef344b75bf661592110a520cadfd65159c43a5fa/src/auto-reply/reply/queue/envelope.ts#L259-L268). The second route used the normal host dispatcher on a separate source Gateway, with a pass-through input gate. It produced one `followup-collect:` user entry, a single queued model turn containing all six markers, and a subsequent naming comparison containing all six. The first observation window expired before that turn settled. I verified the completed write independently in SQLite after the model calls.

For the third route I used a synthetic `before_message_write` hook. It saw each member once and replaced each original marker with a distinct approved marker. I found one `followup-collect:` entry with all six approved markers and one queued provider turn with all six. The naming comparison included all six approved markers. None of the six original markers appeared in the committed user content, saved excerpts or observed model input.

**The rewritten aggregate remains unverified.** The synthetic write hook observed the three separate members and never saw a combined input to rewrite. The stored aggregate therefore contained the three original markers. Its counter matched unchanged input. This does not establish what would happen to a rewritten aggregate.

The tested [Gateway admission path](https://github.com/dankarization/openclaw/blob/ef344b75bf661592110a520cadfd65159c43a5fa/src/gateway/server-methods/chat-send-input-dispatch.ts#L406-L438) stages the approved inputs. The [collection step](https://github.com/dankarization/openclaw/blob/ef344b75bf661592110a520cadfd65159c43a5fa/src/config/sessions/session-accessor.pending-inputs.ts#L166-L225) binds them to a single aggregate. [SQLite promotion](https://github.com/dankarization/openclaw/blob/ef344b75bf661592110a520cadfd65159c43a5fa/src/config/sessions/session-accessor.sqlite-transcript-message-append.ts#L518-L522) takes the already approved pending message in place of running the write callback again. The controlled transcript tests exercise rewritten aggregate notification separately. I did not change the approval path to force a second hook call.

## Telegram through the loopback Bot API

The regular polling scenario named an implicit new topic, skipped `/model`, counted six subsequent messages from five down to zero and compared all six markers. Two `/reset` commands kept the physical ID. Continuing the same subject kept QA Garden and switching subjects changed it to QA Astronomy.

### Delayed successful edit across another reset

For each topic I established QA Garden, optionally saved the matching label via `sessions.patch`, reset, then sent the telescope task through polling. I held the naming model response until the ordinary bot reply had been sent. The fixture applied the subsequent `editForumTopic` to its remote header immediately and held the HTTP success response. While the socket was open I requested another `sessions.reset`, verified in SQLite that the lifecycle revision advanced on the same session ID and, in the last two cases, delivered a native `forum_topic_edited` update. I waited for its cache write before releasing the HTTP response.

Each case had one outgoing edit, an open connection at release, a finished HTTP 200 response and a cleared cache `labelState`. I sampled the session before removing any fixture label, 3.5 seconds after the response and cache checks. Times are the duration of the HTTP hold.

| Stored label | Native edit | Hold | Fixture header | Cache name | Session `topicName` | `displayName` | `label` | Cache `isNameExplicit` |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- |
| No | No | 853 ms | QA Astronomy | QA Astronomy | QA Astronomy | QA Astronomy | absent | unset |
| Yes | No | 381 ms | QA Astronomy | QA Astronomy | QA Astronomy | QA Astronomy | QA Astronomy | unset |
| No | Yes | 676 ms | QA Native | QA Native | QA Native | QA Astronomy | absent | true |
| Yes | Yes | 655 ms | QA Native | QA Native | QA Native | QA Astronomy | QA Astronomy | true |

**The native edit won for the topic header, cache and session topic name.** The session display name and any stored label continued to show the earlier generated name. A consumer that reads those fields can therefore show a different title. I did not assume that a native topic edit should overwrite a saved session label.

An earlier timing variant requested the second reset while the ordinary reply was still active. The HTTP client timed out before the response could be delivered. Some local values reverted to QA Garden despite the fixture applying the edit. Those attempts are excluded from the four successes. This run does not establish recovery from a lost acknowledgement.

## Limits

- The fixture checks OpenClaw’s polling and HTTP behavior only. The Telegram Test Server userbot run requires a maintainer-approved isolated environment and a leased test identity under the [repository testing rules](https://github.com/openclaw/openclaw/blob/ef344b75bf661592110a520cadfd65159c43a5fa/.agents/skills/openclaw-testing/SKILL.md#L43-L54). That run is outstanding.
- These checks cover the proposed naming policy. Approval of automatic changes to explicit names, storage of excerpts and the new public SDK surface remains a maintainer decision.
