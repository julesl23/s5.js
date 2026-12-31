/**
 * Where the Sia SDK runs: in a worker if the browser and the app's bundler allow it, otherwise in the page as
 * before, where large uploads can make it stand still for a moment (D1.5). In Node its work is done outside
 * JavaScript anyway.
 */
import { dbg } from "../util/debug.js";
import type { IndexdApp, SiaConnector } from "./port.js";
import { siaConnector } from "./sia-adapter.js";
import { remoteConnector } from "./sia-remote.js";

/** The worker's file is small beside the SDK's; if it has not said anything after this time, the page does it itself. */
const HELLO_MS = 15_000;

// Bundlers look for exactly this expression to find the worker's file.
const start = (): Worker => new Worker(new URL("./sia-worker.js", import.meta.url), { type: "module", name: "s5js-sia" });

export async function connectorForSia(indexerUrl: string, app: IndexdApp): Promise<SiaConnector> {
  return (await connectorInWorker(indexerUrl, app)) ?? siaConnector(indexerUrl, app);
}

/** `undefined`: not possible here, for whatever reason. The page then tries itself, and what it finds wrong is what the app is told. */
export async function connectorInWorker(indexerUrl: string, app: IndexdApp, spawn: () => Worker = start): Promise<SiaConnector | undefined> {
  if (spawn === start && (typeof Worker !== "function" || (typeof process !== "undefined" && !!process.versions?.node))) return undefined;
  let worker: Worker | undefined;
  try {
    const w = (worker = spawn());
    await new Promise<void>((yes, no) => {
      const timer = setTimeout(() => no(new Error("the worker does not answer")), HELLO_MS);
      const end = (then: () => void) => () => { clearTimeout(timer); then(); };
      w.addEventListener("message", end(yes), { once: true });
      w.addEventListener("error", end(() => no(new Error("the worker cannot be loaded"))), { once: true });
    });
    return await remoteConnector({
      post: (m, transfer) => w.postMessage(m, transfer ?? []),
      listen: (l) => w.addEventListener("message", (e) => l((e as MessageEvent).data)),
      close: () => w.terminate(),
    }, indexerUrl, app);
  } catch (e) {
    worker?.terminate();
    dbg("indexd", "connectorInWorker", "The Sia SDK runs in the page", { why: String((e as Error)?.message ?? e) });
    return undefined;
  }
}
