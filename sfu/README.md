# AVENIX SFU

AVENIX's own single-node Selective Forwarding Unit for DM/group-DM calls and server voice/video rooms. It is a standalone Go service built with Pion WebRTC and Gorilla WebSocket; it has no LiveKit dependency.

## Media responsibilities

- Verifies short-lived, signed AVENIX API JWTs and binds each connection to one room and identity.
- Terminates a WebRTC PeerConnection for every participant.
- Receives publisher RTP tracks and forwards them to other participants in the same room. Media packets do not pass through Socket.IO.
- Handles SDP offer/answer and trickle ICE over a room-scoped WebSocket.
- Renegotiates when a participant starts or stops publishing tracks.
- Relays PLI, FIR and NACK feedback from subscribers to the original publisher.
- Removes publisher tracks and subscriber senders when tracks or peers disconnect.
- Broadcasts peer join/leave events and the initial participant list.
- Applies a configurable room participant limit and exposes a health endpoint.

## Run locally

```bash
export AVENIX_SFU_JWT_SECRET='same-random-secret-as-the-api-at-least-32-chars'
export SFU_LISTEN_ADDR=':8080'
go mod tidy
go test ./...
go run .
```

## API and Android integration

Deploy this service separately from Express. Set `AVENIX_SFU_URL=https://your-sfu-host` and the same `AVENIX_SFU_JWT_SECRET` (at least 32 characters) in both services. The Express API returns a short-lived token and room-specific `signalingUrl`. The Android WebRTC client connects to that WebSocket URL with `Authorization: Bearer <token>` in the handshake.

The first client message is an SDP `offer`; the SFU responds with `answer`. Later server-initiated `offer` messages must be answered by the client. ICE candidates are exchanged using `{"type":"ice","candidate":{...}}`. The SFU also sends `peers`, `peer-joined`, and `peer-left` control messages.

The Android app must create receive-capable audio/video transceivers in its initial offer, handle server-initiated renegotiation, buffer ICE candidates until remote descriptions are set, and attach local microphone/camera tracks only when the token allows publishing. Native Android WebRTC integration is not included in this backend PR.

## Network and environment

| Variable | Purpose |
|---|---|
| `SFU_LISTEN_ADDR` | HTTP/WebSocket listen address; default `:8080` |
| `AVENIX_SFU_JWT_SECRET` | Shared signing secret; 32+ characters |
| `SFU_STUN_URLS` | Optional comma-separated STUN URLs |
| `SFU_TURN_URLS` | Optional comma-separated TURN URLs |
| `SFU_TURN_USERNAME` | TURN username |
| `SFU_TURN_CREDENTIAL` | TURN credential; use short-lived credentials in production |
| `SFU_UDP_MIN_PORT` / `SFU_UDP_MAX_PORT` | Optional bounded UDP port range |
| `SFU_MAX_PEERS_PER_ROOM` | Room participant cap; default 32, accepted range 2-100 |
| `SFU_ALLOWED_ORIGINS` | Comma-separated browser origins; native Android clients normally omit Origin |

Expose the HTTP/WebSocket TCP port and configured UDP media port range through the host firewall and NAT. TURN is strongly recommended for restrictive networks. A generic web-only host or the existing Render Express service is not enough for reliable UDP media; deploy this as a separate long-running process on infrastructure with UDP ingress.

## Current limitations

This is an initial single-node SFU implementation, not a fully production-hardened global media platform. It does not yet provide multi-node room placement, simulcast/SVC layer selection, adaptive bitrate policy, recording, moderation-driven track controls, distributed presence, TURN credential minting, detailed metrics, load-tested capacity guarantees, or a full Android client. The room registry is in-memory, so all participants in one room must reach the same SFU instance. Complete security review, real-device NAT/TURN testing, load testing, and operational monitoring are required before public production use.
