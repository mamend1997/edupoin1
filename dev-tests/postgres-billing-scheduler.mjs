import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { schedulePostgresBillingCheck } = require('../postgres-billing-scheduler.js');

test('PostgreSQL billing scheduler runs at startup and periodically without overlaps', async () => {
  const timers = [];
  const cleared = [];
  const errors = [];
  let calls = 0;
  let resolveFirst;
  let shouldFail = false;
  const scheduler = schedulePostgresBillingCheck({
    intervalMs: 60000,
    startupDelayMs: 20000,
    intervalFn(callback, delay) {
      const timer = { callback, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.push(timer);
      return timer;
    },
    timeoutFn(callback, delay) {
      const timer = { callback, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.push(timer);
      return timer;
    },
    clearIntervalFn(timer) { cleared.push(timer); },
    clearTimeoutFn(timer) { cleared.push(timer); },
    logger: { error(...args) { errors.push(args); } },
    async runBillingCheck(options) {
      calls++;
      assert.equal(options.oleh, 'Cron Otomatis');
      if (calls === 1) return new Promise(resolve => { resolveFirst = resolve; });
      if (shouldFail) throw new Error('temporary database error');
      return { dibuat: 0 };
    }
  });

  assert.deepEqual(timers.map(timer => timer.delay), [60000, 20000]);
  assert.ok(timers.every(timer => timer.unrefCalled));
  const startupRun = timers[1].callback();
  await Promise.resolve();
  const overlappingRun = timers[0].callback();
  await overlappingRun;
  assert.equal(calls, 1);
  resolveFirst({ dibuat: 1 });
  assert.deepEqual(await startupRun, { dibuat: 1 });

  assert.deepEqual(await timers[0].callback(), { dibuat: 0 });
  assert.equal(calls, 2);
  shouldFail = true;
  assert.equal(await timers[0].callback(), undefined);
  assert.equal(errors.length, 1);
  assert.match(errors[0][0], /billing-postgres/);
  assert.match(errors[0][1], /temporary database error/);

  scheduler.stop();
  assert.equal(cleared.length, 2);
});
