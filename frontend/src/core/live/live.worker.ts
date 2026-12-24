// The live data's own thread: socket, parsing and comparing happen here, so
// none of it can make the screen stutter. All logic is engine.ts.

import { createEngine, type Engine, type LiveMessage } from "./engine";
import type { LiveState } from "./state";

export type ToWorker =
  | { t: "start"; run: number; url: string; state: LiveState; down: number | null }
  | { t: "stop" }
  | { t: "ack" }
  | { t: "wake" }
  | { t: "ping" };

export type FromWorker = { t: "hello" } | { t: "pong" } | ({ t: "live"; run: number } & LiveMessage);

// The project's types are the page's, where postMessage differs.
const post = (m: FromWorker) => (postMessage as (m: unknown) => void)(m);
let engine: Engine | null = null;

addEventListener("message", (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.t === "ping") post({ t: "pong" });
  else if (m.t === "ack") engine?.ack();
  else if (m.t === "wake") engine?.wake();
  else {
    engine?.dispose();
    engine = null;
    if (m.t === "stop") return;
    engine = createEngine({
      url: m.url,
      state: m.state,
      down: m.down,
      open: (url) => new WebSocket(url),
      now: () => Date.now(),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      post: (message) => post({ t: "live", run: m.run, ...message }),
    });
  }
});
post({ t: "hello" });
