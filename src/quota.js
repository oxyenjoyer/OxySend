const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

function getUtcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/**
 * Tracks daily recipient send counts in a JSON file inside storageDir
 * so restarts do not reset the daily Brevo quota guard.
 */
function createDailyQuota(storageDir, dailyLimit = 250) {
  const filePath = path.join(path.resolve(storageDir), 'quota.json');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  // Serialize read-modify-write operations in-process to avoid race conditions.
  let lock = Promise.resolve();
  function withLock(fn) {
    const next = lock.then(fn, fn);
    lock = next.catch(() => {});
    return next;
  }

  async function readState() {
    const today = getUtcDayKey();
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.day === today && Number.isFinite(parsed.count) && parsed.count >= 0) {
        return { day: today, count: parsed.count };
      }
    } catch {
      // Missing or invalid file resets cleanly for today.
    }
    return { day: today, count: 0 };
  }

  async function writeState(state) {
    const tempPath = `${filePath}.tmp`;
    await fsp.writeFile(tempPath, JSON.stringify(state, null, 2), 'utf8');
    await fsp.rename(tempPath, filePath);
  }

  async function getStatus() {
    return withLock(async () => {
      const state = await readState();
      return {
        day: state.day,
        used: state.count,
        limit: dailyLimit,
        remaining: dailyLimit > 0 ? Math.max(0, dailyLimit - state.count) : null,
      };
    });
  }

  async function canSend(recipientCount) {
    if (!(dailyLimit > 0)) return { allowed: true, used: 0, limit: 0, remaining: null };
    return withLock(async () => {
      const state = await readState();
      const allowed = state.count + recipientCount <= dailyLimit;
      return {
        allowed,
        used: state.count,
        limit: dailyLimit,
        remaining: Math.max(0, dailyLimit - state.count),
      };
    });
  }

  async function recordSend(recipientCount) {
    if (!(dailyLimit > 0)) return { day: getUtcDayKey(), used: 0, limit: 0, remaining: null };
    return withLock(async () => {
      const state = await readState();
      state.count += recipientCount;
      await writeState(state);
      return {
        day: state.day,
        used: state.count,
        limit: dailyLimit,
        remaining: Math.max(0, dailyLimit - state.count),
      };
    });
  }

  return {
    filePath,
    getStatus,
    canSend,
    recordSend,
  };
}

module.exports = {
  createDailyQuota,
  getUtcDayKey,
};
