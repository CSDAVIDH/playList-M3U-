const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const directory = mkdtempSync(path.join(tmpdir(), 'm3ua-tests-'));
try {
  const compile = spawnSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), 'tests/catalog.test.ts', 'tests/streamProxy.test.ts',
    '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--esModuleInterop', '--resolveJsonModule',
    '--rootDir', '.', '--outDir', directory,
  ], { stdio: 'inherit' });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) process.exitCode = compile.status ?? 1;
  else {
    const run = spawnSync(process.execPath, [
      '--conditions=react-server', '--test', path.join(directory, 'tests', 'catalog.test.js'), path.join(directory, 'tests', 'streamProxy.test.js'),
    ], {
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: [path.join(process.cwd(), 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) },
    });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
