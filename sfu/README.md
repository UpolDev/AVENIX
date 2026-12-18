# AVENIX SFU

Standalone single-node WebRTC SFU for AVENIX DM/group-DM and server voice rooms. Built with Pion WebRTC and WebSocket signaling; no LiveKit dependency.

## Run
```bash
export AVENIX_SFU_JWT_SECRET='same-random-secret-as-the-API-at-least-32-chars'
export SFU_LISTEN_ADDR=':8080'
go mod tidy
go run .
```

Deploy separately from Express. API env: matching `AVENIX_SFU_JWT_SECRET` and `AVENIX_SFU_URL=https://your-sfu-host`. Client connects to the returned `signalingUrl` with `Authorization: Bearer <token>` in the WebSocket handshake. Optional SFU ICE env: `SFU_STUN_URLS` (comma-separated STUN URLs), `SFU_TURN_URLS` (comma-separated TURN URLs), `SFU_TURN_USERNAME`, and `SFU_TURN_CREDENTIAL`. Keep TURN credentials server-side and use short-lived credentials for public deployments.

## Signaling
Client -> SFU: `{"type":"offer","sdp":"..."}`, `{"type":"answer","sdp":"..."}`, `{"type":"ice","candidate":{"candidate":"...","sdpMid":"0","sdpMLineIndex":0}}`.
SFU -> client: `answer`, server-initiated `offer` (renegotiation), `ice`, or `error` messages using the same JSON envelope.

Android clients must implement WebRTC offer/answer, perfect-negotiation/glare handling, trickle ICE, reconnect cleanup, and audio focus/camera lifecycle. The SFU forwards incoming RTP tracks only to peers in the same room.

## Networking and limitations
Expose the HTTP/WebSocket TCP port and a reachable UDP media range through host firewall/NAT. Configure STUN/TURN in the Android client; TURN is strongly recommended. A generic web-only host is not sufficient for reliable UDP media.

This is an initial single-process SFU foundation, not a production-hardened multi-region platform. It still needs quotas, metrics, robust track lifecycle cleanup, room limits, load tests, security review, multi-node routing, and production TURN credential management. Android client integration is required before calls can carry media in the app.
