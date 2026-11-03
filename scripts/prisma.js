require('../src/config/env');
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const cli = path.resolve(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
if (!fs.existsSync(cli)) {
  console.error('Prisma CLI is missing. Run npm install in the folder containing package.json.');
  process.exit(1);
}
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: 'inherit', env: process.env, windowsHide: true
});
if (result.error) { console.error(result.error.message); process.exit(1); }
process.exit(result.status === null ? 1 : result.status);
