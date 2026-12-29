# Yasta Bot

People share X posts to your bot by DM. Claude can then list, search, open, tag and delete them, including what videos say and what images show.

```
person --DM--> @yourbot --webhook--> this server --> X API (post) --> Gemini (video, images)
Claude --connector + one-time code--> this server --> that person's saves only
```

## Go live

Keys and passwords go in your host's settings or `.env`. Never paste them into a chat.

### 1. Create the bot's X account
- Use a new account that has **never opened encrypted chat**. The server creates its chat keys.
- Allow message requests from **everyone**.
- Turn on the **Automated** label, link it to your main account, and say in the bio that it is a bot. X requires this.

### 2. Create the X developer app
At https://console.x.com, signed in as the bot or your main account:
- Create an app and buy a small amount of credit.
- Turn on OAuth 2.0 as a confidential client (Web App), with **Read, Write and Direct Messages**.
- Copy the Client ID, Client Secret and Bearer Token.

### 3. Get a Gemini key
From Google AI Studio. Use the paid tier before real people join: Google uses free-tier data to improve its products.

### 4. Put the server online
Any host that runs a Dockerfile, gives you an `https://` address, stays on all the time and has a disk that survives restarts.
- Mount the disk at `/data`.
- Set everything in `.env.example` as environment variables, with `DB_PATH=/data/inbox.db`.
- Run **one** copy only. The database is a file.
- `/health` should answer `{"ok":true,...}`.

### 5. Connect the bot
- In the X app, set the callback address to `https://YOUR-ADDRESS/admin/callback`.
- In a browser signed in to X as the bot, open `https://YOUR-ADDRESS/admin` and enter `ADMIN_SECRET`.
- Read the result. Any line starting with `WARNING` needs attention.

### 6. Try it for real
From a different X account, share a post to the bot. Test a text post, a video post, and a post with a note, from an account with encrypted chat and one without. Then follow the bot's reply to add the connector in Claude.

## Basha: LinkedIn posts by Telegram
LinkedIn gives small developers no way to receive DMs, and its rules forbid bots from opening posts. So people send LinkedIn posts to a Telegram bot, along with a screenshot, the text or a screen recording. **Never add code that requests linkedin.com or lnkd.in.**

- It runs in the same process as Yasta, on its own port (8788), address and database (`/data/basha.db`). A startup problem in Basha is logged and does not stop Yasta.
- To turn it on, message @BotFather in Telegram, send `/newbot`, put the token in `.env` as `BASHA_TELEGRAM_TOKEN`, and run `node deploy.mjs`.
- Any setting can be given to Basha alone by adding `BASHA_` in front. It shares the Gemini key and `APP_SECRET`.
- Telegram is free. Bots can open files up to 20 MB.

## What it costs per save
X charges about $0.010 for the incoming DM and $0.005 to read the post, plus $0.015 for each reply. To save money the bot replies to someone's first message and to commands, but not to every save (`ACK_EVERY_SAVE=true` changes that). Gemini and hosting are extra. X bills for every DM received, even over the save limits, so set a spending limit in the X console too.

## Not proven until step 6
The tests use a stand-in for X, so these need a real account:
- what a shared post looks like in a real DM (three known formats are handled)
- receiving the first encrypted message, which carries the chat's key
- message requests from strangers

If a real shared post isn't recognised, the bot replies with help text instead of saving.

## Before opening it to the public
- Read X's developer agreement for storing posts and for charging money. This has not been legally checked.
- X expects deleted posts to be removed when requested. That is manual for now.
- Put real contact details on the privacy page (`src/web/server.ts`).
- Back up `/data` and `APP_SECRET` separately. Without `APP_SECRET` the bot must be reconnected, and its encrypted chats are lost.

## Development
Node 24 or newer.
- `npm install`
- `npm test` runs everything, including the full DM-to-Claude flow
- `npm start` reads `.env`
