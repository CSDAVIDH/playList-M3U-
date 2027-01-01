const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const directory = mkdtempSync(path.join(tmpdir(), 'm3ua-postgres-import-test-'));
try {
  const compile = spawnSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), 'tests/catalogPostgresImport.integration.ts',
    '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--esModuleInterop',
    '--resolveJsonModule', '--outDir', directory,
  ], { stdio: 'inherit' });
  if (compile.error || compile.status !== 0) {
    console.error('No se pudo preparar la prueba de importación.');
    process.exitCode = 1;
  } else {
    const run = spawnSync(process.execPath, [
      '--conditions=react-server', path.join(directory, 'tests', 'catalogPostgresImport.integration.js'),
    ], {
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: [path.join(process.cwd(), 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) },
    });
    if (run.error || run.status !== 0) process.exitCode = 1;
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
