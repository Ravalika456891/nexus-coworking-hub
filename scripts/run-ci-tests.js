// Isolated CI Test Runner — enforces per-test timeouts, strips live DB/SMTP secrets,
// and ensures deterministic clean exit without open handle hangs.
const { spawn } = require('child_process');
const path = require('path');

const PER_TEST_TIMEOUT_MS = Number(process.env.CI_TEST_TIMEOUT_MS || 30000);

const TEST_SUITES = [
  'tests/dashboardSummary.test.js',
  'tests/startupDashboard.test.js',
  'tests/billingConflictsAndPolish.test.js',
  'tests/billingAndCredits.test.js',
  'tests/meetingRoomPhase2.test.js',
  'tests/meetingRoomPhase4Admin.test.js',
  'tests/meetingRoomCompleteIntegration.test.js',
  'tests/singleAllowanceConsistency.test.js',
  'tests/unifiedContract.test.js',
  'tests/unifiedTransaction.test.js'
];

function buildIsolatedEnv() {
  const cleanEnv = { ...process.env };
  // Never connect CI unit/integration tests to live Atlas or real SMTP servers
  for (const key of Object.keys(cleanEnv)) {
    if (
      key.startsWith('MONGODB_') ||
      key.startsWith('SMTP_') ||
      key === 'ADMIN_ALERT_EMAIL' ||
      key === 'ADMIN_PORTAL_PASSWORD' ||
      key === 'ADMIN_API_SECRET'
    ) {
      delete cleanEnv[key];
    }
  }
  cleanEnv.CI = 'true';
  cleanEnv.NODE_ENV = 'test';
  cleanEnv.NEXUS_TEST_MODE = 'memory';
  cleanEnv.ALLOW_MEMORY_FALLBACK = 'true';
  return cleanEnv;
}

function runSuite(testFile, env) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(process.execPath, [path.resolve(__dirname, '..', testFile)], {
      env,
      stdio: 'inherit'
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`\n❌ [CI Runner] Timeout after ${PER_TEST_TIMEOUT_MS}ms in ${testFile} (terminating hung process)`);
      try { child.kill('SIGKILL'); } catch (e) {}
    }, PER_TEST_TIMEOUT_MS);

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - start;
      resolve({ testFile, code: timedOut ? 1 : (code === null ? 1 : code), signal, timedOut, durationMs });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      console.error(`\n❌ [CI Runner] Spawn error for ${testFile}:`, err.message);
      resolve({ testFile, code: 1, timedOut: false, durationMs: Date.now() - start });
    });
  });
}

(async () => {
  const isolatedEnv = buildIsolatedEnv();
  const results = [];

  console.log('\n==================================================================');
  console.log('🛡️  NEXUS HUB — Isolated CI Test Runner (Memory Mode, Timeout Guard)');
  console.log('==================================================================\n');

  for (const suite of TEST_SUITES) {
    console.log(`▶ Running ${suite}...`);
    const res = await runSuite(suite, isolatedEnv);
    results.push(res);
    if (res.code !== 0) {
      console.error(`❌ Suite failed: ${suite} (exit ${res.code}, ${res.durationMs}ms)`);
      process.exit(res.code);
    }
    console.log(`✔ Completed ${suite} in ${res.durationMs}ms\n`);
  }

  const totalMs = results.reduce((acc, r) => acc + r.durationMs, 0);
  console.log('==================================================================');
  console.log(`✅ All ${results.length}/${TEST_SUITES.length} CI suites passed and exited cleanly in ${totalMs}ms`);
  console.log('==================================================================\n');
})();
