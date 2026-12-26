const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const testsDir = __dirname;
const files = fs.readdirSync(testsDir)
  .filter(f => f.startsWith('verify') && f.endsWith('.js'))
  .sort();

let failed = 0;
for (const file of files) {
  console.log(`\n=== Running tests/${file} ===`);
  const res = cp.spawnSync(process.execPath, [path.join(testsDir, file)], {
    cwd: path.resolve(testsDir, '..'),
    stdio: 'inherit'
  });
  if (res.status !== 0) {
    console.error(`FAILED: tests/${file} (exit ${res.status})`);
    failed++;
  }
}

console.log(`\n========================================`);
console.log(`Verification suites: ${files.length - failed}/${files.length} passed`);
console.log(`========================================`);
if (failed > 0) process.exit(1);
