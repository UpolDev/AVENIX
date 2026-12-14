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

After pulling this update, run `npm install`, `npm run db:generate`, and `npm run db:push` against the configured PostgreSQL database before starting the new code. Back up production data first. The Prisma schema adds notes, stories, bot accounts, bot tokens, installations, and message idempotency.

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

## Voice and live stream

The Socket.IO server relays voice and stream signaling events. It does not carry production audio/video media itself. A client must implement WebRTC and production deployment requires TURN and typically an SFU (for example, mediasoup/LiveKit/Janus) for scalable multi-viewer streaming. Current stream events: `stream:start`, `stream:signal`, `stream:stop`; received events: `stream:started`, `stream:signal`, `stream:stopped`.

Never commit `env.json` or real credentials.


## Bot Developer Platform

See [Bot Developer Guide](docs/BOT_DEVELOPER_GUIDE.md) for the bot lifecycle, install flow, permission scopes, REST API, cURL examples, attachment metadata, and Socket.IO voice/stream signaling. The same authenticated guide is also available as JSON at `/api/bots/developer-docs`.
