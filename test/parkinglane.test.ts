/**
 * The parking lane, emptied in one go.
 *
 * A "these did not sync" screen has buttons over the whole list as well as over
 * each row, and the two parked reasons want different ones: the connection came
 * back, so every exhausted change deserves another run, while each refusal
 * still needs a person. Walking `queue.failed` with `retry(id)` is a write and
 * a redraw per row, over an array that is replaced underneath the loop — so the
 * whole-list move is one call, one write and one notification.
 *
 * It moves parked rows and nothing else, and it never changes an idempotency
 * key, for the reason `retry(id)` does not: the server may have received the
 * change, and a repeat it can recognise is the whole point.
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

/** A server that refuses notes outright, and cannot be reached for anything else. */
const answer = async (operation: Operation): Promise<Outcome> =>
  operation.kind === "note"
    ? { result: "rejected", reason: "title is required" }
    : { result: "retry", reason: "offline" };

/** The same device, counting the writes the queue asks of it. */
function counting(cells: Storage) {
  let writes = 0;
  const storage: Storage = {
    load: () => cells.load(),
    save: async (operations) => {
      writes++;
      await cells.save(operations);
    },
  };
  return {
    storage,
    get writes() {
      return writes;
    },
  };
}

/** Everything the screen was told, in the order it was told. */
function watcher(q: OfflineQueue) {
  const seen: (readonly Operation[])[] = [];
  q.subscribe((operations) => seen.push(operations));
  return {
    seen,
    get calls() {
      return seen.length;
    },
  };
}

/** One attempt and a change is out of them, which is a shorter test. */
function queue(storage: Storage, send: (operation: Operation) => Promise<Outcome> = answer) {
  return new OfflineQueue({
    storage,
    send,
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
    maxAttempts: 1,
  });
}

/** A parking lane with one of each: a refusal, and a change out of attempts. */
async function parked(storage: Storage) {
  const q = queue(storage);
  await q.enqueue("note", { title: "" }, "key-note");
  await q.enqueue("photo", { name: "beach.jpg" }, "key-photo");

  const report = await q.flush();

  assert.equal(report.rejected, 1);
  assert.equal(report.exhausted, 1);
  assert.equal(q.failed.length, 2);
  return q;
}

test("the connection is back, and the exhausted changes go back in the queue", async () => {
  const q = await parked(memoryStorage());

  const moved = await q.retryAll("exhausted");

  assert.equal(moved, 1, "the refusal is not one of them");
  const photo = q.operations.find((operation) => operation.kind === "photo");
  assert.equal(photo?.state, "pending");
  assert.equal(photo?.attempts, 0, "the limit applies to the new run");
  assert.equal(photo?.parkedReason, undefined);
  assert.equal(photo?.idempotencyKey, "key-photo", "under the key the server can recognise");
  assert.deepEqual(
    q.failed.map((operation) => operation.parkedReason),
    ["rejected"],
    "the refused note is still waiting for a person",
  );
});

test("without a reason it is the whole parking lane", async () => {
  const q = await parked(memoryStorage());

  assert.equal(await q.retryAll(), 2);

  assert.equal(q.failed.length, 0);
  assert.deepEqual(
    q.outstanding.map((operation) => `${operation.kind}:${operation.state}`),
    ["note:pending", "photo:pending"],
  );
});

test("however many rows move, the device is written once and the screen told once", async () => {
  const device = counting(memoryStorage());
  const q = await parked(device.storage);
  const before = device.writes;
  const screen = watcher(q);

  assert.equal(await q.retryAll(), 2);

  assert.equal(device.writes - before, 1, "not one write per row");
  assert.equal(screen.calls, 1, "and not one redraw per row");
  assert.equal(screen.seen[0], q.operations);
  assert.equal(
    (await device.storage.load()).filter((operation) => operation.state === "pending").length,
    2,
    "the one write carried both rows",
  );
});

test("a parking lane with nothing in it is not a write", async () => {
  const device = counting(memoryStorage());
  const q = queue(device.storage);
  await q.enqueue("note", { title: "Dinner" }, "key-ok");
  const before = device.writes;
  const screen = watcher(q);

  assert.equal(await q.retryAll(), 0);
  assert.equal(await q.discardAll(), 0);

  assert.equal(device.writes - before, 0, "nothing moved, so nothing was stored");
  assert.equal(screen.calls, 0, "and the screen was left alone");
  assert.equal(q.outstanding.length, 1, "the change that was never parked is untouched");
});

test("the user clears the list, and only the parked rows go", async () => {
  const device = counting(memoryStorage());
  const q = queue(device.storage, async (operation): Promise<Outcome> => {
    if (operation.kind === "star") return { result: "done" };
    return answer(operation);
  });
  await q.enqueue("note", { title: "" }, "key-note");
  await q.enqueue("photo", { name: "beach.jpg" }, "key-photo");
  await q.enqueue("star", { note: "42" }, "key-star");
  await q.flush();
  assert.equal(q.failed.length, 2);

  const dropped = await q.discardAll();

  assert.equal(dropped, 2);
  assert.equal(q.failed.length, 0);
  assert.deepEqual(
    q.operations.map((operation) => `${operation.kind}:${operation.state}`),
    ["star:done"],
    "an accepted change is not in the parking lane",
  );
  assert.deepEqual(await device.storage.load(), [...q.operations], "and the device agrees");
});

test("the refusals are cleared and the exhausted ones kept for a better network", async () => {
  const q = await parked(memoryStorage());

  assert.equal(await q.discardAll("rejected"), 1);

  assert.deepEqual(
    q.failed.map((operation) => operation.parkedReason),
    ["exhausted"],
    "nothing is coming for a refusal, and a better network may be all the other needs",
  );
  assert.equal(q.operations.length, 1);
});

test("a change put back in the queue goes out under the key it already had", async () => {
  const sent: string[] = [];
  let online = false;
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async (operation) => {
      if (!online) return { result: "retry", reason: "offline" };
      sent.push(operation.idempotencyKey);
      return { result: "done" };
    },
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
    maxAttempts: 1,
  });
  await q.enqueue("photo", { name: "beach.jpg" }, "key-photo");
  await q.flush();
  assert.equal(q.failed[0]?.parkedReason, "exhausted");

  online = true;
  assert.equal(await q.retryAll("exhausted"), 1);
  const report = await q.flush();

  assert.equal(report.sent, 1);
  assert.deepEqual(sent, ["key-photo"], "a repeat the server can recognise");
});

// A screen that offers the button before anything has been loaded must not
// write a queue of its own over what the device holds.
test("retrying over an unloaded queue reads the device first", async () => {
  const cells = memoryStorage([
    {
      id: "op-1",
      kind: "note",
      payload: { title: "" },
      idempotencyKey: "key-note",
      createdAt: "2026-08-16T09:00:00.000Z",
      attempts: 2,
      state: "failed",
      lastError: "title is required",
      parkedReason: "rejected",
    },
  ]);
  const q = queue(cells);

  assert.equal(await q.retryAll(), 1);

  assert.equal(q.operations.length, 1, "the stored row, not a fresh queue over it");
  assert.equal((await cells.load())[0]?.state, "pending");
  assert.equal((await cells.load())[0]?.idempotencyKey, "key-note");
});
