# AVENIX Backend

Node.js + Express + Socket.IO + Prisma + PostgreSQL backend.

## Setup

```bash
npm install
cp env.json.example env.json
npm run db:validate
npm run db:generate
npm run db:push
npm run check
npm run dev
```

API health: `/api/health`  
API docs: `/api/docs`

## Database update

After pulling this update, run `npm install`, `npm run db:generate`, and `npm run db:push` against the configured PostgreSQL database before starting the new code. Back up production data first. The Prisma schema adds the shared DM theme record. This update is additive; use `npm run db:generate` and `npm run db:push` after reviewing the schema. Back up production data before applying schema changes.

## Real-time messaging

Connect to the default Socket.IO endpoint with the user's JWT in `auth.token`. Join a channel using `channel:join`; listen for `message:new`, `message:updated`, `message:deleted`, and `message:reactions`. For reliable retries, send a unique `clientNonce` with each message POST. Reusing the same nonce in the same channel by the same author returns the original message instead of inserting a duplicate. For lower-overhead text sends, emit Socket.IO `message:send` with `{ channelId, content, clientNonce, replyToId? }` and a Socket.IO acknowledgement callback; the acknowledgement is `{ ok: true, message }` or `{ ok: false, error }`. The sender also receives the normal `message:new` broadcast, so the client should deduplicate by message ID/client nonce.

## Notes and Stories

- `GET /api/notes`, `PUT /api/notes/me`, `PATCH /api/notes/me`, `DELETE /api/notes/me`
- `GET /api/stories`, `POST /api/stories`, `PATCH /api/stories/:id`, `DELETE /api/stories/:id`

Both expire after 24 hours. A background cleanup removes expired rows; reads also filter expired records. Stories currently accept an HTTPS media URL; upload media first with the media endpoint and set `expiresInSeconds=86400` for the story media asset so its file is also eligible for cleanup.

## Bot accounts

Create a bot with `POST /api/bots` using a user JWT. The response includes a one-time token in this format: `avenix_bot-token--...`. Store it securely. Regenerate it with `POST /api/bots/:botId/token/regenerate`; all earlier active tokens are revoked.

Create an install link with `POST /api/bots/:botId/install-link`. The signed-in bot owner can fetch their own server list from `GET /api/bots/install/:code/servers` and select a server using `POST /api/bots/install/:code` with `serverId` and a list of permissions. Only servers owned by the signed-in user are eligible.

Bot API base: `/api/bots/v1`. Authenticate with `Authorization: Bot avenix_bot-token--YOUR_TOKEN`. Available scopes include `VIEW_SERVER`, `VIEW_CHANNELS`, `VIEW_MEMBERS`, `READ_MESSAGES`, `SEND_MESSAGES`, `REACT_MESSAGES`, `MANAGE_MESSAGES`, `MANAGE_CHANNELS`, `MODERATE_MEMBERS`, `ADD_MEMBERS`, `KICK_MEMBERS`, `JOIN_VOICE`, `STREAM`, and `CREATE_SERVER`. Bot sockets only subscribe to message events for installations granted `READ_MESSAGES`.

Additional bot operations include message edit/unsend, bump (`BUMP_MESSAGES`), pin/unpin (`MANAGE_MESSAGES`), read receipts, typing indicators, acknowledged Socket.IO message sends, channel create/edit/delete (`MANAGE_CHANNELS`), moderation and member management.

### cURL example

```bash
curl https://YOUR-AVENIX-HOST/api/bots/v1/servers \
  -H "Authorization: Bot avenix_bot-token--YOUR_TOKEN"

curl https://YOUR-AVENIX-HOST/api/bots/v1/servers/SERVER_ID/channels/CHANNEL_ID/messages \
  -H "Authorization: Bot avenix_bot-token--YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"Hello from my AVENIX bot!"}'
```

### Node.js Socket.IO bot client

```js
const { io } = require("socket.io-client");
const bot = io("https://YOUR-AVENIX-HOST/bot", {
  auth: { token: process.env.AVENIX_BOT_TOKEN },
  transports: ["websocket", "polling"]
});
bot.on("connect", () => console.log("Bot connected", bot.id));
bot.on("bot:ready", data => console.log("Installed servers:", data.servers));
bot.on("message:new", message => console.log("New message:", message.content));
```

## Voice and video calls (LiveKit)

This branch adds authenticated LiveKit access-token endpoints. Configure these Render environment variables (or local `env.json`): `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, and optionally `LIVEKIT_TOKEN_TTL_SECONDS` (default 3600).

- DM/group DM: `POST /api/calls/dm/:channelId/token`
- Server voice channel: `POST /api/calls/server/:channelId/token`
- Bot voice participant: `POST /api/bots/v1/servers/:serverId/voice/:channelId/token` with `Authorization: Bot ...`; requires `JOIN_VOICE`, and `STREAM` enables bot publishing.

Each endpoint verifies membership before issuing a short-lived room-scoped token. DM rooms and server voice rooms use separate namespaces. The Android client must connect to LiveKit using the returned `url` and `token`, and use the LiveKit Android SDK for actual audio/video. The server does not proxy media packets. Configure LiveKit/TURN networking and room policies for production. Existing Socket.IO `voice:*` and `stream:*` events remain for backwards compatibility and are signaling-only.

## Shared DM themes

- `GET /api/dm/:channelId/theme`
- `PUT /api/dm/:channelId/theme` with `{ "theme": { "mode": "dark", "accent": "violet" }, "backgroundUrl": "https://..." }`

Only conversation participants can read or change the shared theme. Changes broadcast as `dm:theme:updated` to connected participants. Upload a background with the media endpoint first and pass its HTTPS URL.

## Presence and read receipts

Use Socket.IO `presence:watch` with an array of user IDs (maximum 100); only friends or users sharing a server are authorized. The acknowledgement includes current presence, and updates arrive as `presence:update`. `INVISIBLE` is presented as `OFFLINE` to watchers. Call lifecycle events are `call:invite` (acknowledgement returns a `callId`), `call:incoming`, `call:respond` (`{ callId, accepted }`), `call:response`, and `call:end`; the backend verifies channel/server membership before routing invites. Presence transitions to `OFFLINE` with `lastSeenAt` after the user's last socket disconnects. This in-memory connection count is suitable for a single backend instance; multi-instance deployments should add a shared Socket.IO adapter/presence store (for example Redis).

Read receipts use the existing `POST /api/channels/:channelId/read` and `GET /api/channels/:channelId/read-states` endpoints with `channel:read` socket broadcasts. These are last-read cursors (seen-through timestamp), not per-message delivered receipts. A client can display “Seen” through the returned timestamp for DM participants.

## Profile media storage note

The existing media upload endpoint accepts image/GIF/video profile media. It currently writes to the backend filesystem (`MEDIA_DIR`). Render's local filesystem is ephemeral, so use durable object storage/CDN for production profile videos, GIFs, and backgrounds; this branch does not claim local files are permanent.

Never commit `env.json` or real credentials.


## Bot Developer Platform

See [Bot Developer Guide](docs/BOT_DEVELOPER_GUIDE.md) for the bot lifecycle, install flow, permission scopes, REST API, cURL examples, attachment metadata, and Socket.IO voice/stream signaling. The same authenticated guide is also available as JSON at `/api/bots/developer-docs`.
