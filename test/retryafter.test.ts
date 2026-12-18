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

import { memoryStorage, OfflineQueue, type Outcome } from "../src/index.ts";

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
