/** The fake indexer behind the same messages as the SDK in its worker (D1.5). */
import type { SiaConnector, SiaPort, Upload } from "../../../src/indexd/port.js";
import { remoteConnector, serveConnector, type Channel } from "../../../src/indexd/sia-remote.js";

/** Two ends of a line. Messages are really copied, and buffers really handed over, as between a page and its worker. */
export function line(): { page: Channel; worker: Channel; sent: any[]; closed: () => boolean } {
  let closed = false;
  const sent: any[] = [];
  const listeners: Array<Array<(m: any) => void>> = [[], []];
  const end = (mine: number): Channel => ({
    post(message, transfer) {
      if (closed) return;
      const copy = structuredClone(message, { transfer });
      sent.push(copy);
      queueMicrotask(() => { if (!closed) for (const l of listeners[1 - mine]) l(copy); });
    },
    listen(l) { listeners[mine].push(l); },
    close() { closed = true; },
  });
  return { page: end(0), worker: end(1), sent, closed: () => closed };
}

async function whole(data: Uint8Array | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const parts: Uint8Array[] = [];
  for await (const p of data as any) parts.push(p);
  return new Uint8Array(Buffer.concat(parts));
}
/** The fake wants its data in one piece; the SDK takes a stream. */
const joined = (port: SiaPort): SiaPort => new Proxy(port, {
  get(target, name) {
    if (name === "send") return async (items: Upload[], ...rest: any[]) => (target.send as any)(await Promise.all(items.map(async (i) => ({ ...i, data: await whole(i.data) }))), ...rest);
    const v = (target as any)[name];
    return typeof v === "function" ? v.bind(target) : v;
  },
});
export const joinedConnector = (c: SiaConnector): SiaConnector => ({
  ...c,
  connect: async (k, s) => { const p = await c.connect(k, s); return p && joined(p); },
  requestApproval: async (s) => { const r = await c.requestApproval(s); return { ...r, approved: async (s2) => { const a = await r.approved(s2); return { register: async (p) => { const x = await a.register(p); return { ...x, port: joined(x.port) }; } }; } }; },
});

const app = { id: "ab".repeat(32), name: "n", description: "d", serviceUrl: "https://example.com" };
export function behindWorker(c: SiaConnector, l = line()): Promise<SiaConnector> {
  serveConnector(l.worker, async () => joinedConnector(c));
  return remoteConnector(l.page, "https://indexer.example", app);
}
