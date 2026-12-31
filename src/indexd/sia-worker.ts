/**
 * The worker the Sia SDK runs in (D1.5). Started by `sia-start.ts`, and an entry of its own for bundlers.
 *
 * The SDK is imported statically here: Vite builds workers in a format that cannot load parts later.
 */
import * as sdk from "@siafoundation/sia-storage";
import { siaConnector } from "./sia-adapter.js";
import { serveConnector } from "./sia-remote.js";

const scope = globalThis as unknown as { postMessage(m: unknown, transfer?: Transferable[]): void; addEventListener(type: "message", l: (e: MessageEvent) => void): void; close(): void };
serveConnector({
  post: (m, transfer) => scope.postMessage(m, transfer ?? []),
  listen: (l) => scope.addEventListener("message", (e) => l(e.data)),
  close: () => scope.close(),
}, (url, app) => siaConnector(url, app, async () => sdk));
scope.postMessage({ hello: 1 });
