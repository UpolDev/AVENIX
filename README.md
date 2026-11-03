# AVENIX Backend

Node.js and Express backend for the AVENIX community and messaging platform.

See the project files and `env.json.example` for setup. Never commit `env.json` or real credentials.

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

This is a backend foundation. WebRTC clients and TURN/SFU infrastructure are required for production voice/video calls. Configure private object storage and signed URLs for production media.