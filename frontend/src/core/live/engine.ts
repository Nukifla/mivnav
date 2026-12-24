// The connection to the boat's server: dialling, re-dialling, noticing a dead
// link, and working out what each message changed. Runs in the worker
// (live.worker.ts), or on the main thread where a worker can't (host.ts):
// the same code either way.

import { advance, diff, type LiveState, type Patch, type Snapshot } from "./state";

// Shorter than the old SignalK backoff: this reconnects to our own backend
// on the same host, so a failure is a restart or wifi dropout, both
// resolving in seconds.
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 5_000;
/** How often an open socket is probed ("ping" → the backend's "pong"). The
 * boat publishes only on change, so an idle boat says nothing for minutes —
 * and a half-open socket (wifi gone) fires no `close` for as long. */
export const PING_INTERVAL_MS = 2_000;
/** An unanswered ping older than this is a dead link: dropped and re-dialled. */
export const PING_DEAD_MS = 10_000;
/** The same right after waking, when a dead link is likely and someone is looking. */
export const WAKE_DEAD_MS = 3_000;
/** A dial with no answer by now is given up for a fresh one; doubles up to the
 * max, for a link that is just slow. The browser itself waits for minutes. */
export const DIAL_DEAD_MS = 4_000;
const DIAL_DEAD_MAX_MS = 10_000;
/** A wake leaves a dial younger than this alone. */
const DIAL_FRESH_MS = 1_000;

/** One step of the picture: apply it whole, then `ack`. */
export interface LiveMessage {
  /** Since when the server has not been heard; null while it is. */
  down: number | null;
  patch: Patch | null;
}

export interface EngineOptions {
  url: string;
  open: (url: string) => WebSocket;
  now: () => number;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** What the main thread holds now: patches count from here. */
  state: LiveState;
  down: number | null;
  post: (message: LiveMessage) => void;
}

export interface Engine {
  /** The main thread has applied the last message. Until then nothing more is
   * sent: a busy screen gets ONE step to the latest picture afterwards, not a
   * queue of old ones to work through. */
  ack(): void;
  /** The screen is looked at again, or the network is back (core/wake.ts):
   * find out now whether the link still works, and re-dial at once if not. */
  wake(): void;
  dispose(): void;
}

export function createEngine(o: EngineOptions): Engine {
  let state = o.state;
  let sent = state;
  let down = o.down;
  let sentDown = down;
  let waiting = false;

  const flush = () => {
    if (waiting) return;
    const patch = state === sent ? null : diff(sent, state);
    if (!patch && down === sentDown) return;
    sent = state;
    sentDown = down;
    waiting = true;
    o.post({ down, patch });
  };

  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let generation = 0; // invalidates handlers of torn-down sockets
  let dialledAt = 0;
  let hungDials = 0;
  let heardAt = 0; // when the server last said anything
  let deadMs = PING_DEAD_MS;
  // A ping is outstanding from here until anything arrives. Down counts from
  // the FIRST unanswered ping, so a dead server alarms on the same delay as a
  // closed socket.
  let awaitingSince: number | null = null;
  let lastProbe = o.now();

  const markDown = (at: number) => void (down ??= at);
  // The backend is gone, so the boat's SignalK status is unknown — not
  // "off", which would claim there is no SignalK box.
  const statusUnknown = () => {
    if (state.parts.status !== "connecting") state = { ...state, parts: { ...state.parts, status: "connecting" } };
  };

  const teardown = () => {
    generation++;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    const old = ws;
    ws = null;
    try {
      old?.close();
    } catch {
      /* already dead */
    }
  };

  const scheduleRetry = (gen: number) => {
    if (gen !== generation) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** retries);
    retries++;
    retryTimer = setTimeout(() => {
      if (gen === generation) connect();
    }, delay);
  };

  const connect = () => {
    const gen = generation;
    dialledAt = o.now();
    let socket: WebSocket;
    try {
      socket = o.open(o.url);
    } catch {
      scheduleRetry(gen);
      return;
    }
    ws = socket;
    awaitingSince = null;
    deadMs = PING_DEAD_MS;
    socket.onopen = () => {
      if (gen !== generation) return;
      retries = 0;
      hungDials = 0;
      heardAt = o.now();
      down = null;
      flush();
    };
    socket.onmessage = (e) => {
      if (gen !== generation) return;
      // Anything at all is the server answering — a snapshot or a pong.
      awaitingSince = null;
      deadMs = PING_DEAD_MS;
      heardAt = o.now();
      down = null;
      if (typeof e.data === "string" && e.data !== "pong") {
        try {
          state = advance(state, JSON.parse(e.data) as Snapshot, o.now());
        } catch {
          /* garbage on the wire: keep the last good picture */
        }
      }
      flush();
    };
    socket.onclose = () => {
      if (gen !== generation) return;
      ws = null;
      markDown(o.now());
      statusUnknown();
      flush();
      scheduleRetry(gen);
    };
    // onclose follows onerror; all retry logic lives there
    socket.onerror = () => {};
  };

  const redial = () => {
    teardown();
    connect();
  };

  const ping = (socket: WebSocket) => {
    awaitingSince = o.now();
    try {
      socket.send("ping");
    } catch {
      /* onclose follows */
    }
  };

  const probe = () => {
    const now = o.now();
    // A frozen/background tab's timers stall; its first tick back must not
    // read the stall as a dead server. Start the probe over instead.
    const resumed = now - lastProbe > 3 * PING_INTERVAL_MS;
    lastProbe = now;
    const socket = ws;
    if (!socket || socket.readyState !== 1 /* OPEN */) {
      // Taking over a live link (host.ts) starts out "up": a dial that hangs
      // must still count as down.
      if (!resumed && now - dialledAt >= PING_INTERVAL_MS) markDown(dialledAt);
      // Dialled into a network that was not there: no answer is coming, and
      // the browser would not say so for minutes. (No socket: a retry is due.)
      if (socket && now - dialledAt >= Math.min(DIAL_DEAD_MAX_MS, DIAL_DEAD_MS * 2 ** hungDials)) {
        hungDials++;
        statusUnknown();
        redial();
      }
      flush();
      return;
    }
    if (resumed) awaitingSince = null;
    if (awaitingSince === null) {
      ping(socket);
      return;
    }
    if (now - awaitingSince >= PING_INTERVAL_MS) markDown(awaitingSince);
    if (now - awaitingSince >= deadMs) {
      // Half-open: no close is coming. Drop it and dial again.
      statusUnknown();
      redial();
    }
    flush();
  };
  const timer = o.setInterval(probe, PING_INTERVAL_MS);
  connect();

  return {
    ack() {
      waiting = false;
      flush();
    },
    wake() {
      const now = o.now();
      if (ws?.readyState === 0 /* CONNECTING */ && now - dialledAt < DIAL_FRESH_MS) return;
      retries = 0;
      hungDials = 0;
      // Heard just now: most likely fine, so ask, and don't wait long for the
      // answer. Else the page was frozen and the server has long hung up.
      if (ws?.readyState === 1 /* OPEN */ && now - heardAt <= 2 * PING_INTERVAL_MS) {
        deadMs = WAKE_DEAD_MS;
        ping(ws);
      } else redial();
    },
    dispose() {
      o.clearInterval(timer);
      teardown();
    },
  };
}
