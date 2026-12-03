# Owner gates

Items only the owner can do (accounts, devices, money, legal). Decision-only items are decided by Claude and listed in spec §14; the owner may override.

## Done

- [x] Bot created.
- [x] Group created.
- [x] Cloudflare: Wrangler on this machine is logged in (checked 2026-12-02).

## Open: before the spikes

- [x] **BotFather:** `/mybots` → the bot → Bot Settings → **Business Mode** → on.
- [x] **Disposable test group:** private supergroup with **Topics** on. Bot added as **admin** with *Manage Topics*, *Pin Messages* and *Delete Messages*.
- [x] **Tester account:** a second Telegram account (a friend or a spare number) to play the customer. It must not be the owner account.
- [x] **Connect the bot, tester only:** Telegram → Settings → Telegram Business → **Chatbots** → pick the bot, allow *reply to messages*, choose **only selected chats** and select just the tester. This keeps real customers out until go-live.
- [x] **Fill `.env`:** `BOT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`. Type them into the file, never into chat.
- [x] **Run `npm run discover`** with me (available after plan Task 3) to fill `OWNER_USER_ID`, `TEAM_GROUP_ID`, `ALLOWED_CUSTOMER_IDS`.

## Open: Supabase

- [x] If your project is **paused**, restore it (or tell me to, if it is visible to my Supabase connection).
- [x] If your project is **not** visible to my Supabase connection, paste the migration into its SQL Editor when I ask (plan Task 12).

## Open: before go-live

- [ ] Real group: Topics on, bot admin with *Manage Topics* and *Pin Messages*, teammates added as **regular members**, nobody posting anonymously.
- [ ] Change the Chatbots setting from the tester only to your customers, **excluding family and personal chats**.

## End-to-end acceptance checklist (disposable group, test mode)

- [ ] Tester writes → topic created, pinned info card, alert in Internal.
- [ ] Teammate replies in the topic → tester receives it from the owner account. No reaction on success.
- [ ] Photo, document, voice, video note, sticker both directions.
- [ ] Reply-to works both directions; edit works both directions; tester delete shows a note.
- [ ] Owner types on phone → mirrored as "Sent from owner's phone".
- [ ] 24 h after the tester's last message: topic closes with a notice; a send attempt by an admin is dropped and reported in Internal with a link.
- [ ] Tester writes again → topic reopens.
- [ ] Delete the tester's topic, tester writes → a new topic appears.
- [ ] A second account that is not selected under Chatbots writes → nothing happens (`ALLOWED_CUSTOMER_IDS=*`, so the Chatbots setting is the only filter).
- [ ] Wrong webhook secret → rejected.
