# offlinequeue

The changes a mobile app made while it could not reach the server, kept until it
can.

Reading offline is easy: cache the response. Writing offline is where apps
break, and they break in four specific ways.

```console
$ npm run demo
in a tunnel
  sent=0 retrying=2 rejected=0
  outstanding: 3
  the second tap on save returned id-3, the row already queued
  next attempt in 750 ms

the app is killed by the OS, and reopened five minutes later
  sent=2 retrying=0 rejected=1
  arrived at the server: photo (key-1), note (key-3)

parked for the user to deal with:
  note: title is required (rejected after 2 attempts)

  the rejected note did not hold up the good one behind it
```

**The change lives in memory and the OS kills the app.** The edit is gone and
nothing says so. Here every change is persisted before `enqueue` resolves.

**No backoff.** A phone that regains a weak signal sends a hundred failed
requests and flattens the battery. Here the delay doubles, is capped, and
carries jitter drawn per change — without which every phone that lost the same
cell tower retries at the same instant and hands the outage back to the server
as a thundering herd.

**A timeout is retried and the server applies it twice.** Two identical charges.
Every change is given an `idempotencyKey` on the device when it is enqueued, and
that key survives restarts and is sent with every attempt, so the server upserts
instead of inserting. Enqueueing a key the queue already holds is a no-op, so a
double tap on save queues one change rather than two. An attempt also records
when it started, so a change still in flight when the process died is recognised
on the next start and returned to pending once its lease has run out — retried
under the same key, and not while the first request may still be on the wire.

**One rejected change blocks everything.** A validation error retried for ever
with the rest of the queue behind it. Here a rejection is parked for a person to
deal with, and other work continues. A change that merely ran out of attempts is
parked too, since a delay that doubles for ever is still a queue that never
stops trying.

## Use

```ts
const queue = new OfflineQueue({
  storage: keyValueStorage(AsyncStorage),
  send: async (operation) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Idempotency-Key": operation.idempotencyKey },
      body: JSON.stringify(operation.payload),
    });
    if (response.ok) return { result: "done" };
    if (response.status === 429 || response.status === 503) {
      const seconds = Number(response.headers.get("Retry-After") ?? NaN);
      return { result: "retry", reason: "server is busy", retryAfterMs: seconds * 1000 };
    }
    if (response.status >= 400 && response.status < 500) {
      return { result: "rejected", reason: await response.text() };
    }
    return { result: "retry", reason: `status ${response.status}` };
  },
});

await queue.load();
await queue.enqueue("note", { title, body });

// when the device can reach the server
await queue.flush();
```

The three outcomes are the whole contract. `done` and `retry` are obvious;
**`rejected` is the one that matters** — it means the server will never accept
this, so retrying is pointless and blocking the queue behind it helps nobody.

A `retry` may carry `retryAfterMs`, the earliest the server said it will take the
request again. It is a floor under the backoff rather than a replacement for it:
the longer of the two is the wait, and `maxDelayMs` is still the longest wait
there is. A figure that is not a wait — `NaN` from a missing header, a negative
number — leaves the backoff to answer alone.

`load` reclaims abandoned attempts on the way in, and `recover` does the same
thing on demand; both are safe to call again, since a reclaim changes nothing
the second time. Set `leaseMs` longer than the slowest request your transport
will allow. A read that fails is not an empty queue: `load` rethrows and the
queue stays unloaded, so `enqueue`, `recover` and `flush` read again rather than
writing over changes nobody managed to see.

## The six states of a change

`state` holds four values, and two of them split in two: six states a screen can
tell apart, and no others. The split is the part worth knowing — a change that
is waiting on a backoff and one that is due need different words, and a refused
change and an exhausted one need different buttons.

```
  enqueue   persisted before it resolves        ──►  pending

  pending   the flush reaches it                ──►  in-flight

  in-flight outcome done                        ──►  done
  in-flight outcome retry, attempts left        ──►  waiting
  in-flight outcome retry, attempts spent       ──►  exhausted   (parked)
  in-flight outcome rejected                    ──►  rejected    (parked)
  in-flight lease run out, recover()            ──►  pending

  waiting   its stored time passes              ──►  pending

  rejected  retry(id)                           ──►  pending
  exhausted retry(id)                           ──►  pending
  rejected  amend(id, payload)                  ──►  pending, under a new key
  rejected  discard(id)                         ──►  gone
  exhausted discard(id)                         ──►  gone
  done      prune()                             ──►  gone
```

`gone` is not a state; it is the row no longer being in storage.

| Name | How it is stored | What it is |
|---|---|---|
| pending | `pending`, nothing in `nextAttemptAt` that is still ahead | due: the next flush attempts it |
| waiting | `pending`, with `nextAttemptAt` in the future | its backoff has not elapsed |
| in-flight | `in-flight`, with `startedAt` | an attempt is on the wire — or died with the process that started it |
| rejected | `failed`, `parkedReason: "rejected"` | the server will never accept it; a person decides |
| exhausted | `failed`, `parkedReason: "exhausted"` | out of `maxAttempts`; a better network may be all it needs |
| done | `done` | accepted, and kept until `prune()` |

`queue.statusOf(operation)` answers with the name in the first column, so a
screen never compares a stored time against the clock itself, and `queue.counts`
is how many rows are in each of the six.

`queue.outstanding` is the five that are not `done`, which is what a "pending
changes" badge counts. `queue.failed` is the two parked ones.

**Into the queue.** `enqueue` writes the row before it resolves, so the change
is on the device before any request exists. Repeating an idempotency key is not
a transition at all: `enqueue` hands back whichever row holds that key, in
whatever state it is in — including `done` and both parked ones.

**pending → in-flight.** The flush takes a lane's oldest change first, sets
`startedAt`, and stores the row before the request leaves. A row that still
looked untried while its request was out is exactly how a crash becomes a
duplicate charge.

**in-flight → done, waiting, rejected or exhausted.** The outcome your `send`
returns decides which, and `maxAttempts` decides between the last two. A row
leaving `in-flight` always loses its `startedAt`, so the lease ends with the
attempt; `done` and both parked states carry no `nextAttemptAt`, because nothing
is coming for them. A rejection parks the change and the rest of its lane
carries on; a retry stops the lane, so later changes to the same entity are not
attempted ahead of it.

**waiting → pending.** By time passing, and by nothing else. `nextAttemptAt` is
a stored time read by the next flush rather than a scheduled callback, so a
backoff set before the operating system suspended the app is still in force when
the app comes back, and a restart is not a way around it.

**in-flight → pending.** Only once the lease has run out, and only through
`load()` or `recover()`. Inside the lease the attempt is assumed to still be
running, and the lane stops rather than sending a second copy. `attempts` does
not go up: an attempt whose outcome nobody recorded is not spent, so being
killed mid-request never parks a change. A row in flight with no `startedAt` has
an unknown age, and is reclaimed on sight.

**A stored time from the future is not waited out.** A device clock steps back —
a user corrects it, or the network tells the phone the truth about a date it
guessed on boot — and every time already written is then ahead of the present by
the size of the step: a lease that will not run out for an hour, a backoff that
has not elapsed since yesterday. So a `startedAt` ahead of now is rewritten to
now, and the lease runs once from the corrected clock rather than being thrown
away, because the request may still be on the wire; a `nextAttemptAt` further
ahead than the backoff could ever have set it is capped to `maxDelayMs`.
`load`, `recover` and `flush` all do this on the way in, and a device whose
clock never moved is never written to for it.

**rejected or exhausted → pending.** `retry(id)`, with `attempts` back to zero
and `parkedReason` cleared, under the original idempotency key.
`amend(id, payload)` is the same move for a rejection the user has fixed, and it
is the one transition that changes the key, because a different payload is a
different request. An exhausted row cannot be amended: its request may have been
applied, and a new key would be how it is applied twice. `discard(id)` is the
other way out, and `retryAll` and `discardAll` make the same two moves for many
rows at once. Nothing else moves a parked row — and nothing moves a `done` one,
whose only remaining event is `prune()`.

**A cancelled flush moves nothing** beyond the attempt already on the wire,
whose outcome is recorded as usual. Everything it did not reach stays `pending`,
including the rest of the lane it stopped in.

### What it refuses to do

**No CRDT, no conflict resolution, no merge.** A payload is bytes this queue
stores and sends unchanged. There is no vector clock, no operational transform,
no last-writer-wins rule over two versions of a note — because the queue sees
one device and a conflict needs two. Which version wins is the server's
decision, and the queue's job is to deliver the change in order, with a key the
server can recognise.

**It does not decide what a `409` means.** Your `send` does: `rejected` parks it
for a person, `retry` tries again under the same key. Only the application knows
whether the server's version can be reconciled, so the library refuses to guess.
A hook for that answer is on the list below, not in here.

**It does not rewrite or combine changes.** Two edits to one note are two
requests, in the order the user made them; they are never collapsed into one, and
a parked change carries exactly the payload that was enqueued until the app
replaces it with `amend`. A screen that wants one row rather than a history
should enqueue under a key derived from the draft — see below.

**It does not promise exactly-once.** It promises at-least-once on the wire and
a stable key on every attempt. Applying that key once is the server's half of
the bargain, and no client can keep it alone.

**It does not order changes to different entities.** Two lanes have no relation,
so nothing says which of them reaches the server first. If two changes must
arrive in order, they must name the same entity.

## One change, one key

`enqueue` generates the key unless you pass one, and it is generated here rather
than asked for, because the server may never hear about the change at all. Pass
your own when the change already has an identity on the device:

```ts
await queue.enqueue("note", { title, body }, `note:${draftId}`);
```

The queue then holds one row however many times the screen calls `enqueue` — a
double tap, an effect that runs twice on a remount, a retried submit. A repeated
key returns the row already queued rather than adding another, including one the
server has already accepted. A parked row is returned the same way, which is why
the ways out of the parking lane are `retry(id)`, `amend(id, payload)` and
`discard(id)` rather than enqueueing again.

The key does not change when an attempt is retried or a parked change is put
back by `retry(id)`, so a repeat on the wire is a repeat the server can
recognise. The one thing that changes it is `amend`, which sends a payload the
server has not seen — a different request, which has to carry a different key.

## The parking lane

`queue.failed` is everything that stopped, which is what a "these did not sync"
screen lists. A parked change keeps the error that stopped it in `lastError` and
says which of the two things happened in `parkedReason`: `rejected` needs a
person, `exhausted` ran out of `maxAttempts` and may only need a better network.
A parked row carries no `nextAttemptAt`, because nothing is coming.

There are three ways out. `discard(id)` drops it. `retry(id)` puts it back in
the queue with its attempt count reset — under the original idempotency key, so
a change the server did receive is still not applied twice. And
`amend(id, payload)` puts it back with a payload the user corrected:

```ts
await queue.amend(rejected.id, { title: "Dinner", body });
```

That one is also the only place a key changes. A key names one exact request,
and a server that remembers keys answers the old one: a corrected title sent
under the refused key is a fix that never lands. So `amend` draws a fresh key,
puts the attempts back to zero, and drops the error that described the payload
that is no longer there.

Only a rejection can be amended. An exhausted change ran out of attempts without
ever getting an answer, so nobody knows whether the server applied it, and a new
key is exactly how it would be applied a second time — `amend` throws rather
than do that quietly. `retry(id)`, under the key the server can recognise, is
the move for that one.

The other two have a form for the whole lane, and each takes a reason, because a
connection that came back is worth another run for what was exhausted and changes
nothing for what was refused:

```ts
await queue.retryAll("exhausted");
await queue.discardAll("rejected");
```

Without a reason they take every parked row. Both answer how many rows moved, and
write to the device once however many that is, or not at all when it is none.

## In order, but not one at a time

Two changes to the same thing have to arrive in the order the user made them: a
queue that reorders an edit and a delete applies them backwards. Two changes to
different things have no such relation, and one stuck photo upload should not
hold a note behind it.

So order is kept per entity, and an entity is whatever your changes touch — you
name it:

```ts
new OfflineQueue({
  storage,
  send,
  entityOf: (operation) => (operation.payload as { noteId?: string }).noteId ?? operation.kind,
  concurrency: 4,
});
```

Changes to one entity are a lane: attempted oldest first, and the lane stops at
the first change that has to be tried again rather than stepping over it. Lanes
never wait for each other — `flush` runs up to `concurrency` of them at once,
four by default, so a note goes out while a photo for another entity is still on
the wire. Lower it to one for a server that dislikes parallel writes.

A parked change is the exception parking exists for: its lane carries on past
it, because nothing is coming for that row and holding the rest back helps
nobody.

`entityOf` defaults to the kind, so a queue that names no entity behaves as it
always did — ordered within a kind, concurrent across kinds.

## On the network, not on a timer

A flush is work for the moment the phone can reach the server, so it starts on a
connectivity event and stops on the loss of one:

```ts
const stop = queue.start((listener) =>
  NetInfo.addEventListener((state) => listener(Boolean(state.isInternetReachable))),
);

// on sign-out, or when the screen that owns the queue goes away
stop();
```

There is no timer in here, and that is the point. A `setTimeout` set in the
foreground does not survive the operating system suspending the app: it never
fires, or it fires late in a batch at a moment nobody chose. So a backoff is a
stored time rather than a pending callback, and it is read by the next flush —
which the platform asks for, on reconnect or on foreground.

`queue.dueAt` is when that next flush would have something to try, for an app
that wants to ask the platform for a wake-up or show a countdown. It is the
present for a change already due, the end of the backoff for one that is waiting,
the end of the lease for one on the wire, and `undefined` when every row is
accepted or parked.

Losing the connection cancels the flush in progress, rather than letting it walk
the rest of the queue spending an attempt per change on requests that cannot
arrive. The attempt already on the wire is finished and its outcome recorded,
because walking away from it would leave a lease nobody closes and a row whose
fate is unknown. Everything after it stays pending.

Events arrive in bursts — coming out of a tunnel is several of them — and one
flush per event would put the same queue on the wire twice, so a burst is one
flush, then one more if something asked while it ran. A flush started from an
event has no caller to throw to; pass a second argument to `start` to hear about
a read or a write that failed.

`flush` takes a cancel token of your own for the same reasons — a sign-out, a
screen that is going away:

```ts
const controller = new AbortController();
await queue.flush({ signal: controller.signal });
```

An `AbortSignal` fits, and so does anything else with an `aborted` boolean.
`queue.cancel()` does the same to the flush the queue started itself.

## Telling the screen

Rows move while the screen showing them does nothing, so `subscribe` calls a
listener with the rows as they stand after each change, and returns the way to
stop:

```ts
const unsubscribe = queue.subscribe((operations) => {
  renderList(operations);
  renderBadge(queue.outstanding.length);
});
```

A flush that moved nothing is not announced. The array is replaced rather than
edited, so comparing identities is enough to know something changed, which is what
`useSyncExternalStore` does with `queue.operations`. The listener runs as the
change is recorded, before its write has landed, and one that throws neither
fails the change nor silences the next listener.

A backoff that elapses changes no row, so nobody is told: a change goes from
waiting to pending by the clock alone, and `queue.dueAt` is when to look again.

## Storage

A change becomes a stored row before any network call, so the store is the one
piece that has to be real. Three adapters answer the same interface, and the
choice is one line:

```ts
keyValueStorage(AsyncStorage)  // anything with getItem/setItem
mmkvStorage(new MMKV())        // the same two operations, synchronous
memoryStorage()                // tests, and a first run before storage is wired
```

A second argument names the key, because two queues in one app must not share
one. Writing your own adapter is two methods, `load` and `save`. Throw from
`load` when the store cannot answer, rather than returning `[]`: an empty array
is a claim that the device holds nothing, and the queue believes it and writes
over whatever was there. A flush has several lanes in flight at once, and the
queue serialises its writes so two of them never overlap: an adapter is only
ever asked to save one thing at a time. It is asked to load one thing at a time
too — however many callers find the queue unloaded, they wait on one read,
because a second read settling on top of the first would drop whatever was
enqueued in between.

A value that is not a queue is not thrown away. The two real adapters copy it to
`${key}.quarantine` before the queue starts empty, and a third argument is how
the app hears about it — `load` answers with operations, so otherwise a store
that held something unreadable looks exactly like one that held nothing:

```ts
keyValueStorage(AsyncStorage, "offlinequeue", {
  onQuarantine: ({ quarantineKey, error }) => report(`kept at ${quarantineKey}: ${error}`),
});
```

`error` is the parse failure for bytes that do not parse, and
`stored value is not an array` for valid JSON of another shape. A key with
nothing under it is not a quarantine, and neither is a value that reads as a
queue: a first run is not a device holding something nobody can explain.

The copy comes before the empty queue, so the write that replaces the stored
value replaces something that still exists elsewhere. It is never a write over
an earlier copy: if `${key}.quarantine` already holds different bytes, `load`
throws, the queue stays unloaded, and both cells are left exactly as they were —
that slot is the only copy of a value nobody could read, and keeping the newer
one at its expense is the loss the quarantine exists to prevent. A quarantine
write that itself fails ends the load for the same reason: a copy that did not
land is not a copy.

## No React Native import

Storage, transport and connectivity arrive as functions. `AsyncStorage` fits
`KeyValueStore`, MMKV fits `SyncKeyValueStore` and `NetInfo.addEventListener`
fits `Connectivity` without this package knowing any of them exists, which is
why every behaviour above is tested in a plain test runner rather than needing a
device.

It also means the same queue runs in a web app, a worker, or a server-side test
of your own sync logic.

## Three smaller decisions

Three things can go wrong around the store, and they are three different
failures with three different answers.

**A read that failed is not an empty queue.** It has said nothing about what the
device holds, so the failure travels: `load` rethrows, the queue stays unloaded,
and `enqueue`, `flush` and `recover` reject rather than write until a later read
succeeds. One transient failure plus one `enqueue` must not be how a night's
changes are written over.

**A value that is not a queue reads as empty.** A key collision or a
half-written value is bad, and an app that will not start is worse, so a value
that cannot be decoded is not passed on as a failure — the queue starts empty
and the next write replaces it. The bytes are copied to `${key}.quarantine`
first and `onQuarantine` says so, so what was there can be looked at rather than
only vanishing. If that copy cannot be made — the slot already holds different
bytes, or the write fails — the load fails instead, and nothing is written over.

**A write that failed throws.** Swallowing it would lose a change silently,
which is the exact thing this exists to prevent.

## Status

| | |
|---|---|
| Implemented | durable enqueue, device-generated idempotency keys that dedupe on enqueue and stay stable across restarts and retries, AsyncStorage / MMKV / in-memory adapters behind one interface, a failed read that travels rather than being taken for an empty queue, a stored value that is not a queue read as an empty one, kept aside under `${key}.quarantine` and reported through `onQuarantine`, a quarantine slot that is already occupied ending the load rather than being written over, exponential backoff with per-item jitter and a ceiling, a server-told retry delay as a floor under that backoff, in-flight leases with idempotent recovery of abandoned attempts, stored times ahead of the present corrected when the device clock steps back, an attempt limit, parking that keeps the last error and why it stopped, requeueing or discarding a parked change, or all of them by reason, amending a rejected change with a new payload under a fresh key, ordering per entity with unrelated entities flushed concurrently under a limit, flushing on connectivity events with cancellation and no timers, the time the next attempt is due, change notifications for a screen, the six states and their counts read off the queue, prune |
| Not yet | a conflict-resolution hook for `409`, batching several operations into one request, a React hook wrapping `start`, encryption at rest |

## Development

```bash
npm test        # node --test, no device and no network
npm run demo
npm run typecheck
```

## License

MIT © [Shipmind Labs](https://shipmindlabs.com)
