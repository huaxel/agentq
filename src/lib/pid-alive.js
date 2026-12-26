'use strict';

/**
 * True if `pid` names a live process (EPERM means alive but owned by another
 * user). Single-host only: a pid recorded on another machine or in another
 * container cannot be checked here.
 *
 * @param {number} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

module.exports = { pidAlive };
