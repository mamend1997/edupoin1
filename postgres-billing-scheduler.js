'use strict';

function schedulePostgresBillingCheck({
  runBillingCheck,
  intervalFn = setInterval,
  timeoutFn = setTimeout,
  clearIntervalFn = clearInterval,
  clearTimeoutFn = clearTimeout,
  logger = console,
  intervalMs = 60 * 1000,
  startupDelayMs = 20 * 1000
} = {}) {
  if (typeof runBillingCheck !== 'function') {
    throw new TypeError('Pemeriksaan billing PostgreSQL wajib dikonfigurasi.');
  }

  let inFlight = false;
  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      return await runBillingCheck({ oleh: 'Cron Otomatis' });
    } catch (error) {
      logger.error('[billing-postgres] gagal memeriksa tagihan:', error && error.message || error);
    } finally {
      inFlight = false;
    }
  };

  const interval = intervalFn(run, intervalMs);
  const startup = timeoutFn(run, startupDelayMs);
  if (interval && typeof interval.unref === 'function') interval.unref();
  if (startup && typeof startup.unref === 'function') startup.unref();

  return {
    run,
    stop() {
      clearIntervalFn(interval);
      clearTimeoutFn(startup);
    }
  };
}

module.exports = { schedulePostgresBillingCheck };
