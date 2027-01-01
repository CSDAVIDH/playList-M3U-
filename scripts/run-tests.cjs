const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const directory = mkdtempSync(path.join(tmpdir(), 'm3ua-tests-'));
const tests = ['catalog', 'vod', 'tvJobs', 'postgres', 'catalogReconciliation', 'sourceSnapshots', 'auditPrivacy'];
try {
  const compile = spawnSync(process.execPath, [
    require.resolve('typescript/bin/tsc'),
    ...tests.map(name => `tests/${name}.test.ts`),
    '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--esModuleInterop', '--resolveJsonModule',
    '--outDir', directory,
  ], { stdio: 'inherit' });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) process.exitCode = compile.status ?? 1;
  else {
    const run = spawnSync(process.execPath, [
      '--conditions=react-server', '--test', ...tests.map(name => path.join(directory, 'tests', `${name}.test.js`)),
      path.join(process.cwd(), 'tests', 'iptvAudit.test.cjs'),
      path.join(process.cwd(), 'tests', 'classifySourceStaging.test.cjs'),
      path.join(process.cwd(), 'tests', 'postgresqlPlaybackDesign.test.cjs'),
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
