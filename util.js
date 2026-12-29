// Small file helpers shared by every module that touches ~/.claude.
const fs = require('fs');
const path = require('path');

function readJsonFile(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const json = JSON.stringify(data);
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, json, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Ignore write error on read-only fs
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
  }
}

// Cross-window mutex. O_EXCL creation is atomic, unlike read-then-write on a JSON file.
// Returns a release function, or null when another window holds the lock.
function acquireLock(lockPath, staleMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      const token = `${process.pid}.${Date.now()}.${Math.random()}`;
      fs.writeFileSync(lockPath, token, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          // Do not remove a lock that went stale and was taken over by someone else
          if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
        } catch {
          // Already gone
        }
      };
    } catch (err) {
      // A read-only directory cannot be locked; carry on unlocked rather than never working
      if (!err || err.code !== 'EEXIST') return () => {};
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs <= staleMs) return null;
        fs.unlinkSync(lockPath);
      } catch {
        // Released in the meantime; try again
      }
    }
  }
  return null;
}

module.exports = { readJsonFile, writeJsonAtomic, acquireLock };
