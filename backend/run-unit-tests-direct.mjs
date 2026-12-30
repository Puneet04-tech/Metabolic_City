// Direct unit test runner — imports test files and verifies they compile.
import path from 'path';

const __dirname = path.resolve();

const testFiles = [
  './tests/unit/telemetryDate.test.js',
  './tests/unit/circuitBreaker.test.js',
  './tests/unit/security.test.js',
  './tests/unit/internalRoute.test.js',
  './tests/unit/pollers.test.js',
  './tests/unit/sms.test.js',
  './tests/unit/envCheck.test.js',
  './tests/unit/backgroundScheduler.test.js',
  './tests/unit/humanApproval.test.js',
  './tests/unit/emailApproval.test.js',
  './tests/unit/simulatedTelemetry.test.js',
];

let passed = 0;
let failed = 0;

for (const file of testFiles) {
  const fullPath = path.resolve(__dirname, file);
  try {
    const mod = await import(fullPath);
    console.log(`\n✓ ${file} - imports cleanly`);
    passed++;
  } catch (e) {
    console.log(`\n✗ ${file} - import error: ${e.message}`);
    failed++;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);