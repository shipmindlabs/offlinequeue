/**
 * When the queue stops waiting.
 *
 * A flush that left changes on a backoff is waiting on time, and nothing in
 * this library makes time pass: the next flush comes from the platform. So the
 * queue has to be able to say when the waiting ends — for a background task
 * asked to wake the app at that moment, and for a screen that counts down to
 * the next attempt.
 *
 * The answer is the earliest time a flush would have something new to try: the
 * present for a change already due, the end of its lease for an attempt still
 * on the wire, and nothing at all for a queue whose rows are all accepted or
 * parked.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  memoryStorage,
  OfflineQueue,
  type Operation,
  type Outcome,
  type Storage,
} from "../src/index.ts";

const at = (iso: string) => () => new Date(iso);

/** Let everything pending settle, so "what is on the wire" is a stable answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const accepted = async (): Promise<Outcome> => ({ result: "done" });
const offline = async (): Promise<Outcome> => ({ result: "retry", reason: "offline" });
const refused = async (): Promise<Outcome> => ({
  result: "rejected",
  reason: "title is required",
});

/** A row waiting on a backoff, as a previous run stored it. */
const waitingNote = (id: string, nextAttemptAt: string): Operation => ({
  id,
  kind: "note",
  payload: { text: "hello" },
  idempotencyKey: `key-${id}`,
  createdAt: "2026-08-16T09:00:00.000Z",
  attempts: 1,
  state: "pending",
  lastError: "offline",
  nextAttemptAt,
});

/** A row left in flight by a process that may or may not still be running. */
const inFlightCharge = (startedAt: string): Operation => ({
  id: "op-9",
  kind: "charge",
  payload: { amount: 100 },
  idempotencyKey: "key-charge",
  createdAt: "2026-08-16T09:00:00.000Z",
  attempts: 1,
  state: "in-flight",
  startedAt,
});

function queue(storage: Storage, send: (operation: Operation) => Promise<Outcome>) {
  return new OfflineQueue({ storage, send, now: at("2026-08-16T10:00:00Z"), random: () => 0.5 });
}

test("a queue with nothing outstanding is waiting for nothing", async () => {
  const q = queue(memoryStorage(), accepted);
  await q.load();
  assert.equal(q.dueAt, undefined);

  await q.enqueue("note", { text: "hello" });
  await q.flush();

  assert.equal(q.dueAt, undefined, "an accepted change is not coming back");
});

test("a change that has not been attempted is due now", async () => {
  const q = queue(memoryStorage(), accepted);

  await q.enqueue("note", { text: "hello" });

  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:00:00.000Z");
});

test("a change on a backoff is due when the backoff elapses", async () => {
  const q = queue(memoryStorage(), offline);
  await q.enqueue("note", { text: "hello" });

  const report = await q.flush();

  assert.equal(report.retrying, 1);
  assert.equal(
    q.dueAt?.toISOString(),
    "2026-08-16T10:00:00.750Z",
    "the delay the backoff gave it, not a guess at the next one",
  );
});

test("the earliest of several waits is the answer", async () => {
  const q = queue(
    memoryStorage([
      waitingNote("op-1", "2026-08-16T10:05:00.000Z"),
      waitingNote("op-2", "2026-08-16T10:01:00.000Z"),
    ]),
    accepted,
  );

  await q.load();

  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:01:00.000Z");
});

// Repeating an attempt inside its lease is the duplicate charge, so the moment
// the queue is waiting for is the end of the lease.
test("a change on the wire is due when its lease is", async () => {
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
    leaseMs: 60_000,
  });
  await q.enqueue("charge", { amount: 100 });

  const flushing = q.flush();
  await settle();

  assert.equal(q.operations[0]?.state, "in-flight");
  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:01:00.000Z");

  open();
  await flushing;
  assert.equal(q.dueAt, undefined);
});

test("a lease that is still live is due when it runs out", async () => {
  const q = queue(memoryStorage([inFlightCharge("2026-08-16T09:59:30.000Z")]), accepted);

  await q.load();

  assert.equal(q.outstanding[0]?.state, "in-flight", "the request may still be out");
  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:01:30.000Z", "two minutes from its start");
});

test("an attempt reclaimed on the way in is due now", async () => {
  const q = queue(memoryStorage([inFlightCharge("2026-08-16T09:50:00.000Z")]), accepted);

  await q.load();

  assert.equal(q.outstanding[0]?.state, "pending", "the lease had run out");
  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:00:00.000Z");
});

test("a parked change is not a time the queue is waiting for", async () => {
  const q = queue(memoryStorage(), refused);
  await q.enqueue("note", { title: "" });

  await q.flush();

  assert.equal(q.failed.length, 1);
  assert.equal(q.dueAt, undefined, "nothing is coming for it, and the answer says so");
});

// A stepped-back clock leaves stored times ahead of the present, and the answer
// is read under the same cap a flush would apply to them.
test("a stored time beyond the ceiling is due at the ceiling", async () => {
  const q = queue(memoryStorage([waitingNote("op-1", "2026-08-17T10:00:00.000Z")]), accepted);

  await q.load();

  assert.equal(
    q.dueAt?.toISOString(),
    "2026-08-16T10:05:00.000Z",
    "a day ahead is the longest wait the policy allows",
  );
});
