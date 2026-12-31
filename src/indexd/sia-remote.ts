/**
 * The connection to Sia in another thread (D1.5). The SDK cuts, encrypts and encodes whole slabs in one go, and
 * in the page nothing else happens meanwhile (measured: up to 1.2 s). Here is the line between the two: one side
 * answers to `SiaConnector` in the page, the other one has a real connector in the worker.
 *
 * Neither side knows the SDK. Everything that crosses is plain data; what cannot cross (a port, an approval, a sent
 * object) stays with the worker and is spoken of by number.
 */
import { MiB, type Profile } from "./assumed.js";
import { PortError, S5IndexdEnvironmentError, classifyFailure, isS5IndexdEnvironmentError, type S5IndexdEnvironmentReason } from "./errors.js";
import type { IndexdApp, SentObject, SiaConnector, SiaPort, Upload } from "./port.js";

export interface Channel {
  post(message: any, transfer?: Transferable[]): void;
  listen(listener: (message: any) => void): void;
  close(): void;
}

/** File data crosses in pieces of this size, when the other side wants them: copying a large file at once would stop the page again. */
const PIECE = MiB;
/** So many are asked for ahead. */
const PIECES_AHEAD = 4;
const PORT_CALLS = ["list", "listSlabs", "exists", "read", "touch", "remove", "prune", "account"] as const;

type Failure = { kind?: PortError["kind"]; reason?: S5IndexdEnvironmentReason; text: string };
const pack = (e: any): Failure => {
  if (isS5IndexdEnvironmentError(e)) return { reason: e.reason, text: e.indexerText ?? "" };
  const p = classifyFailure(e);
  return { kind: p.kind, text: p.text };
};
const unpack = (f: Failure): Error => (f.reason ? new S5IndexdEnvironmentError(f.reason, f.text || undefined) : new PortError(f.kind ?? "unavailable", f.text));

// --- the worker's side --------------------------------------------------------------------------

/** What a connector is given here instead of `Upload`: the data as a stream. */
type Streamed = Omit<Upload, "data"> & { data: ReadableStream<Uint8Array> };

export function serveConnector(channel: Channel, make: (indexerUrl: string, app: IndexdApp) => Promise<SiaConnector>): void {
  let connector: SiaConnector;
  let count = 0;
  const things = new Map<number, any>();
  const keep = (thing: any): number => (things.set(++count, thing), count);
  const running = new Map<number, AbortController>();
  const wanted = new Map<string, (piece: Uint8Array) => void>();

  /** An item's data, fetched from the page piece by piece. */
  const stream = (n: number, item: number, size: number) => {
    let at = 0;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        if (at >= size) return c.close();
        const piece = await new Promise<Uint8Array>((r) => { wanted.set(`${n}/${item}`, r); channel.post({ want: { n, item, at } }); });
        at += piece.length;
        c.enqueue(piece);
      },
    }, new CountQueuingStrategy({ highWaterMark: PIECES_AHEAD }));
  };

  const calls: Record<string, (args: any[], signal: AbortSignal, n: number) => unknown> = {
    open: async ([url, app]) => void (connector = await make(url, app)),
    checkPhrase: ([phrase]) => connector.checkPhrase(phrase),
    connect: async ([key], signal) => { const port = await connector.connect(key, signal); return port && keep(port); },
    requestApproval: async (_, signal) => { const r = await connector.requestApproval(signal); return { url: r.url, it: keep(r) }; },
    approved: async ([it], signal) => keep(await things.get(it).approved(signal)),
    register: async ([it, phrase]) => { const { port, appKey } = await things.get(it).register(phrase); return { port: keep(port), appKey }; },
    send: async ([port, sizes, profile], signal, n) => {
      const items: Streamed[] = sizes.map((s: { size: number; metadata: Uint8Array }, i: number) => ({ data: stream(n, i, s.size), metadata: s.metadata }));
      const sent: SentObject[] = await things.get(port).send(items, profile, signal);
      return sent.map((o) => ({ it: keep(o), id: o.id, size: o.size }));
    },
    pin: ([port, it], signal) => (things.get(port) as SiaPort).pin(things.get(it), signal),
    close: ([port]) => { things.get(port)?.close?.(); things.delete(port); },
  };
  for (const name of PORT_CALLS) calls[name] = ([port, ...args], signal) => things.get(port)[name](...args, signal);

  channel.listen((m) => {
    if (m.piece) { const key = `${m.n}/${m.item}`, take = wanted.get(key); wanted.delete(key); return take?.(m.piece); }
    if (m.stop) return running.get(m.stop)?.abort();
    if (m.drop) return void things.delete(m.drop);
    if (!m.n || !Object.hasOwn(calls, m.do)) return;
    const stop = new AbortController();
    running.set(m.n, stop);
    void (async () => calls[m.do](m.args, stop.signal, m.n))()
      .then((ok) => channel.post({ n: m.n, ok }), (e) => channel.post({ n: m.n, bad: pack(e) }))
      .finally(() => { running.delete(m.n); for (const key of wanted.keys()) if (key.startsWith(`${m.n}/`)) wanted.delete(key); });
  });
}

// --- the page's side ----------------------------------------------------------------------------

class RemoteSent implements SentObject {
  constructor(readonly it: number, readonly id: string, readonly size: number) {}
}

export async function remoteConnector(channel: Channel, indexerUrl: string, app: IndexdApp): Promise<SiaConnector> {
  let count = 0;
  let closed = false;
  const waiting = new Map<number, { yes: (v: any) => void; no: (e: Error) => void; items?: Upload[] }>();
  const over = () => new PortError("unavailable", "the connection to Sia was closed");
  const ask = <T>(what: string, args: unknown[], signal?: AbortSignal, items?: Upload[]): Promise<T> => {
    if (closed) return Promise.reject(over());
    const n = ++count;
    const stop = () => channel.post({ stop: n });
    return new Promise<T>((yes, no) => {
      waiting.set(n, { yes, no, items });
      channel.post({ n, do: what, args });
      if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
    }).finally(() => { waiting.delete(n); signal?.removeEventListener("abort", stop); });
  };
  channel.listen((m) => {
    if (m.want) {
      const { n, item, at } = m.want;
      const data = waiting.get(n)?.items?.[item].data;
      if (!data) return;
      const piece = data.slice(at, at + PIECE); // a copy, so that it can be handed over and the caller keeps its own
      return channel.post({ n, item, piece }, [piece.buffer as ArrayBuffer]);
    }
    const w = waiting.get(m.n);
    if (m.bad) w?.no(unpack(m.bad)); else w?.yes(m.ok);
  });
  // What the worker keeps for an object goes when the page has forgotten the object.
  const forgotten = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((it) => { if (!closed) channel.post({ drop: it }); }) : undefined;
  /** Only its own bytes: of a part of a buffer the whole buffer would be sent. */
  const own = (b: Uint8Array) => new Uint8Array(b);

  const portOf = (it: number): SiaPort => ({
    ...(Object.fromEntries(PORT_CALLS.map((name) => [name, (...args: any[]) => {
      const last = args[args.length - 1];
      const signal = last instanceof AbortSignal ? (args.pop() as AbortSignal) : undefined;
      // `undefined` in the place of the signal must not become an argument.
      return ask(name, [it, ...args.slice(0, ARGS[name])], signal);
    }])) as unknown as Pick<SiaPort, (typeof PORT_CALLS)[number]>),
    async send(items: Upload[], profile: Profile, signal?: AbortSignal) {
      const sizes = items.map((i) => ({ size: i.data.length, metadata: own(i.metadata) }));
      const sent = await ask<Array<{ it: number; id: string; size: number }>>("send", [it, sizes, profile], signal, items);
      return sent.map((o) => { const s = new RemoteSent(o.it, o.id, o.size); forgotten?.register(s, o.it); return s; });
    },
    pin: (object, signal) => ask("pin", [it, (object as RemoteSent).it], signal),
    close: () => void ask("close", [it]).catch(() => {}),
  });

  const connector: SiaConnector = {
    checkPhrase: (phrase) => ask("checkPhrase", [phrase]),
    async connect(appKey, signal) {
      const it = await ask<number | undefined>("connect", [own(appKey)], signal);
      return it === undefined ? undefined : portOf(it);
    },
    async requestApproval(signal) {
      const r = await ask<{ url: string; it: number }>("requestApproval", [], signal);
      return {
        url: r.url,
        async approved(stop) {
          const it = await ask<number>("approved", [r.it], stop);
          return { async register(phrase) { const x = await ask<{ port: number; appKey: Uint8Array }>("register", [it, phrase]); return { port: portOf(x.port), appKey: x.appKey }; } };
        },
      };
    },
    close() {
      closed = true;
      for (const w of waiting.values()) w.no(over());
      channel.close();
    },
  };
  await ask("open", [indexerUrl, { ...app }]);
  return connector;
}
/** How many arguments come before the signal. */
const ARGS: Record<(typeof PORT_CALLS)[number], number> = { list: 2, listSlabs: 2, exists: 1, read: 1, touch: 1, remove: 1, prune: 1, account: 0 };
