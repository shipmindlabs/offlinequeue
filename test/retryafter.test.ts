/**
 * When the server says when to come back.
 *
 * A 429 or a 503 often answers with the time it will take the request again,
 * and a client that ignores it spends an attempt on an answer it already has —
 * then another, and the rate limit it keeps walking into is the one it keeps
 * extending.
 *
 * So a `retry` outcome may carry that figure, and it is a floor under the
 * backoff rather than a replacement for it: the exponential keeps growing
 * underneath, the longer of the two is the wait, and the ceiling the app set is
 * still the longest wait there is — because it is the only one a stored time is
 * ever read under.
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

/** A server that is busy, and says for how long. */
const rateLimited = (retryAfterMs?: number) => async (): Promise<Outcome> => ({
  result: "retry",
  reason: "too many requests",
  retryAfterMs,
});

function queue(send: () => Promise<Outcome>, maxAttempts = 8) {
  return new OfflineQueue({
    storage: memoryStorage(),
    send,
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
    maxAttempts,
  });
}

test("the wait the server asked for is the wait the row gets", async () => {
  const q = queue(rateLimited(30_000));
  await q.enqueue("note", { text: "hello" });

  const report = await q.flush();

  assert.equal(report.retrying, 1);
  assert.equal(
    q.outstanding[0]?.nextAttemptAt,
    "2026-08-16T10:00:30.500Z",
    "thirty seconds, and a little jitter so a tower's worth of phones do not return together",
  );
  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:00:30.500Z");
});

test("a figure shorter than the backoff does not shorten it", async () => {
  const q = queue(rateLimited(0));
  await q.enqueue("note", { text: "hello" });

  await q.flush();

  assert.equal(q.delayFor(1), 750);
  assert.equal(
    q.outstanding[0]?.nextAttemptAt,
    "2026-08-16T10:00:00.750Z",
    "the exponential underneath is not abandoned because the server was polite",
  );
});

test("a figure beyond the ceiling waits the ceiling", async () => {
  const q = queue(rateLimited(24 * 60 * 60 * 1000));
  await q.enqueue("note", { text: "hello" });

  await q.flush();

  assert.equal(
    q.outstanding[0]?.nextAttemptAt,
    "2026-08-16T10:05:00.000Z",
    "maxDelayMs is the longest wait the app allowed, and the cap a stored time is read under",
  );
  assert.equal(q.dueAt?.toISOString(), "2026-08-16T10:05:00.000Z");
});

test("a figure that is not a wait leaves the backoff to answer", async () => {
  for (const asked of [Number.NaN, -1000, Number.POSITIVE_INFINITY]) {
    const q = queue(rateLimited(asked));
    await q.enqueue("note", { text: "hello" });

    await q.flush();

    assert.equal(q.outstanding[0]?.nextAttemptAt, "2026-08-16T10:00:00.750Z", `for ${asked}`);
  }
});

// Being told to come back later is still a failed attempt, and the limit is
// what stops a queue that would otherwise be told to come back for ever.
test("it is still an attempt, and the last one parks the change", async () => {
  const q = queue(rateLimited(30_000), 1);
  await q.enqueue("note", { text: "hello" });

  const report = await q.flush();

  assert.equal(report.exhausted, 1);
  assert.equal(q.failed[0]?.parkedReason, "exhausted");
  assert.equal(q.failed[0]?.lastError, "too many requests");
  assert.equal(
    q.failed[0]?.nextAttemptAt,
    undefined,
    "nothing is coming for a parked row, whatever the server asked for",
  );
  assert.equal(q.dueAt, undefined);
});

test("the next flush leaves it alone until the time the server named", async () => {
  const sent: string[] = [];
  let clock = new Date("2026-08-16T10:00:00Z");
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async () => {
      sent.push(clock.toISOString());
      return { result: "retry", reason: "too many requests", retryAfterMs: 30_000 };
    },
    now: () => clock,
    random: () => 0.5,
  });
  await q.enqueue("note", { text: "hello" });

  await q.flush();
  assert.equal(sent.length, 1);

  clock = new Date("2026-08-16T10:00:20Z");
  const early = await q.flush();

  assert.equal(sent.length, 1, "twenty seconds in, the server has not asked to see it again");
  assert.equal(early.retrying, 1);

  clock = new Date("2026-08-16T10:00:31Z");
  await q.flush();

  assert.equal(sent.length, 2, "past the figure it named, the change is tried again");
  assert.equal(q.outstanding[0]?.attempts, 2);
});

// Jitter that could shorten the wait would spend an attempt on an answer that
// is already known, so the lowest draw there is lands on the figure itself.
test("the jitter is only ever added to the figure", async () => {
  let attempts = 0;
  let clock = new Date("2026-08-16T10:00:00Z");
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async () => {
      attempts++;
      return { result: "retry", reason: "too many requests", retryAfterMs: 30_000 };
    },
    now: () => clock,
    random: () => 0,
  });
  await q.enqueue("note", { text: "hello" });
  await q.flush();

  assert.equal(q.outstanding[0]?.nextAttemptAt, "2026-08-16T10:00:30.000Z");

  clock = new Date("2026-08-16T10:00:29.999Z");
  await q.flush();
  assert.equal(attempts, 1, "a millisecond early is still early");

  clock = new Date("2026-08-16T10:00:30.000Z");
  await q.flush();
  assert.equal(attempts, 2, "and the moment it named is not");
});

test("two changes told the same figure do not come back together", async () => {
  // Each change draws twice: once for its backoff, once for the server's figure.
  const draws = [0, 0, 0, 1];
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: rateLimited(30_000),
    now: at("2026-08-16T10:00:00Z"),
    random: () => draws.shift() ?? 0.5,
  });
  await q.enqueue("note", {});
  await q.enqueue("photo", {});

  await q.flush();

  assert.deepEqual(
    q.outstanding.map((operation) => operation.nextAttemptAt),
    ["2026-08-16T10:00:30.000Z", "2026-08-16T10:00:31.000Z"],
  );
});

// A server that answers every attempt with the same short figure must not hold
// the queue at that pace: the exponential goes on growing underneath it.
test("the backoff overtakes a figure the server keeps repeating", async () => {
  let clock = new Date("2026-08-16T10:00:00Z");
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: rateLimited(2000),
    now: () => clock,
    random: () => 0.5,
  });
  await q.enqueue("note", { text: "hello" });

  const waits: number[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    await q.flush();
    const next = new Date(q.outstanding[0]!.nextAttemptAt!);
    waits.push(next.getTime() - clock.getTime());
    clock = next;
  }

  assert.deepEqual(waits, [2500, 2500, 3000, 6000], "the longer of the two, every time");
});

test("a figure belongs to the answer that carried it", async () => {
  const answers: Outcome[] = [
    { result: "retry", reason: "too many requests", retryAfterMs: 30_000 },
    { result: "retry", reason: "offline" },
  ];
  let clock = new Date("2026-08-16T10:00:00Z");
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async () => answers.shift() ?? { result: "done" },
    now: () => clock,
    random: () => 0.5,
  });
  await q.enqueue("note", { text: "hello" });
  await q.flush();

  clock = new Date("2026-08-16T10:01:00Z");
  await q.flush();

  assert.equal(q.outstanding[0]?.lastError, "offline");
  assert.equal(
    q.outstanding[0]?.nextAttemptAt,
    "2026-08-16T10:01:01.500Z",
    "the second failure named no time, so the second backoff is the whole wait",
  );
});

// A wait past the ceiling would look like the work of a stepped-back clock on
// the next cold start, and be rewritten. The jitter must not push it there.
test("a wait at the ceiling survives a restart as it was written", async () => {
  const cells = memoryStorage();
  let writes = 0;
  const storage: Storage = {
    load: () => cells.load(),
    save: async (operations) => {
      writes++;
      await cells.save(operations);
    },
  };
  const first = new OfflineQueue({
    storage,
    send: rateLimited(5 * 60 * 1000 - 100),
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
  });
  await first.enqueue("note", { text: "hello" });
  await first.flush();
  assert.equal(first.outstanding[0]?.nextAttemptAt, "2026-08-16T10:05:00.000Z");

  let attempts = 0;
  let clock = new Date("2026-08-16T10:00:00Z");
  const second = new OfflineQueue({
    storage,
    send: async () => {
      attempts++;
      return { result: "done" };
    },
    now: () => clock,
    random: () => 0.5,
  });
  const before = writes;
  await second.load();

  assert.equal(writes, before, "there was nothing to correct, so nothing was written");
  assert.equal(second.outstanding[0]?.nextAttemptAt, "2026-08-16T10:05:00.000Z");

  clock = new Date("2026-08-16T10:04:59Z");
  await second.flush();
  assert.equal(attempts, 0, "a restart is not a way around what the server asked for");

  clock = new Date("2026-08-16T10:05:00Z");
  await second.flush();
  assert.equal(attempts, 1);
  assert.equal(second.outstanding.length, 0);
});

test("a clock that steps back does not stretch the server's figure past the ceiling", async () => {
  let attempts = 0;
  let clock = new Date("2026-08-16T10:00:00Z");
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async () => {
      attempts++;
      return { result: "retry", reason: "too many requests", retryAfterMs: 30_000 };
    },
    now: () => clock,
    random: () => 0.5,
  });
  await q.enqueue("note", { text: "hello" });
  await q.flush();

  clock = new Date("2026-08-16T09:00:00Z");
  await q.flush();

  assert.equal(attempts, 1, "the change is still waiting");
  assert.equal(
    q.outstanding[0]?.nextAttemptAt,
    "2026-08-16T09:05:00.000Z",
    "for the longest wait the app allowed, not for an hour and thirty seconds",
  );

  clock = new Date("2026-08-16T09:05:00Z");
  await q.flush();
  assert.equal(attempts, 2);
});

// One busy endpoint says nothing about the others, and a change behind the
// limited one must not overtake it just because it carries no wait of its own.
test("a rate-limited change holds its own lane and no other", async () => {
  const sent: unknown[] = [];
  const q = new OfflineQueue({
    storage: memoryStorage(),
    send: async (operation: Operation): Promise<Outcome> => {
      sent.push(operation.payload);
      return operation.kind === "note"
        ? { result: "retry", reason: "too many requests", retryAfterMs: 30_000 }
        : { result: "done" };
    },
    now: at("2026-08-16T10:00:00Z"),
    random: () => 0.5,
  });
  await q.enqueue("note", "first note");
  await q.enqueue("note", "second note");
  await q.enqueue("photo", "photo");

  const report = await q.flush();
  await q.flush();

  assert.equal(report.sent, 1);
  assert.equal(report.retrying, 1);
  assert.deepEqual([...sent].sort(), ["first note", "photo"], "the second note was never sent");
  assert.deepEqual(
    q.operations.map((operation) => q.statusOf(operation)),
    ["waiting", "pending", "done"],
  );
  assert.equal(q.operations[1]?.attempts, 0, "and it spent no attempt on the wait");
});
