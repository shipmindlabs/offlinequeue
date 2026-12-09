/**
 * The screen is told when the queue moves.
 *
 * A badge counting unsent changes and a list of the parked ones are read off
 * the queue, and nothing reads them again on its own: a row going on the wire,
 * an outcome recorded, a backoff set, a queue read off the device all happen
 * while the screen showing them does nothing at all.
 *
 * So every change is announced once, with the rows as they then stand — and a
 * flush that moved nothing is announced not at all, because a screen redrawn
 * for a flush that did nothing is noise.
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

const accepted = async (): Promise<Outcome> => ({ result: "done" });
const offline = async (): Promise<Outcome> => ({ result: "retry", reason: "offline" });
const refused = async (): Promise<Outcome> => ({
  result: "rejected",
  reason: "title is required",
});

/** A row waiting on a backoff, as a previous run stored it. */
const waitingNote = (nextAttemptAt: string): Operation => ({
  id: "op-1",
  kind: "note",
  payload: { text: "hello" },
  idempotencyKey: "key-note",
  createdAt: "2026-08-16T09:00:00.000Z",
  attempts: 1,
  state: "pending",
  lastError: "offline",
  nextAttemptAt,
});

function queue(storage: Storage, send: (operation: Operation) => Promise<Outcome>) {
  return new OfflineQueue({ storage, send, now: at("2026-08-16T10:00:00Z"), random: () => 0.5 });
}

/** Everything the screen was told, in the order it was told. */
function watcher(q: OfflineQueue) {
  const seen: (readonly Operation[])[] = [];
  const unsubscribe = q.subscribe((operations) => seen.push(operations));
  return {
    seen,
    unsubscribe,
    get calls() {
      return seen.length;
    },
  };
}

test("a change recorded is a change the screen hears about", async () => {
  const q = queue(memoryStorage(), accepted);
  const screen = watcher(q);

  await q.enqueue("note", { text: "hello" });

  assert.equal(screen.calls, 1, "the empty device it read first was not news");
  assert.deepEqual(
    screen.seen[0]?.map((operation) => operation.state),
    ["pending"],
  );
});

test("the rows found on the device are the first thing the screen is told", async () => {
  const q = queue(memoryStorage([waitingNote("2026-08-16T10:01:00.000Z")]), accepted);
  const screen = watcher(q);

  await q.load();

  assert.equal(screen.calls, 1, "a read that reclaimed nothing still found something");
  assert.equal(screen.seen[0]?.length, 1);
});

// Reconnects are frequent, and most of them have nothing to do.
test("a flush that moved nothing is not news", async () => {
  const q = queue(memoryStorage([waitingNote("2026-08-16T10:01:00.000Z")]), accepted);
  await q.load();
  const screen = watcher(q);

  const report = await q.flush();

  assert.equal(report.retrying, 1, "the row is waiting on its backoff");
  assert.equal(screen.calls, 0, "and the screen was left alone");
});

test("the wire and the outcome are two changes, in that order", async () => {
  const q = queue(memoryStorage(), accepted);
  await q.enqueue("note", { text: "hello" });
  const screen = watcher(q);

  await q.flush();

  assert.deepEqual(
    screen.seen.map((rows) => rows[0]?.state),
    ["in-flight", "done"],
    "the spinner, and then the tick",
  );
});

test("a change parked for a person is announced like any other", async () => {
  const q = queue(memoryStorage(), refused);
  await q.enqueue("note", { title: "" });
  const screen = watcher(q);

  await q.flush();

  const last = screen.seen.at(-1);
  assert.equal(last?.[0]?.state, "failed");
  assert.equal(last?.[0]?.parkedReason, "rejected", "which is the word the screen needs");
  assert.equal(q.failed.length, 1);
});

test("the ways out of the parking lane are changes too", async () => {
  const q = queue(memoryStorage(), refused);
  const parked = await q.enqueue("note", { title: "" });
  await q.flush();
  const screen = watcher(q);

  await q.amend(parked.id, { title: "Dinner" });
  assert.equal(screen.calls, 1);
  assert.equal(screen.seen[0]?.[0]?.state, "pending");

  await q.discard(parked.id);
  assert.equal(screen.calls, 2);
  assert.deepEqual(screen.seen[1], []);

  await q.discard(parked.id);
  assert.equal(screen.calls, 2, "a discard that removed nothing is not news");
});

// An identity check is all a screen has to do, which is what
// useSyncExternalStore compares.
test("every notification is a new array, and the last is what the queue holds", async () => {
  const q = queue(memoryStorage(), offline);
  const screen = watcher(q);

  await q.enqueue("note", { text: "one" });
  await q.enqueue("note", { text: "two" });
  await q.flush();

  assert.equal(screen.calls, 4);
  assert.equal(new Set(screen.seen).size, 4, "no two of them are the same array");
  assert.equal(screen.seen.at(-1), q.operations);
});

test("unsubscribing stops it", async () => {
  const q = queue(memoryStorage(), accepted);
  const screen = watcher(q);

  await q.enqueue("note", { text: "one" });
  screen.unsubscribe();
  await q.enqueue("note", { text: "two" });

  assert.equal(screen.calls, 1);
  assert.equal(q.operations.length, 2, "the change was still recorded");
});

// A change already written down must not be undone by the screen drawing it.
test("a listener that throws neither fails the change nor silences the next", async () => {
  const q = queue(memoryStorage(), accepted);
  const heard: number[] = [];
  q.subscribe(() => {
    throw new Error("the screen is gone");
  });
  q.subscribe((operations) => heard.push(operations.length));

  const recorded = await q.enqueue("note", { text: "hello" });

  assert.equal(recorded.state, "pending");
  assert.deepEqual(heard, [1], "the second listener still heard about it");
  assert.equal(q.operations.length, 1);
});
