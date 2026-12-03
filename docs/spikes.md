# Spike results

Record OK or FAIL, the date, and the exact Telegram error text where there is one.

| Spike | Question | Result | If it fails |
|---|---|---|---|
| S1 | Can a business-chat file_id be re-sent to the group, and a group file_id to the customer? | | Stop: relaying without downloading files is not possible; redesign with the owner |
| S2 | Do the owner's phone messages arrive, and do our sends echo with sender_business_bot? | | Phone messages missing: drop that feature. Echo without sender_business_bot: dedupe on stored ids before mirroring |
| S3 | Is a send refused after 24 h, and with what error? | | If it succeeds, stop and review the window rules with the owner |
| S4 | Do reply_parameters and edits work through the connection? | | Remove the failing feature from outbound/edits and its tests |
| S5 | Topic create, close, reopen; what can members and admins do in a closed topic? | | Fix bot rights; adjust spec §6.5 |
| S6 | (retired 2026-12-03: reactions removed; failures are reported in Internal) | n/a | |
| S7 | Does sending into a deleted topic fail with "message thread not found"? | | Update isThreadMissing and its test to the real text. If the send lands in General instead, check the returned thread id |
