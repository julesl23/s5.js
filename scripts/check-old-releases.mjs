/**
 * What do released versions do with large folders written by THIS build? (T5.1 of
 * docs/development/EXECUTION_LARGE_FOLDER_FIX.md; not part of the test run.)
 *
 *   npm run build
 *   node scripts/check-old-releases.mjs <dir>
 *
 * <dir>/b47/package, <dir>/b55/package, ... are published packages, each unpacked into its own
 * empty directory, with their dependencies installed. Portal and registry are in memory.
 */
import { pathToFileURL } from 'node:url';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const load = (root, file) => import(pathToFileURL(resolve(root, 'dist/src', file)));
const HERE = resolve(import.meta.dirname, '..');
const { FS5 } = await load(HERE, 'fs/fs5.js');
const { JSCryptoImplementation } = await load(HERE, 'api/crypto/js.js');
const { DirV1Serialiser } = await load(HERE, 'fs/dirv1/serialisation.js');
const { createRegistryEntry, deserializeRegistryEntry } = await load(HERE, 'registry/entry.js');
const { S5RegistryService } = await load(HERE, 'node/registry.js');
const crypto = new JSCryptoImplementation();
const hex = (b) => Buffer.from(b).toString('hex');
const ID = { fsRootKey: new Uint8Array(32).fill(7) };
const clone = (e) => e && { ...e, data: e.data.slice() };
const quiet = () => {};
console.warn = console.error = quiet;
const say = console.log;
console.log = quiet; // old releases log a lot

class Net {
  crypto = crypto; blobs = new Map(); reg = new Map(); missing = new Set(); beforeSet = null;
  async uploadBlob(blob) {
    const d = new Uint8Array(await blob.arrayBuffer());
    const h = await crypto.hashBlake3(d);
    this.blobs.set(hex(h), d);
    return { hash: new Uint8Array([0x1e, ...h]), size: blob.size };
  }
  async downloadBlobAsBytes(h) {
    if (h.length === 33) h[0] = 0x1f;
    const k = hex(h.slice(-32));
    if (this.missing.has(k) || !this.blobs.has(k)) throw new Error('Blob not found: 404 not found');
    return this.blobs.get(k).slice();
  }
  async registryGet(pk) { return clone(this.reg.get(hex(pk))); }
  async registrySet(e) {
    const act = this.beforeSet; this.beforeSet = null; await act?.();
    const cur = this.reg.get(hex(e.pk));
    if (cur && cur.revision >= e.revision) throw new Error('Revision number too low');
    this.reg.set(hex(e.pk), clone(e));
  }
}

const show = (e) => [
  `${e?.name}: "${e?.message}"`, e?.code && `code ${e.code}`, e?.retryable !== undefined && `retryable ${e.retryable}`,
  !e?.message && `String(err) = "${String(e)}"`,
].filter(Boolean).join(', ').replace(/fs5:\/\/write:[^@]*@[a-z0-9]*/g, '<root>').slice(0, 330);
const attempt = async (f) => { try { const r = await f(); return `answers ${JSON.stringify(r, (_, v) => typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? '<bytes>' : v)?.slice(0, 110)}`; } catch (e) { return show(e); } };
const names = async (fs, p) => { const o = []; for await (const e of fs.list(p)) o.push(e.name); return o; };
const plant = async (fs, path, n) => (await fs.runTransactionOnDirectory(await fs._preprocessLocalPath(path), async (d) => {
  for (let i = 0; i < n; i++) d.files.set(`p${i}.txt`, { hash: new Uint8Array(32).fill(i % 251), size: 1, media_type: 'text/plain', timestamp: 1700000000 });
  return d;
})).unwrap();
const dirOf = async (net, fs, path) => {
  const ks = await fs._deriveKeySetForPath(path);
  const entry = await net.registryGet(ks.publicKey);
  const digest = hex(entry.data.slice(-32));
  return { ks, entry, digest, dir: DirV1Serialiser.deserialise(net.blobs.get(digest)) };
};
const publish = async (net, ks, revision, dir) => {
  const { hash } = await net.uploadBlob(new Blob([DirV1Serialiser.serialise(dir)]));
  await net.registrySet(await createRegistryEntry(await crypto.newKeyPairEd25519(ks.writeKey), hash, revision, crypto));
};
/** home/p with a large folder "big" in it, written by this build. */
const boot = async (makeLarge = true) => {
  const net = new Net(); const fs = new FS5(net, ID);
  await fs.ensureIdentityInitialized();
  await fs.put('home/p/big/secret.txt', 'secret', { encryption: { algorithm: 'xchacha20-poly1305' } });
  await fs.put('home/p/big/sub/x.txt', 'x');
  await plant(fs, 'home/p/big', 997);
  if (makeLarge) await fs.put('home/p/big/last.txt', 'last');
  return { net, fs, cold: () => new FS5(net, ID) };
};
const state = async ({ net, cold }, path = 'home/p/big') => {
  const c = cold(); const { dir, entry } = await dirOf(net, c, path);
  return `first element "${dir.magic}", ${(await names(c, path)).length} entries, secret.txt: ${await attempt(() => c.get(`${path}/secret.txt`))}, revision ${entry.revision}`;
};

for (const v of readdirSync(process.argv[2]).sort()) {
  const root = resolve(process.argv[2], v, 'package');
  const Old = (await load(root, 'fs/fs5.js')).FS5;
  const { BatchOperations } = await load(root, 'fs/utils/batch.js');
  const { DirectoryWalker } = await load(root, 'fs/utils/walker.js');
  const { FS5Advanced } = await load(root, 'fs/fs5-advanced.js');
  const OldRegistry = (await load(root, 'node/registry.js')).S5RegistryService;
  say(`\n===== ${v} =====`);

  say('1. Every call on a large folder written by this build');
  const w = await boot(); const o = () => new Old(w.net, ID); const big = 'home/p/big';
  const cid = (await dirOf(w.net, w.fs, big)).dir.header.sharding.root.cid.slice(1);
  const results = {};
  for (const [name, call] of Object.entries({
    get: (f) => f.get(`${big}/last.txt`), list: (f) => names(f, big), getMetadata: (f) => f.getMetadata(`${big}/last.txt`),
    'getMetadata(folder)': (f) => f.getMetadata(big), put: (f) => f.put(`${big}/n.txt`, 'x'), 'put(below)': (f) => f.put(`${big}/sub/n.txt`, 'x'),
    'get(below)': (f) => f.get(`${big}/sub/x.txt`), delete: (f) => f.delete(`${big}/last.txt`), 'delete(folder)': (f) => f.delete(big),
    createDirectory: (f) => f.createDirectory(big, 'd'), 'createDirectory(same name)': (f) => f.createDirectory('home/p', 'big'),
    createFile: (f) => f.createFile(big, 'c.txt', { ts: 1, data: 'x' }), repairDirectory: (f) => f.repairDirectory?.(big),
    ensureIdentityInitialized: (f) => f.ensureIdentityInitialized(),
    cidToPath: (f) => new FS5Advanced(f).cidToPath(cid), getByCID: (f) => new FS5Advanced(f).getByCID(cid),
    'count(folder)': (f) => new DirectoryWalker(f, big).count(), 'copyDirectory(folder)': (f) => new BatchOperations(f).copyDirectory(big, 'home/copy1'),
    'copyDirectory(parent)': (f) => new BatchOperations(f).copyDirectory('home/p', 'home/copy2'),
    'deleteDirectory(parent)': (f) => new BatchOperations(f).deleteDirectory('home/p', { onError: 'continue' }),
  })) (results[await attempt(() => call(o()))] ??= []).push(name);
  for (const [r, calls] of Object.entries(results)) say(`   ${calls.join(', ')}\n      -> ${r}`);

  say(`   afterwards: ${await state(w)}`);

  say('2. A save of the old release is refused once because this build has just converted the folder');
  const r2 = await boot(false); const key = hex((await r2.fs._deriveKeySetForPath(big)).publicKey);
  const f2 = new Old(r2.net, ID); const set = r2.net.registrySet.bind(r2.net);
  r2.net.registrySet = async (e) => { if (hex(e.pk) === key && !r2.done) { r2.done = true; await r2.cold().put(`${big}/last.txt`, 'last'); } return set(e); };
  say(`   put -> ${await attempt(() => f2.put(`${big}/old.txt`, 'old'))}\n   afterwards: ${await state(r2)}`);

  say('3. Ways around the first element: the old release believes the folder is not there');
  const a = await boot(); const pa = await dirOf(a.net, a.fs, 'home/p');
  pa.dir.dirs.delete('big'); await publish(a.net, pa.ks, pa.entry.revision + 1, pa.dir);
  say(`   a) link in the parent lost, put below it -> ${await attempt(() => new Old(a.net, ID).put(`${big}/old.txt`, 'old'))}\n      the folder: ${await attempt(async () => (await dirOf(a.net, a.fs, big)).dir.magic)}`);
  const b = await boot(); const db = await dirOf(b.net, b.fs, big); b.net.missing.add(db.digest);
  say(`   b) its blob is briefly unavailable, put -> ${await attempt(() => new Old(b.net, ID).put(`${big}/old.txt`, 'old'))}`);
  b.net.missing.clear(); say(`      the folder: ${await attempt(async () => (await dirOf(b.net, b.fs, big)).dir.magic)}`);

  say('4. Small folders, both directions');
  const s = await boot(false); const os = new Old(s.net, ID);
  await os.put('home/small/old.txt', 'old', { encryption: { algorithm: 'xchacha20-poly1305' } });
  await s.cold().put('home/small/new.txt', 'new', { encryption: { algorithm: 'xchacha20-poly1305' } });
  say(`   this build reads "${await s.cold().get('home/small/old.txt')}", ${v} reads "${await new Old(s.net, ID).get('home/small/new.txt')}"`);

  say('5. Two tabs of one browser, each with its own registry service, one shared store');
  const t = await boot(false); const map = new Map();
  for (const [k, e] of t.net.reg) { const { serializeRegistryEntry } = await load(HERE, 'registry/entry.js'); map.set(k, serializeRegistryEntry(e)); }
  const store = { contains: async (k) => map.has(hex(k)), get: async (k) => map.get(hex(k))?.slice(), put: async (k, x) => void map.set(hex(k), x.slice()) };
  const atomic = { ...store, putIfNewer: async (k, x, ok) => { if (!ok(map.get(hex(k)))) return false; map.set(hex(k), x.slice()); return true; } };
  const p2p = { peers: new Map([['p', { isConnected: true, send() {} }]]), crypto };
  const api = (Service, kv) => { const r = new Service(p2p, kv); return { crypto, uploadBlob: (x) => t.net.uploadBlob(x), downloadBlobAsBytes: (h) => t.net.downloadBlobAsBytes(h), registryGet: (pk) => r.get(pk), registrySet: (e) => r.put(e, true) }; };
  const oldTab = new Old(api(OldRegistry, Number(v.slice(1)) >= 56 ? atomic : store), ID); const newTab = new FS5(api(S5RegistryService, atomic), ID);
  const rev = () => { const e = deserializeRegistryEntry(map.get(key)); return `revision ${e.revision}, "${DirV1Serialiser.deserialise(t.net.blobs.get(hex(e.data.slice(-32)))).magic}"`; };
  await oldTab.put(`${big}/from-old.txt`, 'o'); say(`   the old tab adds the 1,000th entry: ${rev()}`);
  await newTab.put(`${big}/from-new.txt`, 'n'); await newTab.put(`${big}/from-new2.txt`, 'n'); say(`   the new tab saves twice:            ${rev()}`);
  say(`   the old tab saves again -> ${await attempt(() => oldTab.put(`${big}/from-old2.txt`, 'o'))}\n      in the store: ${rev()}`);
}
