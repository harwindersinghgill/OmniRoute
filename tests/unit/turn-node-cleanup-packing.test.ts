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

  it("reports not-drained when the deadline cuts a chunk short", async () => {
    const db = new Database(":memory:");
    try {
      seedManySmallConversations(db);
      // Real Date.now bumping by 1 ms per call: the expiry check bills time, so a
      // frozen stub would block the loop before it ever runs. The budget of 1 ms is
      // spent within the first few calls, leaving the chunk short.
      let clock = 0;
      const now = () => {
        clock += 1;
        return clock;
      };
      const result = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 1,
        now,
      });
      assert.equal(result.drained, false);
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
