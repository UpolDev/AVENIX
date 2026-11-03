require('../src/config/env');
const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

function safeHost(raw) {
  try { return new URL(raw).hostname; } catch { return ''; }
}
function tcpCheck(host, port, timeout = 7000) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = result => { if (done) return; done = true; socket.destroy(); resolve(result); };
    socket.setTimeout(timeout, () => finish({ ok: false, reason: 'timeout' }));
    socket.once('connect', () => finish({ ok: true }));
    socket.once('error', error => finish({ ok: false, reason: error.code || 'connection_error' }));
  });
}
(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw || raw.includes('PASTE_YOUR_')) {
    console.error('DATABASE_URL is missing or still a placeholder in env.json.'); process.exit(1);
  }
  let parsed;
  try { parsed = new URL(raw); } catch { console.error('DATABASE_URL is not a valid PostgreSQL URL.'); process.exit(1); }
  const host = parsed.hostname;
  const port = Number(parsed.port || 5432);
  console.log(`Config file: ${require('../src/config/env').configPath}`);
  console.log(`Database host: ${host}`);
  console.log(`Database port: ${port}`);
  try {
    const records = await dns.lookup(host, { all: true });
    console.log(`DNS: OK (${records.length} address record(s))`);
  } catch (error) {
    console.error(`DNS: FAILED (${error.code || error.message})`);
    console.error('Check hostname spelling, Neon project/region, DNS and network. No credentials were printed.');
    process.exit(1);
  }
  const tcp = await tcpCheck(host, port);
  if (!tcp.ok) {
    console.error(`TCP: FAILED (${tcp.reason})`);
    console.error('The app cannot reach this host/port from this computer. Check the Neon connection string, network/firewall, VPN and Neon project status.');
    process.exit(1);
  }
  console.log('TCP: OK');
  console.log('Network reachability passed. Next run: npm run db:validate && npm run db:push');
})().catch(error => { console.error(error.message); process.exit(1); });
