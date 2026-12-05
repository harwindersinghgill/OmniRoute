import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import Database from "better-sqlite3";

const core = await import("../../src/lib/db/core.ts");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-sqlite-overrides-"));
let fileCounter = 0;

// Env precedence contract for applyEnvSqliteOverrides():
//   unset env            -> stored/default pragma untouched
//   env set, in range    -> env wins over the stored value
//   env out of range/invalid -> clamped, or ignored when non-numeric
const ORIGINAL_CACHE = process.env.OMNIROUTE_SQLITE_CACHE_KB;
const ORIGINAL_MMAP = process.env.OMNIROUTE_SQLITE_MMAP_MB;

function restoreEnv(): void {
  if (ORIGINAL_CACHE === undefined) delete process.env.OMNIROUTE_SQLITE_CACHE_KB;
  else process.env.OMNIROUTE_SQLITE_CACHE_KB = ORIGINAL_CACHE;
  if (ORIGINAL_MMAP === undefined) delete process.env.OMNIROUTE_SQLITE_MMAP_MB;
  else process.env.OMNIROUTE_SQLITE_MMAP_MB = ORIGINAL_MMAP;
}

// A real file, not ":memory:": SQLite returns mmap_size as undefined for a
// database with no on-disk file to map, so the mmap assertions cannot run there.
function openWithStoredSettings(): Database.Database {
  fileCounter += 1;
  const db = new Database(path.join(dataDir, `page-cache-${fileCounter}.sqlite`));
  // Mirror what applyStoredDatabaseOptimizationSettings() leaves behind for this
  // production DB: a 16 MiB dashboard cache and a 256 MiB mmap window.
  db.pragma("cache_size = -16384");
  db.pragma("mmap_size = 268435456");
  return db;
}

describe("applyEnvSqliteOverrides", () => {
  afterEach(restoreEnv);
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(dataDir, { recursive: true });
  });

  it("leaves stored settings untouched when both env vars are unset", () => {
    delete process.env.OMNIROUTE_SQLITE_CACHE_KB;
    delete process.env.OMNIROUTE_SQLITE_MMAP_MB;
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("cache_size", { simple: true }), -16384);
      assert.equal(db.pragma("mmap_size", { simple: true }), 268435456);
    } finally {
      db.close();
    }
  });

  it("lets OMNIROUTE_SQLITE_CACHE_KB beat the stored cache size", () => {
    process.env.OMNIROUTE_SQLITE_CACHE_KB = "65536";
    delete process.env.OMNIROUTE_SQLITE_MMAP_MB;
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("cache_size", { simple: true }), -65536);
      // Untouched: the mmap env var is unset.
      assert.equal(db.pragma("mmap_size", { simple: true }), 268435456);
    } finally {
      db.close();
    }
  });

  it("lets OMNIROUTE_SQLITE_MMAP_MB set the 1 GiB mmap window", () => {
    delete process.env.OMNIROUTE_SQLITE_CACHE_KB;
    process.env.OMNIROUTE_SQLITE_MMAP_MB = "1024";
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("mmap_size", { simple: true }), 1073741824);
      assert.equal(db.pragma("cache_size", { simple: true }), -16384);
    } finally {
      db.close();
    }
  });

  it("clamps out-of-range values to the documented bounds", () => {
    process.env.OMNIROUTE_SQLITE_CACHE_KB = "1"; // below floor 2048
    process.env.OMNIROUTE_SQLITE_MMAP_MB = "99999"; // above ceiling 3072
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("cache_size", { simple: true }), -2048);
      // SQLite itself also caps mmap_size at 2 GiB on this build, so requesting the
      // 3072 ceiling reads back lower. Assert it rose above the 256 MiB stored value
      // rather than pinning the engine's own cap.
      const mmap = db.pragma("mmap_size", { simple: true }) as number;
      assert.ok(mmap > 268435456, `expected mmap above 256 MiB, got ${mmap}`);
    } finally {
      db.close();
    }
  });

  it("clamps the cache upper bound and treats negatives as the floor", () => {
    process.env.OMNIROUTE_SQLITE_CACHE_KB = "999999999"; // above ceiling 262144
    delete process.env.OMNIROUTE_SQLITE_MMAP_MB;
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("cache_size", { simple: true }), -262144);
    } finally {
      db.close();
    }

    process.env.OMNIROUTE_SQLITE_CACHE_KB = "-4096"; // negative clamps to the floor
    const db2 = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db2);
      assert.equal(db2.pragma("cache_size", { simple: true }), -2048);
    } finally {
      db2.close();
    }
  });

  it("accepts a numeric prefix in the string the way Number() does", () => {
    // Number("65536kb") is NaN, so this must fall back rather than half-apply.
    process.env.OMNIROUTE_SQLITE_CACHE_KB = "65536kb";
    delete process.env.OMNIROUTE_SQLITE_MMAP_MB;
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("cache_size", { simple: true }), -16384);
    } finally {
      db.close();
    }
  });

  it("accepts mmap 0 as an explicit 'disable mmap' request", () => {
    delete process.env.OMNIROUTE_SQLITE_CACHE_KB;
    process.env.OMNIROUTE_SQLITE_MMAP_MB = "0";
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("mmap_size", { simple: true }), 0);
    } finally {
      db.close();
    }
  });

  it("ignores blank and non-numeric values instead of resetting the setting", () => {
    process.env.OMNIROUTE_SQLITE_CACHE_KB = "   ";
    process.env.OMNIROUTE_SQLITE_MMAP_MB = "not-a-number";
    const db = openWithStoredSettings();
    try {
      core.applyEnvSqliteOverrides(db);
      assert.equal(db.pragma("cache_size", { simple: true }), -16384);
      assert.equal(db.pragma("mmap_size", { simple: true }), 268435456);
    } finally {
      db.close();
    }
  });
});
