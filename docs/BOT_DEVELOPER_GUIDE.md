# AVENIX Bot Developer Guide

This guide describes the bot API added in AVENIX 1.4.

## 1. Bot lifecycle

1. Sign in to AVENIX and create a bot using `POST /api/bots`.
2. Copy the token returned by the create endpoint. It is shown once only.
3. Create an install link with `POST /api/bots/:botId/install-link`.
4. Open the returned `deepLink` in the AVENIX Android app. The app should show the bot owner's servers and let them choose a server and permissions.
5. Connect the bot runtime to Socket.IO namespace `/bot` using the token.
6. Call the REST endpoints under `/api/bots/v1`.

Tokens use the prefix `avenix_bot-token--`. Store them in a secret manager; never put them in a mobile client, public repository, or logs. Regenerating a token revokes the previous token.

## 2. Authentication and IDs

REST requests use:

```http
Authorization: Bot avenix_bot-token--YOUR_TOKEN
Content-Type: application/json
```

Use the real AVENIX `serverId`, `channelId`, `messageId`, and target `userId` in the URL. The bot identity is taken from the token; do not pass a user UID to impersonate the bot. Message records keep both the bot ID and the bot owner's account ID for compatibility with the existing message model.

## 3. Permissions

| Permission | Capability |
|---|---|
| VIEW_SERVER | Read server information |
| VIEW_CHANNELS | List channels |
| VIEW_MEMBERS | List members |
| READ_MESSAGES | Read text history and receive message events |
| SEND_MESSAGES | Send messages and replies |
| REACT_MESSAGES | Add/remove bot reactions |
| BUMP_MESSAGES | Bump a message once per bot |
| MANAGE_MESSAGES | Delete messages |
| MANAGE_CHANNELS | Create, edit, delete channels |
| MODERATE_MEMBERS | Mute members |
| ADD_MEMBERS | Add an existing AVENIX user by UID |
| KICK_MEMBERS | Remove a member by UID |
| JOIN_VOICE | Join a voice channel through the AVENIX SFU |
| STREAM | Publish bot media to a voice channel |
| CREATE_SERVER | Create a server owned by the bot owner |

Grant only the permissions the bot actually needs. A bot can edit and unsend only its own messages with `SEND_MESSAGES`; deleting another author's message and pin/unpin require `MANAGE_MESSAGES`; bumping requires `BUMP_MESSAGES`. Server/member management is permission-gated; the server owner cannot be kicked.

## 4. Core REST examples

Set these variables in your shell:

```bash
BASE_URL="https://YOUR-AVENIX-HOST"
BOT_TOKEN="avenix_bot-token--YOUR_TOKEN"
SERVER_ID="YOUR_SERVER_ID"
CHANNEL_ID="YOUR_TEXT_CHANNEL_ID"
```

### Send a message

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"Hello from my AVENIX bot"}'
```

### Reply to a message

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID/reply" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"This is a threaded reply"}'
```

### Edit a bot message

```bash
curl -X PATCH "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"Updated by my bot"}'
```

### Unsend a bot message

```bash
curl -X DELETE "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID" \
  -H "Authorization: Bot $BOT_TOKEN"
```

### Bump a message

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID/bump" \
  -H "Authorization: Bot $BOT_TOKEN"
```

### Pin or unpin a message

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID/pin" \
  -H "Authorization: Bot $BOT_TOKEN"
curl -X DELETE "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID/pin" \
  -H "Authorization: Bot $BOT_TOKEN"
```

### Mark a channel as read

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/read" \
  -H "Authorization: Bot $BOT_TOKEN"
```

### React to a message

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages/MESSAGE_ID/reactions" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"emoji":"🔥"}'
```

### Send attachments

The bot API accepts up to 10 attachment references per message. Message history includes edit timestamps, pin/bump state, and both user and bot reactions. Upload the actual file through the AVENIX media upload endpoint first, then send its HTTPS URL and metadata. The `type` label can be any short identifier (for example image, video, audio, gif, document, archive, or binary); the MIME type and file extension are retained as metadata, so custom formats are supported.

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels/$CHANNEL_ID/messages" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"Files attached","attachments":[{"url":"https://cdn.example.com/clip.mp4","name":"clip.mp4","mimeType":"video/mp4","type":"video","sizeBytes":2450000},{"url":"https://cdn.example.com/report.pdf","name":"report.pdf","mimeType":"application/pdf","type":"document"}]}'
```

### Create a channel

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/channels" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"bot-updates","type":"TEXT","topic":"Updates from the bot"}'
```

### Add or kick a member

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/members/USER_UID" \
  -H "Authorization: Bot $BOT_TOKEN"
curl -X DELETE "$BASE_URL/api/bots/v1/servers/$SERVER_ID/members/USER_UID" \
  -H "Authorization: Bot $BOT_TOKEN"
```

### Create a server

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers" \
  -H "Authorization: Bot $BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"My bot-created server","description":"Created through the bot API"}'
```

The server is owned by the bot owner, starts with general and voice channels, and the bot is installed into it using the CREATE_SERVER grant.

## 5. Bot Socket.IO connection

Connect to the `/bot` namespace:

```js
const { io } = require("socket.io-client");
const socket = io("https://YOUR-AVENIX-HOST/bot", {
  auth: { token: process.env.AVENIX_BOT_TOKEN },
  transports: ["websocket", "polling"]
});
socket.on("bot:ready", data => console.log("Connected:", data));
socket.on("message:new", message => console.log("New message:", message));
socket.on("typing:start", data => console.log("Typing:", data));
socket.emit("message:send", { serverId: "SERVER_ID", channelId: "CHANNEL_ID", content: "Sent over the bot socket", clientNonce: "unique-request-id" }, ack => console.log("Ack:", ack));
socket.emit("bot:ping");
socket.on("bot:pong", data => console.log(data));
```

With READ_MESSAGES permission the bot receives server message events and can use paginated history (`?limit=50&before=MESSAGE_ID`). The dedicated `/bot` Socket.IO namespace also supports acknowledged `message:send` with `serverId`, `channelId`, `content`, optional `attachments`, `replyToId`, and `clientNonce`; reusing a `clientNonce` safely returns the original message. Bots with SEND_MESSAGES may emit typing:start and typing:stop; bots with READ_MESSAGES receive user typing events and can store channel read receipts. Bots with SEND_MESSAGES may emit typing:start and typing:stop; bots with READ_MESSAGES receive user typing events and can store channel read receipts. Voice and stream event names:

- `voice:join` with `{ serverId, channelId }`
- `voice:signal` with `{ serverId, channelId, eventName, signal }`; `eventName` may be `voice:offer`, `voice:answer`, or `voice:ice-candidate`
- `voice:leave` with `{ serverId, channelId }`
- `stream:start`, `stream:signal`, and `stream:stop` with server/channel identifiers

A bot with JOIN_VOICE can request a room-scoped media token:

```bash
curl -X POST "$BASE_URL/api/bots/v1/servers/$SERVER_ID/voice/VOICE_CHANNEL_ID/token" \
  -H "Authorization: Bot $BOT_TOKEN"
```

The response contains `signalingUrl`, `token`, `room`, and `canPublish`. Connect to that WebSocket signaling URL using a WebRTC client, exchange SDP offers/answers and ICE candidates, and attach microphone/camera tracks only when the bot has STREAM permission. The AVENIX Go/Pion SFU forwards WebRTC media; Socket.IO voice events remain legacy signaling compatibility events and do not carry media packets. The Android app and bot runtime must implement the WebRTC client side.

## 6. Install UI contract

The backend creates a short-lived install code and returns an AVENIX deep link. The Android client must handle `avenix://bot-install?code=...`, call `GET /api/bots/install/:code/servers`, display the returned server list, then submit `POST /api/bots/install/:code` with `serverId` and the selected permissions. Only servers owned by the authenticated bot owner are returned.

## 7. Runtime responses and errors

Successful message calls return `{ "message": ... }`; channel and member operations return the created/updated resource or `{ "success": true }`. Common errors are:

- `401`: missing/invalid bot token
- `403`: bot not installed in the server or missing permission
- `404`: unknown server/channel/member/message
- `400`: invalid request payload
- `409`: duplicate unique resource

All IDs should be treated as opaque strings. Do not assume they are numeric.
