/**
 * The six states a screen tells apart.
 *
 * `state` is four values and a pair of times, and a screen needs six: a change
 * waiting on a backoff wants different words from one that is due, and a
 * refused change wants a different button from one that ran out of attempts.
 * Arriving at the splits means comparing a stored time against the clock, which
 * is the queue's own rule rather than something every screen should repeat.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { memoryStorage, OfflineQueue, type Operation, type Outcome } from "../src/index.ts";

const at = (iso: string) => () => new Date(iso);

/** Let everything pending settle, so "what is on the wire" is a stable answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const offline = async (): Promise<Outcome> => ({ result: "retry", reason: "offline" });

/** A change that ran out of attempts, as a previous run stored it. */
const exhaustedUpload: Operation = {
  id: "op-9",
  kind: "upload",
  payload: { name: "beach.jpg" },
  idempotencyKey: "key-upload",
  createdAt: "2026-08-16T09:00:00.000Z",
  attempts: 8,
  state: "failed",
  lastError: "offline",
  parkedReason: "exhausted",
};

/** A parked row from a version that did not record why it stopped. */
const parkedWithoutReason: Operation = {
  id: "op-7",
  kind: "note",
  payload: { title: "" },
  idempotencyKey: "key-old",
  createdAt: "2026-08-16T09:00:00.000Z",
  attempts: 2,
  state: "failed",
  lastError: "title is required",
};

/** A row whose stored backoff is not a time at all. */
const unreadableTime: Operation = {
  id: "op-3",
  kind: "note",
  payload: { text: "hello" },
  idempotencyKey: "key-note",
  createdAt: "2026-08-16T09:00:00.000Z",
  attempts: 1,
  state: "pending",
  lastError: "offline",
  nextAttemptAt: "not a time",
};

test("a change nobody has attempted yet is pending", async () => {
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: offline,
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
  });

  const note = await q.enqueue("note", { text: "hello" });

  assert.equal(q.statusOf(note), "pending");
  assert.equal(q.counts.pending, 1);
  assert.equal(q.counts.done, 0);
});

// Waiting and due are one stored value apart, and two different things to say.
test("a change on a backoff is waiting until its stored time passes", async () => {
  let clock = new Date("2026-08-16T10:00:00Z");
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: offline,
    now: () => clock,
    random: () => 0.5,
  });
  await q.enqueue("note", { text: "hello" });

  const report = await q.flush();
  assert.equal(report.retrying, 1);

  const row = q.operations[0];
  assert.equal(row.state, "pending", "which is all the stored row says");
  assert.equal(q.statusOf(row), "waiting");
  assert.equal(q.counts.waiting, 1);

  clock = new Date("2026-08-16T10:00:01Z");

  assert.equal(q.statusOf(row), "pending", "its time passed, and nothing had to be written");
  assert.equal(q.counts.pending, 1);
});

test("a change on the wire is in flight until its outcome lands", async () => {
  let open: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async () => {
      await held;
      return { result: "done" };
    },
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
  });
  await q.enqueue("charge", { amount: 100 });

  const flushing = q.flush();
  await settle();

  assert.equal(q.statusOf(q.operations[0]), "in-flight");
  assert.equal(q.counts["in-flight"], 1);

  open();
  await flushing;

  assert.equal(q.statusOf(q.operations[0]), "done");
  assert.equal(q.counts["in-flight"], 0);
});

// Both are stored as failed, and the screen needs two different buttons.
test("a refused change and an exhausted one are two different states", async () => {
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async (operation) =>
      operation.kind === "note"
        ? { result: "rejected", reason: "title is required" }
        : { result: "retry", reason: "offline" },
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
    maxAttempts: 1,
  });
  await q.enqueue("note", { title: "" });
  await q.enqueue("sync", {});

  const report = await q.flush();

  assert.equal(report.rejected, 1);
  assert.equal(report.exhausted, 1);
  assert.deepEqual(
    q.failed.map((operation) => operation.state),
    ["failed", "failed"],
  );
  assert.deepEqual(
    q.failed.map((operation) => q.statusOf(operation)),
    ["rejected", "exhausted"],
  );
});

test("the six are counted, and the five that are not done are the outstanding ones", async () => {
  const q = new OfflineQueue({
    storage: memoryStorage([exhaustedUpload]),
    send: async (operation) => {
      if (operation.kind === "photo") return { result: "done" };
      if (operation.kind === "note") return { result: "rejected", reason: "title is required" };
      return { result: "retry", reason: "offline" };
    },
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
  });
  await q.enqueue("photo", { name: "holiday.jpg" });
  await q.enqueue("note", { title: "" });
  await q.enqueue("sync", {});

  await q.flush();
  await q.enqueue("note", { title: "Dinner" });

  assert.deepEqual(q.counts, {
    pending: 1,
    waiting: 1,
    "in-flight": 0,
    rejected: 1,
    exhausted: 1,
    done: 1,
  });
  assert.equal(q.outstanding.length, 4, "everything but the accepted one");
  assert.equal(q.failed.length, 2, "and the two parked ones");
});

test("a parked row that does not say why reads as the one a person can act on", async () => {
  const q = new OfflineQueue({
    storage: memoryStorage([parkedWithoutReason]),
    send: offline,
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
    newKey: () => "key-new",
  });
  await q.load();

  assert.equal(q.statusOf(q.operations[0]), "rejected");

  const amended = await q.amend("op-7", { title: "Dinner" });

  assert.equal(amended.idempotencyKey, "key-new", "which is the state amend accepts");
  assert.equal(q.statusOf(q.operations[0]), "pending");
});

test("a stored time nobody can read is due, as a flush reads it too", async () => {
  const sent: string[] = [];
  const q = new OfflineQueue({
    storage: memoryStorage([unreadableTime]),
    send: async (operation) => {
      sent.push(operation.id);
      return { result: "done" };
    },
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
  });
  await q.load();

  assert.equal(q.statusOf(q.operations[0]), "pending");

  await q.flush();

  assert.deepEqual(sent, ["op-3"], "the flush agreed and attempted it");
});
