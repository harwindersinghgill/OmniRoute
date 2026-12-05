import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";

const mod = await import("../../src/lib/db/cleanup.ts");

const EXPIRED_AT = "2026-01-01T00:00:00.000Z";
const ACTIVE_AT = new Date().toISOString();

function createSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE agentic_conversations (
      id TEXT PRIMARY KEY,
      last_seen_at TEXT NOT NULL
    );
    CREATE TABLE conversation_turn_nodes (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX idx_turn_nodes_conversation ON conversation_turn_nodes(conversation_id);
    CREATE INDEX idx_turn_nodes_last_seen ON conversation_turn_nodes(last_seen_at);
    CREATE INDEX idx_agentic_conversations_last_seen ON agentic_conversations(last_seen_at);
  `);
}

/**
 * 200 expired conversations with 10 turn nodes each (2,000 expired rows) and 2
 * active conversations. The expired conversations are small on purpose: one
 * conversation never reaches the 1,000-row chunk size, so the tick only drains
 * them all if a chunk is packed across many conversations.
 */
function seedManySmallConversations(db: Database.Database): void {
  createSchema(db);
  const insertConv = db.prepare(
    "INSERT INTO agentic_conversations (id, last_seen_at) VALUES (?, ?)"
  );
  const insertNode = db.prepare(
    "INSERT INTO conversation_turn_nodes (id, conversation_id, last_seen_at) VALUES (?, ?, ?)"
  );
  const seedAll = db.transaction(() => {
    for (let c = 0; c < 200; c += 1) {
      const id = `expired-${c}`;
      insertConv.run(id, EXPIRED_AT);
      for (let n = 0; n < 10; n += 1) insertNode.run(`${id}-node-${n}`, id, EXPIRED_AT);
    }
    for (let a = 0; a < 2; a += 1) {
      const id = `active-${a}`;
      insertConv.run(id, ACTIVE_AT);
      // Old node timestamps on a live conversation: must survive the guard.
      for (let n = 0; n < 25; n += 1) insertNode.run(`${id}-node-${n}`, id, EXPIRED_AT);
    }
  });
  seedAll();
}

function countAll(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM conversation_turn_nodes").get() as { c: number }).c;
}

function countWhere(db: Database.Database, id: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS c FROM conversation_turn_nodes WHERE conversation_id = ?")
      .get(id) as { c: number }
  ).c;
}

describe("PERM-3 chunk packing across conversations", () => {
  it("drains 2,000 expired rows spread over 200 small conversations in 2 chunks", async () => {
    const db = new Database(":memory:");
    try {
      seedManySmallConversations(db);
      assert.equal(countAll(db), 2_050);

      const result = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 30_000,
      });

      // 2,000 expired rows in 1,000-row chunks = exactly 2 packed chunks.
      assert.equal(result.deleted, 2_000);
      assert.equal(result.drained, true);
      assert.equal(countAll(db), 50);

      // Every active conversation keeps 100% of its rows.
      assert.equal(countWhere(db, "active-0"), 25);
      assert.equal(countWhere(db, "active-1"), 25);
      assert.equal(countWhere(db, "expired-0"), 0);
      assert.equal(countWhere(db, "expired-199"), 0);
    } finally {
      db.close();
    }
  });

  it("terminates instead of re-fetching an already-emptied conversation forever", async () => {
    // Each victim page is refilled inside one chunk. The page is ordered by
    // last_seen_at and guarded by EXISTS, so a conversation whose nodes are gone
    // drops out of the next page — without that, this loop would refill the same
    // rows forever. 120 conversations x 10 nodes = 1,200 rows > one 1,000 chunk.
    const db = new Database(":memory:");
    try {
      createSchema(db);
      const insertConv = db.prepare(
        "INSERT INTO agentic_conversations (id, last_seen_at) VALUES (?, ?)"
      );
      const insertNode = db.prepare(
        "INSERT INTO conversation_turn_nodes (id, conversation_id, last_seen_at) VALUES (?, ?, ?)"
      );
      db.transaction(() => {
        for (let c = 0; c < 120; c += 1) {
          const id = `expired-${c}`;
          insertConv.run(id, EXPIRED_AT);
          for (let n = 0; n < 10; n += 1) insertNode.run(`${id}-${n}`, id, EXPIRED_AT);
        }
      })();

      const result = await mod.pruneExpiredTurnNodes({ db, retentionDays: 30, budgetMs: 30_000 });
      assert.equal(result.deleted, 1_200);
      assert.equal(result.drained, true);
      assert.equal(countAll(db), 0);
    } finally {
      db.close();
    }
  });

  it("does not spin when a victim page yields no deletable rows", async () => {
    // The victim query only asks "has any node"; the delete additionally requires the
    // node to be past the cutoff. An expired conversation whose nodes are all recent
    // therefore matches every page but deletes nothing. Without a no-progress stop the
    // refetch would re-read that same page until the deadline.
    const db = new Database(":memory:");
    try {
      createSchema(db);
      db.prepare("INSERT INTO agentic_conversations (id, last_seen_at) VALUES (?, ?)").run(
        "expired-header",
        EXPIRED_AT
      );
      const insertNode = db.prepare(
        "INSERT INTO conversation_turn_nodes (id, conversation_id, last_seen_at) VALUES (?, ?, ?)"
      );
      for (let n = 0; n < 10; n += 1) {
        insertNode.run(`recent-${n}`, "expired-header", ACTIVE_AT);
      }

      let nowCalls = 0;
      // Must start at the real time: the cutoff is derived from the first read, so a
      // stub near the epoch would put the cutoff in 1969 and expire nothing.
      const base = Date.now();
      const now = () => {
        nowCalls += 1;
        return base + nowCalls;
      };
      const result = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 60_000,
        now,
      });

      assert.equal(result.deleted, 0);
      assert.equal(countAll(db), 10);
      // Bounded number of clock reads: the no-progress stop ends the page loop.
      assert.ok(nowCalls < 20, `expected a quick stop, but now() was read ${nowCalls} times`);
    } finally {
      db.close();
    }
  });

  it("reports not-drained when the deadline cuts a chunk short", async () => {
    const db = new Database(":memory:");
    try {
      seedManySmallConversations(db);
      // A clock that crosses the deadline only after the loop has started, so this
      // really exercises the "short chunk caused by the deadline" branch instead of
      // exiting before the first iteration. Each call advances 1 ms; the budget is
      // 100 ms, and each page pass bills at least one read.
      // Real start (the cutoff comes from the first read). Only every third read
      // advances the clock, so the deadline is tied to work done rather than to the
      // exact number of checks the loop happens to make.
      let clock = Date.now();
      let nowCalls = 0;
      const now = () => {
        nowCalls += 1;
        if (nowCalls % 3 === 0) clock += 20;
        return clock;
      };
      const result = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        // 23 pages are needed to fill one 1,000-row chunk; the budget below lets
        // several pages complete, then expires mid-chunk.
        budgetMs: 60,
        now,
      });
      // The loop ran and deleted some rows, but the deadline cut the chunk short.
      assert.ok(
        result.deleted > 0,
        `expected the loop to delete before the deadline (deleted=${result.deleted}, nowCalls=${nowCalls})`
      );
      assert.equal(result.drained, false, `deleted=${result.deleted} nowCalls=${nowCalls}`);
      // Active rows survive regardless of where the deadline lands.
      assert.equal(countWhere(db, "active-0"), 25);
      assert.equal(countWhere(db, "active-1"), 25);
    } finally {
      db.close();
    }
  });

  it("honours the per-tick chunk cap when the backlog is larger than one tick", async () => {
    const db = new Database(":memory:");
    try {
      createSchema(db);
      const insertConv = db.prepare(
        "INSERT INTO agentic_conversations (id, last_seen_at) VALUES (?, ?)"
      );
      const insertNode = db.prepare(
        "INSERT INTO conversation_turn_nodes (id, conversation_id, last_seen_at) VALUES (?, ?, ?)"
      );
      const seed = db.transaction(() => {
        for (let c = 0; c < 1_000; c += 1) {
          const id = `expired-${c}`;
          insertConv.run(id, EXPIRED_AT);
          for (let n = 0; n < 10; n += 1) insertNode.run(`${id}-${n}`, id, EXPIRED_AT);
        }
      });
      seed();

      // Defaults: 1,000-row chunks x 5 chunks = 5,000 rows per tick.
      const result = await mod.pruneExpiredTurnNodes({ db, retentionDays: 30, budgetMs: 30_000 });
      assert.equal(result.deleted, 5_000);
      assert.equal(result.drained, false);
      assert.equal(countAll(db), 5_000);
    } finally {
      db.close();
    }
  });
});
