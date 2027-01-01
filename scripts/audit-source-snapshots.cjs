const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const directory = mkdtempSync(path.join(tmpdir(), 'm3ua-source-audit-'));
const streams = process.argv[2] === '--streams';
const entry = streams ? 'audit-streams' : 'audit-source-snapshots';
try {
  const compile = spawnSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), `scripts/${entry}.ts`,
    '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--esModuleInterop',
    '--outDir', directory,
  ], { stdio: 'inherit' });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) process.exitCode = compile.status ?? 1;
  else {
    const run = spawnSync(process.execPath, [
      '--conditions=react-server', path.join(directory, 'scripts', `${entry}.js`),
      ...process.argv.slice(streams ? 3 : 2),
    ], { stdio: 'inherit', env: { ...process.env, NODE_PATH: path.join(process.cwd(), 'node_modules') } });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
