/**
 * A durable queue of changes a phone made while it could not reach the server.
 *
 * Reading offline is easy — cache the response. Writing offline is where mobile
 * apps break, and they break in four specific ways:
 *
 *   1. The change is kept in memory, and the operating system kills the app in
 *      the background. The user's edit is gone and nothing says so.
 *   2. The retry has no backoff, so a phone that regains a weak signal sends a
 *      hundred failed requests and drains the battery.
 *   3. A request that timed out is retried, and the server, which did receive
 *      it, applies it twice. Two identical charges.
 *   4. Everything stops behind one change the server will never accept — a
 *      validation failure retried for ever, with the rest of the queue behind it.
 *
 * This is the queue and the policy. It performs no network calls and touches no
 * React Native module: storage, transport and connectivity arrive as functions,
 * which is why all of the above is testable in a plain test runner.
 */

export type OperationState = "pending" | "in-flight" | "failed" | "done";

/**
 * Why a parked operation stopped. The two need different words on screen and
 * different actions from the user: a rejection wants the change edited or
 * dropped, an exhausted one often only wants a better network.
 */
export type ParkedReason = "rejected" | "exhausted";

/**
 * The six states a screen tells apart: `state` with its two splits made. A
 * change waiting on a backoff is stored as `pending` like one that is due, and
 * a refused change is stored as `failed` like one that ran out of attempts —
 * and neither pair reads the same to a person.
 */
export type ChangeStatus =
  | "pending"
  | "waiting"
  | "in-flight"
  | "rejected"
  | "exhausted"
  | "done";

export type Operation<T = unknown> = {
  readonly id: string;
  /** What kind of change this is. The caller's vocabulary, not this library's. */
  readonly kind: string;
  readonly payload: T;
  /**
   * Given on the device when the change was recorded, and sent with every
   * attempt so the server can upsert rather than insert. Without this, a
   * retried timeout becomes a duplicate charge. It is also what the queue
   * dedupes on: enqueueing this key again is a no-op.
   */
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly attempts: number;
  readonly state: OperationState;
  /** Why it last failed, kept for the screen that shows the user. */
  readonly lastError?: string;
  /** Set while the operation is parked, alongside the error that parked it. */
  readonly parkedReason?: ParkedReason;
  /** Earliest time to try again, from the backoff. */
  readonly nextAttemptAt?: string;
  /**
   * When the attempt now in flight began, present only while it is in flight.
   * This is the lease clock: it is how a cold start tells an attempt that is
   * still running from one that died with the process that started it.
   */
  readonly startedAt?: string;
};

/** Somewhere the queue survives the app being killed. */
export type Storage = {
  load(): Promise<Operation[]>;
  save(operations: readonly Operation[]): Promise<void>;
};

/** How an attempt ended. The distinction is the whole point. */
export type Outcome =
  /** The server accepted it. */
  | { readonly result: "done" }
  /**
   * The server refused it and always will — a validation error, a deleted
   * record, a permission failure. Retrying is pointless and blocks everything
   * behind it.
   */
  | { readonly result: "rejected"; readonly reason: string }
  /** The attempt failed for a reason that may pass: offline, timeout, 5xx. */
  | {
      readonly result: "retry";
      readonly reason: string;
      /**
       * The earliest the server will take this request again, when it said so —
       * a `Retry-After` on a 429, a deploy window on a 503. A floor under the
       * backoff rather than a replacement for it, and capped by `maxDelayMs`.
       */
      readonly retryAfterMs?: number;
    };

export type Send = (operation: Operation) => Promise<Outcome>;

/**
 * Something a caller can flip to stop a flush. An `AbortSignal` is one of
 * these, and so is `{ aborted: true }`.
 */
export type CancelToken = { readonly aborted: boolean };

/** Undo a subscription. */
export type Unsubscribe = () => void;

/**
 * Told that the queue moved, with the rows as they now stand. What a badge
 * counting unsent changes, and a "did not sync" list, are redrawn from.
 */
export type ChangeListener = (operations: readonly Operation[]) => void;

/**
 * A source of connectivity events: hand it a listener, get back the way to stop
 * listening. `NetInfo.addEventListener` is one of these once its state object
 * is reduced to a boolean.
 */
export type Connectivity = (listener: (online: boolean) => void) => Unsubscribe;

export type FlushOptions = {
  /** Stops the flush between attempts. */
  readonly signal?: CancelToken;
};

export type QueueOptions = {
  readonly storage: Storage;
  readonly send: Send;
  /**
   * What a change touches — the thing its order is kept against. Two changes
   * to one entity are sent in the order they were made; changes to different
   * entities never wait for each other. Defaults to the kind, which orders a
   * change against every other change of its kind.
   */
  readonly entityOf?: (operation: Operation) => string;
  /**
   * How many entities may be flushed at once. Because ordering is per entity,
   * this limits unrelated changes in flight together and is never a way for two
   * changes to one entity to overtake each other.
   */
  readonly concurrency?: number;
  /** First retry delay in milliseconds. Doubles each attempt. */
  readonly baseDelayMs?: number;
  /** Ceiling for the backoff, so a long outage does not push retries to hours. */
  readonly maxDelayMs?: number;
  /** After this many attempts an operation is parked as failed. */
  readonly maxAttempts?: number;
  /**
   * How long an attempt is believed to be alive. Past it, a row still in
   * flight is treated as the remains of a process that died mid-request and is
   * returned to pending. Longer than the slowest request the transport allows.
   */
  readonly leaseMs?: number;
  readonly now?: () => Date;
  /** Injectable so a test is not at the mercy of a random. */
  readonly random?: () => number;
  readonly newId?: () => string;
  /**
   * How a change gets its idempotency key when the caller supplies none.
   * Injectable for tests, and for an app that already has a client id for the
   * thing being changed.
   */
  readonly newKey?: () => string;
};

export type FlushReport = {
  readonly sent: number;
  /** Refused by the server, and parked for that reason. */
  readonly rejected: number;
  /** Parked for running out of attempts rather than for being refused. */
  readonly exhausted: number;
  readonly retrying: number;
  /** True when something is still waiting, whether now or after a delay. */
  readonly remaining: boolean;
};

/** The running count of one flush, filled in by the lanes as they go. */
type Tally = { sent: number; rejected: number; exhausted: number; retrying: number };

/**
 * A key for one change on one device.
 *
 * A counter is wrong here even though it reads better: it restarts at one with
 * the process, so a second run of the app would hand the server a key it has
 * already seen, and the upsert would quietly drop a change that was not a
 * repeat at all.
 */
function deviceKey(): string {
  const source: { randomUUID?: () => string } | undefined = globalThis.crypto;
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  const part = () => Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${part()}${part()}`;
}

export class OfflineQueue {
  #operations: Operation[] = [];
  #options: Required<QueueOptions>;
  #loaded = false;
  #loading: Promise<void> | undefined;
  #counter = 0;
  #writing: Promise<void> = Promise.resolve();
  #unsubscribe: Unsubscribe | undefined;
  #token: { aborted: boolean } | undefined;
  #running = false;
  #again = false;
  #listeners: ChangeListener[] = [];
  /** Bumped by every change to the rows, and compared against what was told. */
  #revision = 0;
  #notified = 0;

  constructor(options: QueueOptions) {
    this.#options = {
      entityOf: (operation) => operation.kind,
      concurrency: 4,
      baseDelayMs: 1000,
      maxDelayMs: 5 * 60 * 1000,
      maxAttempts: 8,
      leaseMs: 2 * 60 * 1000,
      now: () => new Date(),
      random: Math.random,
      newId: () => `op-${++this.#counter}`,
      newKey: deviceKey,
      ...options,
    };
  }

  get operations(): readonly Operation[] {
    return this.#operations;
  }

  /** Everything not yet accepted, which is what a "pending changes" badge counts. */
  get outstanding(): readonly Operation[] {
    return this.#operations.filter((o) => o.state !== "done");
  }

  /**
   * Operations parked for a person to deal with, whether refused by the server
   * or out of attempts. Each carries the error that stopped it and which of
   * the two it was, which is the whole content of a "did not sync" screen.
   */
  get failed(): readonly Operation[] {
    return this.#operations.filter((o) => o.state === "failed");
  }

  /**
   * Which of the six states a row is in.
   *
   * Two of the four stored values split: a change waiting on a backoff is
   * stored as `pending` like one that is due, and a refused change is stored as
   * `failed` like one that ran out of attempts. A screen needs the splits —
   * different words, different buttons — and arriving at them means comparing a
   * stored time against the clock, which is the queue's rule rather than
   * something every screen should repeat.
   *
   * A row in flight reads as in flight whether or not its lease has run out,
   * because what returns it to pending is `load` or `recover` rather than a
   * screen looking at it. A parked row that does not say why it stopped reads
   * as `rejected`: the one a person can act on, and the one `amend` accepts.
   */
  statusOf(operation: Operation): ChangeStatus {
    return this.#statusAt(operation, this.#options.now().getTime());
  }

  /**
   * How many rows are in each of the six states — a badge, a spinner and a
   * "did not sync" count in one read, against one reading of the clock.
   */
  get counts(): Record<ChangeStatus, number> {
    const now = this.#options.now().getTime();
    const counts: Record<ChangeStatus, number> = {
      pending: 0,
      waiting: 0,
      "in-flight": 0,
      rejected: 0,
      exhausted: 0,
      done: 0,
    };
    for (const operation of this.#operations) counts[this.#statusAt(operation, now)]++;
    return counts;
  }

  #statusAt(operation: Operation, now: number): ChangeStatus {
    if (operation.state === "done") return "done";
    if (operation.state === "failed") {
      return operation.parkedReason === "exhausted" ? "exhausted" : "rejected";
    }
    if (operation.state === "in-flight") return "in-flight";
    const waiting = operation.nextAttemptAt ? Date.parse(operation.nextAttemptAt) : NaN;
    // A stored time nobody can read is no reason to hold a row back, and a
    // flush attempts it too.
    return waiting > now ? "waiting" : "pending";
  }

  /**
   * The moment the queue stops waiting: the earliest time a flush would have
   * something new to try, and `undefined` when nothing is outstanding.
   *
   * Nothing in here makes time pass — a backoff is a stored time and the next
   * flush comes from the platform — so an app that wants to be woken for a
   * waiting change, or to tell the user when the next attempt is, has to be
   * able to ask when that is. A change already due answers the present; an
   * attempt still on the wire answers the end of its lease, which is when
   * repeating it stops being the duplicate; and a time a stepped-back clock
   * left further ahead than the policy could have written is read under the
   * same cap a flush would apply to it.
   */
  get dueAt(): Date | undefined {
    const now = this.#options.now().getTime();
    const ceiling = now + this.#options.maxDelayMs;
    let earliest: number | undefined;
    for (const operation of this.#operations) {
      // Nothing is coming for an accepted or a parked row.
      if (operation.state === "done" || operation.state === "failed") continue;
      const due = this.#dueTime(operation, now, ceiling);
      if (earliest === undefined || due < earliest) earliest = due;
    }
    return earliest === undefined ? undefined : new Date(earliest);
  }

  /** When one outstanding row would next be attempted, never before the present. */
  #dueTime(operation: Operation, now: number, ceiling: number): number {
    if (operation.state === "in-flight") {
      const startedAt = operation.startedAt ? Date.parse(operation.startedAt) : NaN;
      // A lease nobody can read is reclaimed on sight, so the row is due now.
      if (Number.isNaN(startedAt)) return now;
      return Math.max(now, Math.min(startedAt, now) + this.#options.leaseMs);
    }
    const waiting = operation.nextAttemptAt ? Date.parse(operation.nextAttemptAt) : NaN;
    if (Number.isNaN(waiting)) return now;
    return Math.max(now, Math.min(waiting, ceiling));
  }

  /**
   * Hear about every change to the rows, so a screen can show them.
   *
   * Nothing else announces itself: a row goes on the wire, an outcome is
   * recorded, a backoff is set, a queue is read off the device — all of it
   * while the screen displaying the queue does nothing at all. The listener is
   * called once per change with the rows as they then stand, and not at all
   * for a flush that moved nothing, because that is not news.
   *
   * The array is replaced rather than edited, so comparing identities is enough
   * to know something changed. The call happens as the change is recorded,
   * before its write to storage has landed, because the queue in memory is what
   * the screen is showing and a write that failed still travels to whoever
   * asked for it. It also happens in the middle of a flush, so a listener
   * belongs to the screen rather than calling back into the queue.
   */
  subscribe(listener: ChangeListener): Unsubscribe {
    this.#listeners.push(listener);
    return () => {
      this.#listeners = this.#listeners.filter((waiting) => waiting !== listener);
    };
  }

  /**
   * Read what survived the app being killed, and reclaim what it interrupted.
   *
   * A read that failed is not knowledge that the device holds nothing, so the
   * failure travels and the queue stays unloaded: `enqueue`, `recover` and
   * `flush` read again rather than writing a fresh queue over changes nobody
   * managed to see.
   *
   * One read answers every caller that arrives before it lands, because a
   * second read settling on top of the first would drop whatever was enqueued
   * in between.
   */
  async load(): Promise<void> {
    if (this.#loaded) return;
    const reading = (this.#loading ??= this.#read());
    try {
      await reading;
    } finally {
      // A failed read leaves nothing to keep, so the next caller tries again.
      if (!this.#loaded && this.#loading === reading) this.#loading = undefined;
    }
  }

  async #read(): Promise<void> {
    const stored = await this.#options.storage.load();
    this.#operations = stored;
    // An empty device holds what the queue already held, and is not a change.
    if (stored.length > 0) this.#revision++;
    this.#loaded = true;
    await this.recover();
    // A read that reclaimed nothing wrote nothing, and the rows it found are
    // still the first thing a watching screen has to be told.
    this.#notify();
  }

  /**
   * Return abandoned attempts to pending, and answer how many were reclaimed.
   *
   * An operation left in flight has an unknown fate: the server may or may not
   * have applied it. Until the lease runs out the attempt is assumed to still
   * be running, so it is not sent a second time; after it, the attempt is taken
   * to have died with its process and the row goes back to pending, where the
   * idempotency key is what makes sending it again safe.
   *
   * Times a stepped-back clock left ahead of the present are corrected first,
   * so a row is not held in flight or kept waiting for the size of the step.
   *
   * Reclaiming changes nothing but the state, so a second pass finds nothing
   * and writes nothing. Safe to call on every cold start, foreground or
   * reconnect.
   */
  async recover(): Promise<number> {
    await this.load();
    const now = this.#options.now().getTime();
    const corrected = this.#correctStoredTimes(now);
    const stuck = this.#operations.filter(
      (operation) => operation.state === "in-flight" && this.#leaseExpired(operation, now),
    );
    for (const operation of stuck) {
      this.#replace(operation.id, { state: "pending", startedAt: undefined });
    }
    if (stuck.length > 0 || corrected > 0) await this.#persist();
    return stuck.length;
  }

  /**
   * Record a change. It is persisted before this resolves.
   *
   * The change is given a key on the device unless the caller passes one, and
   * enqueueing a key the queue already holds does nothing but hand back the row
   * already there. So a key derived from what the user edited —
   * `note:${draftId}` — makes a double tap on save, or an effect that runs
   * twice on a remount, one change rather than two.
   *
   * Loads first when the caller has not: persisting before loading would write
   * a one-element queue over everything that survived the last run, and a
   * forgotten load() must not be a way to lose a night's changes. A read that
   * failed stops the write for the same reason.
   */
  async enqueue<T>(kind: string, payload: T, idempotencyKey?: string): Promise<Operation<T>> {
    await this.load();
    const key = idempotencyKey ?? this.#options.newKey();
    // Accepted rows count too: one that reached the server is exactly the change
    // that must not be queued a second time.
    const existing = this.#operations.find((operation) => operation.idempotencyKey === key);
    if (existing) return existing as Operation<T>;

    const operation: Operation<T> = {
      id: this.#options.newId(),
      kind,
      payload,
      idempotencyKey: key,
      createdAt: this.#options.now().toISOString(),
      attempts: 0,
      state: "pending",
    };
    // A new array rather than a push, so an identity check tells a screen that
    // something changed.
    this.#operations = [...this.#operations, operation as Operation];
    this.#revision++;
    await this.#persist();
    return operation;
  }

  /**
   * Flush while the device is online, and stop when it is not.
   *
   * Nothing is scheduled here, because a timer set in the foreground does not
   * survive the operating system suspending the app: it never fires, or it
   * fires late in a batch at a moment nobody chose. Work starts on an event
   * from the platform instead, and a backoff is a stored time rather than a
   * pending callback, so it is still in force after the process that set it is
   * gone.
   *
   * Most platform sources report the current state on subscribe, which is what
   * starts the first flush.
   */
  start(connectivity: Connectivity, onError?: (error: unknown) => void): Unsubscribe {
    this.stop();
    this.#unsubscribe = connectivity((online) => {
      if (!online) {
        this.cancel();
        return;
      }
      // A flush that starts from an event has no caller to throw to, so a read
      // or write that failed goes to onError or nowhere.
      this.#run().catch((error: unknown) => onError?.(error));
    });
    return () => this.stop();
  }

  /** Stop listening for connectivity, and cancel a flush that is running. */
  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.cancel();
  }

  /**
   * Ask the running flush to stop once the attempt now on the wire has ended.
   *
   * That attempt is not abandoned: walking away from it would leave a lease
   * nobody closes and an outcome nobody recorded — a row whose fate is unknown
   * until the lease runs out.
   */
  cancel(): void {
    if (this.#token) this.#token.aborted = true;
  }

  /**
   * Try everything that is due.
   *
   * Changes to one entity are a lane: attempted oldest first, and the lane
   * stops at the first one that has to be tried again, because a queue that
   * reorders an edit and a delete applies them backwards. Lanes have no such
   * relation to each other, so they run together — up to `concurrency` of them,
   * which is what keeps one stuck upload from holding up anything but itself.
   *
   * A cancelled flush stops between attempts and leaves everything it did not
   * reach pending, for the next connection.
   */
  async flush(options: FlushOptions = {}): Promise<FlushReport> {
    await this.load();

    const signal = options.signal;
    const now = this.#options.now();
    // A clock that stepped back left stored times ahead of the present, and a
    // row must not wait out the size of the step before it is tried again.
    this.#correctStoredTimes(now.getTime());
    const tally: Tally = { sent: 0, rejected: 0, exhausted: 0, retrying: 0 };

    const lanes = new Map<string, Operation[]>();
    for (const operation of this.#operations) {
      if (operation.state === "done" || operation.state === "failed") continue;
      const entity = this.#options.entityOf(operation);
      const waiting = lanes.get(entity);
      if (waiting) waiting.push(operation);
      else lanes.set(entity, [operation]);
    }

    const due = [...lanes.values()];
    let next = 0;
    const workers = Math.max(1, Math.min(this.#options.concurrency, due.length));
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (next < due.length) {
          if (signal?.aborted) return;
          await this.#runLane(due[next++]!, now, tally, signal);
        }
      }),
    );

    await this.#persist();
    return { ...tally, remaining: this.outstanding.length > 0 };
  }

  /**
   * Exponential backoff with jitter, drawn afresh for each operation.
   *
   * The jitter is not decoration. Without it every phone that lost the same
   * cell tower retries at the same instant, and the server gets the outage back
   * as a thundering herd the moment it recovers.
   */
  delayFor(attempts: number): number {
    const exponential = this.#options.baseDelayMs * 2 ** (attempts - 1);
    const capped = Math.min(exponential, this.#options.maxDelayMs);
    return Math.round(capped * (0.5 + this.#options.random() * 0.5));
  }

  /**
   * Put a parked operation back in the queue under the key it already carries:
   * an exhausted change deserves another run now that the network is back, or
   * the server's complaint was about something other than the payload.
   *
   * The attempt count starts again, so the limit applies to the new run rather
   * than being already spent. The idempotency key does not change, so a change
   * the server did receive is still not applied twice — which is also why this
   * cannot carry a new payload: the key names a request the server has already
   * answered. That move is `amend`.
   */
  async retry(id: string): Promise<void> {
    await this.load();
    const parked = this.#operations.find((operation) => operation.id === id);
    if (!parked || parked.state !== "failed") return;
    this.#replace(id, {
      state: "pending",
      attempts: 0,
      parkedReason: undefined,
      nextAttemptAt: undefined,
      startedAt: undefined,
    });
    await this.#persist();
  }

  /**
   * Put every parked change back in the queue — or every one parked for one
   * reason — and answer how many moved.
   *
   * The reason is the point of taking one: a connection that came back is a
   * reason to try every exhausted change again, and no reason at all to send
   * what the server refused a second time. The two are two buttons on the same
   * screen. Each row moves exactly as `retry(id)` moves it, under the key it
   * already carries, so nothing here is a way for a change the server did
   * receive to be applied twice.
   *
   * However many rows move, the device is written once and the listeners are
   * told once; a call that matched nothing writes nothing.
   */
  async retryAll(reason?: ParkedReason): Promise<number> {
    await this.load();
    const parked = this.#parked(reason);
    for (const operation of parked) {
      this.#replace(operation.id, {
        state: "pending",
        attempts: 0,
        parkedReason: undefined,
        nextAttemptAt: undefined,
        startedAt: undefined,
      });
    }
    if (parked.length > 0) await this.#persist();
    return parked.length;
  }

  /**
   * Amend a rejected change: the same row, a new payload, a new key.
   *
   * The key is new because a key names one exact request. A server that
   * remembers keys answers the old one, so the corrected payload sent under the
   * old key is a fix that never lands. The attempts start again and the error
   * goes with the payload it described.
   *
   * Only a rejection qualifies. An exhausted change ran out of attempts without
   * ever getting an answer, so nobody knows whether the server applied it, and
   * a new key is precisely how it would be applied a second time: that one is
   * refused rather than quietly amended.
   */
  async amend<T>(id: string, payload: T): Promise<Operation<T>> {
    await this.load();
    const parked = this.#operations.find((operation) => operation.id === id);
    if (!parked || parked.state !== "failed") {
      throw new Error(`amend: ${id} is not a parked change`);
    }
    if (parked.parkedReason === "exhausted") {
      throw new Error(
        `amend: ${id} is exhausted rather than rejected — the server may have applied it, ` +
          `and a new key is how it would be applied twice; retry or discard it instead`,
      );
    }
    this.#replace(id, {
      payload,
      idempotencyKey: this.#options.newKey(),
      state: "pending",
      attempts: 0,
      lastError: undefined,
      parkedReason: undefined,
      nextAttemptAt: undefined,
      startedAt: undefined,
    });
    const amended = this.#operations.find((operation) => operation.id === id)!;
    await this.#persist();
    return amended as Operation<T>;
  }

  /** Drop a parked operation, e.g. after the user acknowledges it. */
  async discard(id: string): Promise<void> {
    await this.load();
    const remaining = this.#operations.filter((operation) => operation.id !== id);
    if (remaining.length !== this.#operations.length) {
      this.#operations = remaining;
      this.#revision++;
    }
    await this.#persist();
  }

  /**
   * Drop every parked change — or every one parked for one reason — and answer
   * how many went.
   *
   * The "clear the list" to `discard(id)`'s one row, and like it a way out only
   * for a change that stopped: nothing pending, in flight or accepted is
   * removed by it. One write and one notification however many rows go, and
   * neither when none matched.
   */
  async discardAll(reason?: ParkedReason): Promise<number> {
    await this.load();
    const dropped = this.#parked(reason);
    if (dropped.length === 0) return 0;
    const going = new Set(dropped.map((operation) => operation.id));
    this.#operations = this.#operations.filter((operation) => !going.has(operation.id));
    this.#revision++;
    await this.#persist();
    return dropped.length;
  }

  /** The parked rows: all of them, or those that stopped for one reason. */
  #parked(reason?: ParkedReason): Operation[] {
    return this.#operations.filter(
      (operation) =>
        operation.state === "failed" && (reason === undefined || operation.parkedReason === reason),
    );
  }

  /** Forget accepted operations. Nothing else is removed. */
  async prune(): Promise<void> {
    await this.load();
    const remaining = this.#operations.filter((operation) => operation.state !== "done");
    if (remaining.length !== this.#operations.length) {
      this.#operations = remaining;
      this.#revision++;
    }
    await this.#persist();
  }

  /**
   * One flush at a time, and one more afterwards if the platform spoke while it
   * ran.
   *
   * Connectivity events arrive in bursts — coming out of a tunnel is several of
   * them — and a flush per event would put one queue on the wire twice over.
   */
  async #run(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    try {
      do {
        this.#again = false;
        const token = { aborted: false };
        this.#token = token;
        try {
          await this.flush({ signal: token });
        } finally {
          this.#token = undefined;
        }
      } while (this.#again);
    } finally {
      this.#running = false;
    }
  }

  /**
   * One entity's changes, in the order they were made.
   *
   * Nothing here overtakes anything else: the first change that has to wait —
   * for its backoff, or because its attempt is still out on the wire — ends the
   * lane for this flush. A parked change is the exception the parking lane
   * exists for, and the lane carries on past it.
   */
  async #runLane(
    lane: readonly Operation[],
    now: Date,
    tally: Tally,
    signal?: CancelToken,
  ): Promise<void> {
    for (const operation of lane) {
      // Between attempts is the only place a flush can stop: the connection is
      // gone, and the rest of the lane would spend its attempts on failures.
      if (signal?.aborted) return;
      if (operation.state === "in-flight" && !this.#leaseExpired(operation, now.getTime())) {
        // An attempt inside its lease is still out on the wire. Sending it
        // again is the duplicate the whole idempotency story exists to avoid.
        tally.retrying++;
        return;
      }
      if (operation.nextAttemptAt && new Date(operation.nextAttemptAt) > now) {
        tally.retrying++;
        return;
      }

      this.#replace(operation.id, { state: "in-flight", startedAt: now.toISOString() });
      await this.#persist();

      const outcome = await this.#attempt(operation);
      if (outcome.result === "done") {
        this.#replace(operation.id, {
          state: "done",
          attempts: operation.attempts + 1,
          nextAttemptAt: undefined,
          startedAt: undefined,
        });
        tally.sent++;
        continue;
      }

      if (outcome.result === "rejected") {
        // Parked, not retried: the server will never accept it, and holding the
        // rest of the entity's changes behind it helps nobody.
        this.#park(operation, "rejected", outcome.reason);
        tally.rejected++;
        continue;
      }

      const attempts = operation.attempts + 1;
      if (attempts >= this.#options.maxAttempts) {
        // The limit is the other end of the backoff: a delay that doubles for
        // ever is still a queue that never stops trying.
        this.#park({ ...operation, attempts }, "exhausted", outcome.reason);
        tally.exhausted++;
        continue;
      }

      const delay = this.#retryDelay(outcome.retryAfterMs, attempts);
      this.#replace(operation.id, {
        state: "pending",
        attempts,
        lastError: outcome.reason,
        nextAttemptAt: new Date(now.getTime() + delay).toISOString(),
        startedAt: undefined,
      });
      tally.retrying++;
      // Later changes to this entity wait, so ordering survives.
      return;
    }
  }

  /**
   * How long a change waits when the server said when to come back.
   *
   * `retryAfterMs` is the earliest the server will take the request again, and
   * asking before then spends an attempt on an answer that is already known. So
   * it is a floor under the backoff rather than a replacement for it: the
   * exponential keeps growing underneath, and the longer of the two is the
   * wait. A figure beyond `maxDelayMs` waits `maxDelayMs`, which is the longest
   * wait the app allowed and the only one a stored time is ever read under — a
   * wait past it would not survive the next clock correction anyway. A figure
   * that is not a wait at all leaves the backoff to answer alone.
   *
   * A little is added on top of the server's own figure for the reason the
   * backoff carries jitter at all: every phone told the same number would
   * otherwise come back at the same instant.
   */
  #retryDelay(retryAfterMs: number | undefined, attempts: number): number {
    const backoff = this.delayFor(attempts);
    if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
      return backoff;
    }
    const spread = Math.round(retryAfterMs + this.#options.baseDelayMs * this.#options.random());
    return Math.min(Math.max(spread, backoff), this.#options.maxDelayMs);
  }

  #park(operation: Operation, reason: ParkedReason, error: string): void {
    this.#replace(operation.id, {
      state: "failed",
      attempts: operation.attempts + (reason === "rejected" ? 1 : 0),
      lastError: error,
      parkedReason: reason,
      // A parked row that kept its next attempt would promise the screen a
      // retry that is never coming.
      nextAttemptAt: undefined,
      startedAt: undefined,
    });
  }

  /**
   * Bring stored times that are ahead of the present back into the present, and
   * answer how many rows were rewritten.
   *
   * A device clock can step back — a user correcting it, or the network telling
   * the phone the truth — and every time already written is then ahead of now
   * by the size of the step. Left alone, a lease has not run out for an hour
   * and a backoff has not elapsed since yesterday: the queue waits out a step
   * nobody asked it to serve.
   *
   * A `startedAt` ahead of now becomes now, so the lease runs once from the
   * corrected clock rather than from a moment that has not happened — the
   * attempt may still be on the wire, and reclaiming it on sight would be the
   * duplicate the lease exists to prevent. A `nextAttemptAt` further ahead than
   * the backoff could ever have set it is capped to `maxDelayMs`, which is the
   * longest wait the policy allows.
   */
  #correctStoredTimes(now: number): number {
    const ceiling = now + this.#options.maxDelayMs;
    let corrected = 0;
    for (const operation of [...this.#operations]) {
      const changes: { startedAt?: string; nextAttemptAt?: string } = {};
      const startedAt = operation.startedAt ? Date.parse(operation.startedAt) : NaN;
      if (startedAt > now) changes.startedAt = new Date(now).toISOString();
      const nextAttemptAt = operation.nextAttemptAt ? Date.parse(operation.nextAttemptAt) : NaN;
      if (nextAttemptAt > ceiling) changes.nextAttemptAt = new Date(ceiling).toISOString();
      if (changes.startedAt === undefined && changes.nextAttemptAt === undefined) continue;
      this.#replace(operation.id, changes);
      corrected++;
    }
    return corrected;
  }

  #leaseExpired(operation: Operation, now: number): boolean {
    // A row in flight without a start time was written by a version that did
    // not record one. Its age is unknown, so it is reclaimed rather than left
    // to sit in flight for ever.
    if (!operation.startedAt) return true;
    const startedAt = new Date(operation.startedAt).getTime();
    if (Number.isNaN(startedAt)) return true;
    return now - startedAt >= this.#options.leaseMs;
  }

  async #attempt(operation: Operation): Promise<Outcome> {
    try {
      return await this.#options.send(operation);
    } catch (error) {
      // A thrown transport error is a retry, not a rejection: the request may
      // well have arrived, which is exactly what the idempotency key covers.
      return { result: "retry", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  #replace(id: string, changes: Partial<Operation>): void {
    let found = false;
    this.#operations = this.#operations.map((operation): Operation => {
      if (operation.id !== id) return operation;
      found = true;
      const next = { ...operation, ...changes };
      // A key set to undefined is still a key once stored: a surviving
      // `startedAt` would claim a lease and a surviving `nextAttemptAt` a
      // delay, over a row that has neither.
      const fields = next as unknown as Record<string, unknown>;
      for (const key of Object.keys(changes)) {
        if (fields[key] === undefined) delete fields[key];
      }
      return next;
    });
    if (found) this.#revision++;
  }

  /**
   * Write the queue, one write at a time.
   *
   * Several lanes are in flight at once and each of them saves. Two stores
   * overlapping would let an older snapshot land last and undo a change that
   * had already been recorded, so the writes queue behind each other; each one
   * takes the queue as it is when its turn comes.
   */
  #persist(): Promise<void> {
    this.#notify();
    const written = this.#writing.then(() => this.#options.storage.save(this.#operations));
    // The caller still hears about a failed write; the next one is not held
    // behind a rejection it cannot do anything about.
    this.#writing = written.catch(() => {});
    return written;
  }

  /**
   * Tell the listeners, once per change.
   *
   * A flush ends in a write whether or not it moved anything, and a screen
   * redrawn for a flush that did nothing is noise, so what was last told is
   * remembered rather than the calls being counted. It is remembered before the
   * listeners run, so one of them that touches the queue is not a loop.
   */
  #notify(): void {
    if (this.#revision === this.#notified) return;
    this.#notified = this.#revision;
    const operations = this.#operations;
    for (const listener of [...this.#listeners]) {
      try {
        listener(operations);
      } catch {
        // A screen that throws is the app's own business, and not a reason for a
        // change already recorded to fail or for the next listener to go
        // uncalled.
      }
    }
  }
}
