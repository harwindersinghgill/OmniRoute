import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";

const mod = await import("../../src/lib/db/cleanup.ts");

function seed(db: Database.Database, expiredNodes: number, activeNodes: number): void {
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
  const expiredAt = "2026-01-01T00:00:00.000Z";
  const recentAt = new Date().toISOString();
  db.prepare("INSERT INTO agentic_conversations (id, last_seen_at) VALUES (?, ?)").run(
    "expired",
    expiredAt
  );
  db.prepare("INSERT INTO agentic_conversations (id, last_seen_at) VALUES (?, ?)").run(
    "active",
    recentAt
  );
  const insert = db.prepare(
    "INSERT INTO conversation_turn_nodes (id, conversation_id, last_seen_at) VALUES (?, ?, ?)"
  );
  const batch = db.transaction((count: number, conversationId: string, at: string) => {
    for (let index = 0; index < count; index += 1) {
      insert.run(`${conversationId}-${index}`, conversationId, at);
    }
  });
  batch(expiredNodes, "expired", expiredAt);
  batch(activeNodes, "active", expiredAt);
}

function count(db: Database.Database, conversationId: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS c FROM conversation_turn_nodes WHERE conversation_id = ?")
      .get(conversationId) as { c: number }
  ).c;
}

describe("PERM-3 convergent turn-node retention", () => {
  it("drains expired rows across multiple chunks and preserves active conversations", async () => {
    const db = new Database(":memory:");
    try {
      seed(db, 12_000, 200);
      const result = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 10_000,
        chunkSize: 5_000,
      });
      assert.equal(result.deleted, 12_000);
      assert.equal(count(db, "expired"), 0);
      assert.equal(count(db, "active"), 200);
    } finally {
      db.close();
    }
  });

  it("drains multiple 1,000-row chunks per tick", async () => {
    const db = new Database(":memory:");
    try {
      seed(db, 12_000, 50);
      const result = await mod.pruneExpiredTurnNodes({ db, retentionDays: 30 });
      // Defaults: 1,000-row chunks x 5 chunks = 5,000 rows per tick.
      assert.equal(result.deleted, 5_000);
      assert.equal(result.drained, false);
      assert.equal(count(db, "expired"), 7_000);
      assert.equal(count(db, "active"), 50);
    } finally {
      db.close();
    }
  });

  it("uses the conversation index for the per-conversation delete", () => {
    const db = new Database(":memory:");
    try {
      seed(db, 100, 10);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${mod.TURN_NODE_DELETE_SQL}`)
        .all(
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
          1_000
        ) as Array<{ detail: string }>;
      const details = plan.map((row) => row.detail).join(" | ");
      assert.match(details, /idx_turn_nodes_conversation/);
    } finally {
      db.close();
    }
  });

  it("does nothing when the per-tick budget is already exhausted", async () => {
    const db = new Database(":memory:");
    try {
      seed(db, 100, 10);
      const result = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 0,
        chunkSize: 5_000,
      });
      assert.equal(result.deleted, 0);
      assert.equal(count(db, "expired"), 100);
      assert.equal(count(db, "active"), 10);
    } finally {
      db.close();
    }
  });

  it("is idempotent once the backlog is drained", async () => {
    const db = new Database(":memory:");
    try {
      seed(db, 5_000, 50);
      const first = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 10_000,
        chunkSize: 5_000,
      });
      assert.equal(first.deleted, 5_000);
      const second = await mod.pruneExpiredTurnNodes({
        db,
        retentionDays: 30,
        budgetMs: 10_000,
        chunkSize: 5_000,
      });
      assert.equal(second.deleted, 0);
      assert.equal(count(db, "active"), 50);
    } finally {
      db.close();
    }
  });

  it("sweeps orphan nodes whose conversation row is gone", async () => {
    const db = new Database(":memory:");
    try {
      seed(db, 10, 5);
      db.prepare(
        "INSERT INTO conversation_turn_nodes (id, conversation_id, last_seen_at) VALUES (?, ?, ?)"
      ).run("ghost-1", "ghost", "2026-01-01T00:00:00.000Z");
      await mod.pruneExpiredTurnNodes({ db, retentionDays: 30 });
      const ghosts = (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM conversation_turn_nodes WHERE conversation_id = 'ghost'"
          )
          .get() as { c: number }
      ).c;
      assert.equal(ghosts, 0);
    } finally {
      db.close();
    }
  });
});

describe("PERM-3 cleanup switch and cadence", () => {
  it("treats legacy falsy values as disabled", () => {
    assert.equal(mod.isTurnNodeCleanupEnabled(undefined), true);
    assert.equal(mod.isTurnNodeCleanupEnabled({ autoCleanupEnabled: true }), true);
    for (const value of [false, 0, "0", "false"]) {
      assert.equal(
        mod.isTurnNodeCleanupEnabled({ autoCleanupEnabled: value }),
        false,
        String(value)
      );
    }
  });

  it("defaults to a 30-minute interval", () => {
    assert.equal(mod.TURN_NODES_CLEANUP_INTERVAL_MS, 30 * 60 * 1000);
  });
});
