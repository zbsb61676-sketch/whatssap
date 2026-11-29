import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const force = process.argv.includes('--force');
const frontendPkg = path.resolve(process.cwd(), 'frontend', 'package.json');
const distIndex = path.resolve(process.cwd(), 'frontend', 'dist', 'index.html');

if (!fs.existsSync(frontendPkg)) {
  process.exit(0);
}

if (!force && fs.existsSync(distIndex)) {
  process.exit(0);
}

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const shellOption = process.platform === 'win32';

console.log('[postinstall] Building React frontend into frontend/dist ...');
execFileSync(npmBin, ['--prefix', 'frontend', 'install', '--include=dev'], {
  stdio: 'inherit',
  shell: shellOption,
});
execFileSync(npmBin, ['--prefix', 'frontend', 'run', 'build'], {
  stdio: 'inherit',
  shell: shellOption,
});
