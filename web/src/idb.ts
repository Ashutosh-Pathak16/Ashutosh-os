const DB_NAME = "ashutosh_os_db";
const DB_VERSION = 2;
const STORE_NAME = "snapshots";
const QUARANTINE_STORE = "quarantine";
const SNAPSHOT_KEY = "active";

export interface OsSnapshot {
  version: number;
  savedAt: string;
  arenaOffset: number;
  history: string[];
  files: Record<string, string>;
  cwd?: string;
  dirs?: string[];
  checksum?: string;
}

export interface LoadSnapshotResult {
  snapshot: OsSnapshot | null;
  warning?: string;
}

function normalizeCwd(cwd?: string): string {
  if (!cwd || typeof cwd !== "string" || !cwd.startsWith("/")) return "/";
  const parts: string[] = [];
  for (const seg of cwd.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return "/" + parts.join("/");
}

function normalizeDirs(dirs?: string[]): string[] {
  const set = new Set<string>(["/"]);
  if (Array.isArray(dirs)) {
    for (const d of dirs) {
      if (typeof d === "string") set.add(normalizeCwd(d));
    }
  }
  return Array.from(set).sort();
}

function computeChecksum(snap: Omit<OsSnapshot, "checksum">): string {
  const payload = JSON.stringify({
    version: snap.version,
    savedAt: snap.savedAt,
    arenaOffset: snap.arenaOffset,
    history: snap.history,
    files: snap.files,
    cwd: normalizeCwd(snap.cwd),
    dirs: normalizeDirs(snap.dirs),
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function attachChecksum(snap: OsSnapshot): OsSnapshot {
  const { checksum: _ignored, ...base } = snap;
  const normalized: OsSnapshot = {
    ...base,
    version: 1,
    cwd: normalizeCwd(base.cwd),
    dirs: normalizeDirs(base.dirs),
  };
  return { ...normalized, checksum: computeChecksum(normalized) };
}

export function verifySnapshot(raw: unknown): { ok: true; snapshot: OsSnapshot } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "snapshot is not an object" };
  }
  const candidate = raw as Partial<OsSnapshot>;
  if (candidate.version !== 1) {
    return { ok: false, reason: `unsupported snapshot version (${String(candidate.version)})` };
  }
  if (!Array.isArray(candidate.history) || !candidate.history.every((c) => typeof c === "string")) {
    return { ok: false, reason: "history must be a string array" };
  }
  if (!candidate.files || typeof candidate.files !== "object" || Array.isArray(candidate.files)) {
    return { ok: false, reason: "files must be an object map" };
  }
  for (const [k, v] of Object.entries(candidate.files)) {
    if (typeof k !== "string" || typeof v !== "string") {
      return { ok: false, reason: "files entries must be string-to-string" };
    }
  }
  if (candidate.dirs !== undefined && (!Array.isArray(candidate.dirs) || !candidate.dirs.every((d) => typeof d === "string"))) {
    return { ok: false, reason: "dirs must be a string array" };
  }

  const arenaOffset =
    typeof candidate.arenaOffset === "number" && Number.isFinite(candidate.arenaOffset)
      ? candidate.arenaOffset
      : 0;
  const savedAt = typeof candidate.savedAt === "string" ? candidate.savedAt : new Date(0).toISOString();

  const normalized: OsSnapshot = {
    version: 1,
    savedAt,
    arenaOffset,
    history: [...candidate.history],
    files: { ...candidate.files },
    cwd: normalizeCwd(candidate.cwd),
    dirs: normalizeDirs(candidate.dirs),
    checksum: candidate.checksum,
  };

  if (candidate.checksum) {
    const expected = computeChecksum(normalized);
    if (candidate.checksum !== expected) {
      return { ok: false, reason: `checksum mismatch (expected ${expected}, got ${candidate.checksum})` };
    }
  }

  return { ok: true, snapshot: normalized };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(QUARANTINE_STORE)) {
        db.createObjectStore(QUARANTINE_STORE, { autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

async function quarantineCorrupt(raw: unknown, reason: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(QUARANTINE_STORE, "readwrite");
      tx.objectStore(QUARANTINE_STORE).add({
        quarantinedAt: new Date().toISOString(),
        reason,
        raw,
      });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // Best-effort quarantine
  }
}

export async function saveSnapshot(snapshot: OsSnapshot): Promise<OsSnapshot> {
  const signed = attachChecksum(snapshot);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(signed, SNAPSHOT_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve(signed);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed to save snapshot"));
    };
  });
}

export async function loadSnapshot(): Promise<LoadSnapshotResult> {
  const db = await openDb();
  const raw = await new Promise<unknown>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(SNAPSHOT_KEY);
    req.onsuccess = () => {
      db.close();
      resolve(req.result);
    };
    req.onerror = () => {
      db.close();
      reject(req.error ?? new Error("Failed to load snapshot"));
    };
  });

  if (raw === undefined || raw === null) {
    return { snapshot: null };
  }

  const check = verifySnapshot(raw);
  if (!check.ok) {
    await quarantineCorrupt(raw, check.reason);
    await clearSnapshot();
    return {
      snapshot: null,
      warning: `corrupt snapshot quarantined (${check.reason}); booted clean /`,
    };
  }

  return { snapshot: check.snapshot };
}

export async function clearSnapshot(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(SNAPSHOT_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed to clear snapshot"));
    };
  });
}
