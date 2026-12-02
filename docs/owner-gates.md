# Owner gates

Items only the owner can do (accounts, devices, money, legal). Decision-only items are decided by Claude and listed with the reason; the owner may override.

## Open: owner must do

- [ ] **BotFather:** create the live bot; run `/mybots` → Bot Settings → **Business Mode** → enable. Keep the token private.
- [ ] **BotFather:** create a second, separate **test bot** (also with Business Mode) for development.
- [ ] **Team group:** create a private supergroup, turn on **Topics** (forum), invite the 4 teammates as *regular members*, add the bot as **admin** with *Manage Topics* (and *Delete messages* optional). Send me the group's numeric id (or tell me and I'll read it with `check-setup`).
- [ ] **Connect the bot:** Telegram → Settings → Telegram Business → **Chatbots** → pick the bot, allow *reply to messages*. **Choose which chats the bot can access and exclude your personal chats** (family, friends), otherwise they appear in the team group.
- [ ] **Cloudflare:** run `npx wrangler login` once (or give me an API token set as `CLOUDFLARE_API_TOKEN` in your shell, never in chat).
- [ ] **Supabase:** confirm creating the new Hobby project (Singapore) when I ask.
- [ ] **Secrets:** set with `npx wrangler secret put <NAME>` yourself: `BOT_TOKEN`, `SUPABASE_SECRET_KEY` (I generate `WEBHOOK_SECRET` / `WEBHOOK_PATH_TOKEN` values and tell you how to store them, without printing them in chat).
- [ ] **Final acceptance test** with a friend's Telegram account (see checklist below).

## Decided by Claude 2026-12-02 (override if you disagree)

See spec §14. Short form: Internal topic in the same group; any group member may reply; Singapore Supabase; workers.dev URL; single bot; 90-day retention; plain-text relay; English strings.

## End-to-end acceptance checklist (run on the test bot first)

- [ ] New customer writes → topic created, pinned info card, alert in Internal.
- [ ] Teammate replies in the topic → customer receives it from the owner account.
- [ ] Photo, document, voice, video note, sticker both directions.
- [ ] Reply-to works both directions; edit works both directions; customer delete shows a note.
- [ ] Owner types on phone → mirrored as "Sent from owner's phone".
- [ ] 24 h after last customer message: topic closes with a notice; send attempt (by admin) is dropped with 👎.
- [ ] Customer writes again → topic reopens.
- [ ] Bad webhook secret → rejected. Wrong group → ignored.
