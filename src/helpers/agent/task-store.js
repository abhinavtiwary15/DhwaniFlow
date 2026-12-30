const fs = require("node:fs");
const path = require("node:path");

const MAX_SESSIONS = 50;
const STORE_VERSION = 1;
let resetBarrier = false;

function lockTaskStoreForReset() {
  resetBarrier = true;
}

function unlockTaskStoreForReset() {
  resetBarrier = false;
}

function getElectronApp() {
  try {
    return require("electron")?.app;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the persistent task store file path.
 * Uses DHWANIFLOW_AGENT_TASKS_FILE when running in test mode or unpackaged,
 * otherwise falls back to `<userData>/agent-tasks.json`.
 *
 * @param {object} [appInstance]
 * @returns {string}
 */
function resolveTaskStorePath(appInstance = getElectronApp()) {
  const envFile = process.env.DHWANIFLOW_AGENT_TASKS_FILE;
  if (envFile && (process.env.NODE_ENV === "test" || !appInstance?.isPackaged)) {
    return path.resolve(envFile);
  }

  if (!appInstance || typeof appInstance.getPath !== "function") {
    throw new Error(
      "Cannot resolve agent task store path: Electron app.getPath is unavailable and DHWANIFLOW_AGENT_TASKS_FILE is not set"
    );
  }

  return path.join(appInstance.getPath("userData"), "agent-tasks.json");
}

function readSessionsFromDisk(storePath) {
  if (!fs.existsSync(storePath)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(storePath, "utf8");
    if (!raw.trim()) {
      return [];
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed;
    }
    if (parsed && Array.isArray(parsed.sessions)) {
      return parsed.sessions;
    }
    return [];
  } catch {
    return [];
  }
}

function writeSessionsAtomic(storePath, sessions) {
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;

  const payload = JSON.stringify(
    {
      version: STORE_VERSION,
      sessions,
    },
    null,
    2
  );

  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, storePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {}
    throw error;
  }
}

/**
 * Saves or updates a task session atomically, keeping at most the 50 most recent sessions.
 *
 * @param {object} session
 * @returns {object}
 */
function saveTaskSession(session) {
  if (resetBarrier) {
    return null;
  }
  if (!session || typeof session !== "object" || !session.runId) {
    throw new Error("Task session must be an object with a non-empty runId");
  }

  const storePath = resolveTaskStorePath();
  const existing = readSessionsFromDisk(storePath);
  const filtered = existing.filter((item) => item && item.runId !== session.runId);
  const nextSessions = [session, ...filtered].slice(0, MAX_SESSIONS);

  writeSessionsAtomic(storePath, nextSessions);
  return session;
}

/**
 * Retrieves a single task session by runId.
 *
 * @param {string} runId
 * @returns {object | null}
 */
function getTaskSession(runId) {
  if (!runId) {
    return null;
  }

  const storePath = resolveTaskStorePath();
  const sessions = readSessionsFromDisk(storePath);
  return sessions.find((item) => item && item.runId === runId) || null;
}

/**
 * Lists stored task sessions, newest first.
 *
 * @param {number} [limit=20]
 * @returns {Array<object>}
 */
function listTaskSessions(limit = 20) {
  const storePath = resolveTaskStorePath();
  const sessions = readSessionsFromDisk(storePath);
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 20;
  return sessions.slice(0, safeLimit);
}

/**
 * Clears all stored task sessions from disk.
 */
function clearTaskSessions() {
  const storePath = resolveTaskStorePath();
  writeSessionsAtomic(storePath, []);
}

module.exports = {
  MAX_SESSIONS,
  resolveTaskStorePath,
  saveTaskSession,
  getTaskSession,
  listTaskSessions,
  clearTaskSessions,
  lockTaskStoreForReset,
  unlockTaskStoreForReset,
};
