import { CryptoImplementation, KeyPairEd25519 } from './api/crypto.js';
import { base64UrlNoPaddingEncode, base64UrlNoPaddingDecode } from './util/base64.js';
import { FS5 } from './fs/fs5.js';
import { IDBStore } from './kv/idb.js';
import { JSCryptoImplementation } from './api/crypto/js.js';
import { KeyValueStore } from './kv/kv.js';
import { S5APIInterface } from './api/s5.js';
import { S5Node } from './node/node.js';
import { S5UserIdentity } from './identity/identity.js';
import { S5APIWithIdentity } from './identity/api.js';
import { generatePhrase } from './identity/seed_phrase/seed_phrase.js';
import { utf8ToBytes } from '@noble/ciphers/utils';
import { ConnectionStatus } from './node/p2p.js';
import type { PortalRetryOptions } from './identity/portal-policy.js';
import type { StorageServicesOptions, StorageServicesStatus, BlobMissCacheOptions } from './identity/api.js';
import { awaitWithSignal, throwIfAborted } from './util/abort.js';

/**
 * The peers an app is connected to when it names none.
 *
 * Only names whose domain is registered. `s5.vup.dev` and `s5.garden` were removed on 2026-12-30:
 * both domains had expired and were about to be released, and whoever registers one would have been
 * a peer of every app that relies on this list. Before adding a name, check that its owner keeps it.
 */
export const DEFAULT_INITIAL_PEERS: readonly string[] = [
  'wss://z2Das8aEF7oNoxkcrfvzerZ1iBPWfm6D7gy3hVE4ALGSpVB@node.sfive.net/s5/p2p',
  'wss://z2DezEfGjmwumVTtEM4G5pSo9mGwrach56nhEH6m1KRXMnL@node.fi.sfive.network/s5/p2p',
  'wss://z2DWuPbL5pweybXnEB618pMnV58ECj2VPDNfVGm3tFqBvjF@s5.ninja/s5/p2p',
];

const closedError = () => Object.assign(new Error('This S5 instance is closed'), { code: 'S5_CLOSED' });

export class S5 {
  private readonly node: S5Node;
  public apiWithIdentity: S5APIWithIdentity | undefined;

  public get api(): S5APIInterface {
    if (this.hasIdentity) {
      return this.apiWithIdentity!;
    }
    return this.node;
  };
  private authStore: KeyValueStore;
  private identity?: S5UserIdentity;
  private _fs?: FS5;
  private readonly _dirCacheTtlMs?: number;
  private readonly _portalRetry?: PortalRetryOptions;
  private readonly _storageServices?: StorageServicesOptions;
  private readonly _portalHints?: string[];
  private readonly _blobMissCache?: BlobMissCacheOptions;
  private readonly _httpClient?: { fetch: any; FormData: any };
  private readonly _ssListeners = new Set<(status: StorageServicesStatus) => void>();
  private _lastForwardedState: StorageServicesStatus['state'] | undefined;
  private _closed = false;
  private _signedOut = false;

  get crypto(): CryptoImplementation {
    return this.node.crypto;
  }

  get fs(): FS5 {
    // Memoized so the directory-metadata cache (and the per-directory mutex) is shared
    // across calls instead of being discarded on every access. A memoized FS5 holds
    // `identity` + `api` by reference; clear `_fs` at EVERY site that reassigns
    // `this.identity` or `this.apiWithIdentity` (today only `recoverIdentityFromSeedPhrase`)
    // so a new identity never serves another identity's cached directories.
    return (this._fs ??= new FS5(this.api, this.identity, {
      directoryCacheTtlMs: this._dirCacheTtlMs,
    }));
  }

  get hasIdentity(): boolean {
    return this.identity !== undefined;
  }

  static initDataPath(path: string): void {
    // TODO Needed for native
  }

  private constructor({
    node,
    authStore,
    identity,
    directoryCacheTtlMs,
    portalRetry,
    storageServices,
    portalHints,
    blobMissCache,
    httpClient,
  }: {
    node: S5Node;
    authStore: KeyValueStore;
    identity?: S5UserIdentity;
    directoryCacheTtlMs?: number;
    portalRetry?: PortalRetryOptions;
    storageServices?: StorageServicesOptions;
    portalHints?: string[];
    blobMissCache?: BlobMissCacheOptions;
    /** Internal: HTTP client for portal requests (defaults per environment). */
    httpClient?: { fetch: any; FormData: any };
  }) {
    this.node = node;
    this.authStore = this.guarded(authStore);
    this.identity = identity;
    this._dirCacheTtlMs = directoryCacheTtlMs;
    this._portalRetry = portalRetry;
    this._storageServices = storageServices;
    this._portalHints = portalHints;
    this._blobMissCache = blobMissCache;
    this._httpClient = httpClient;
  }

  /**
   * The device's storage as this instance hands it out. After `signOut()` it takes no more writes:
   * a sign-in, a registration or a background login that was under way must not put keys or tokens
   * back after they were removed.
   */
  private guarded(store: KeyValueStore): KeyValueStore {
    const refuse = () => {
      if (this._signedOut) throw closedError();
    };
    const out: KeyValueStore = {
      put: async (key, value) => (refuse(), store.put(key, value)),
      get: (key) => store.get(key),
      contains: (key) => store.contains(key),
    };
    if (store.delete) out.delete = (key) => store.delete!(key);
    if (store.putIfNewer) out.putIfNewer = async (key, value, isNewer) => (refuse(), store.putIfNewer!(key, value, isNewer));
    if (store.clear) out.clear = () => store.clear!();
    return out;
  }

  /** A new identity API wired to this instance's options and status listeners. */
  private newApiWithIdentity(identity: S5UserIdentity): S5APIWithIdentity {
    const api = new S5APIWithIdentity(this.node, identity, this.authStore, {
      portalRetry: this._portalRetry,
      storageServices: this._storageServices,
      portalHints: this._portalHints,
      blobMissCache: this._blobMissCache,
      httpClient: this._httpClient,
    });
    // Only the CURRENT identity's state reaches S5 listeners: a replaced or abandoned API object
    // closing must never read as "this instance closed".
    api.onStorageServicesStatusChange((status) => {
      if (this.apiWithIdentity === api) this.forwardStorageServicesStatus(status);
    });
    return api;
  }

  private forwardStorageServicesStatus(status: StorageServicesStatus): void {
    if (status.state === this._lastForwardedState) return;
    this._lastForwardedState = status.state;
    for (const listener of this._ssListeners) {
      try { listener(status); } catch { /* a listener must not break the others */ }
    }
  }

  /**
   * State of the portal-account record (beta.57): `loaded`, `absent` (no record yet — or no
   * identity loaded), `unavailable` (degraded: account writes refuse with
   * `S5StorageServicesUnavailableError` and it is re-read in the background), `closed`.
   */
  get storageServicesStatus(): StorageServicesStatus {
    return this.apiWithIdentity?.storageServicesStatus ?? { state: 'absent' };
  }

  /** Subscribe to account-record state changes (e.g. pause/resume on degraded mode). */
  onStorageServicesStatusChange(callback: (status: StorageServicesStatus) => void): () => void {
    this._ssListeners.add(callback);
    return () => { this._ssListeners.delete(callback); };
  }

  /** Re-read the account record now; joins an attempt already in flight. */
  async reloadStorageServices(opts?: { signal?: AbortSignal }): Promise<StorageServicesStatus> {
    if (!this.apiWithIdentity) throw new Error('No identity available');
    return this.apiWithIdentity.reloadStorageServices(opts);
  }

  /**
   * Escape hatch for an account record whose blob every portal reports as not stored: writes an
   * empty record (lossy). Refuses (`reason: 'unconfirmed'`) unless every portal said so. Needs a
   * portal that takes uploads (`setPortalAuth`). Never called automatically.
   */
  async repairStorageServices(): Promise<{ repaired: boolean; reason?: 'loadable' | 'absent' | 'unconfirmed' }> {
    if (!this.apiWithIdentity) throw new Error('No identity available');
    return this.apiWithIdentity.repairStorageServices();
  }

  /**
   * Shut this instance down: stop background work (the account-record reload), close the
   * peer-to-peer sockets, and refuse further account calls. Idempotent.
   */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    this.apiWithIdentity?.close();
    this.node.p2p?.close();
    this._ssListeners.clear();
  }

  /**
   * Sign out on this device: remove the user's keys and the portals' login tokens from the device's
   * storage and shut this instance down. The next `S5.create()` finds nobody signed in, and the seed
   * phrase is needed again. Make a new instance to sign in again.
   *
   * Also removed: the registry entries this device stored (which folders the user opened, and where
   * their listings are), unfinished uploads' progress and accounts not saved yet. A save that had
   * not reached the network is lost, so call this when the app's saves are done.
   *
   * Nothing on the network is touched and nothing is deleted at a portal. Other tabs that are open
   * stay signed in until they are closed or reloaded.
   *
   * Rejects if the storage can neither be emptied nor delete entries (a store of your own without
   * `clear` and `delete`): this instance is signed out then, but the keys are still on the device.
   */
  async signOut(): Promise<void> {
    const mine = [utf8ToBytes('identity_main'), ...(this.apiWithIdentity?.deviceKeys() ?? [])];
    this._signedOut = true; // from here on nothing is written to the device's storage through this instance
    this.close();
    // Nobody is signed in on this instance from here on, whatever the storage does.
    this.identity = undefined;
    this.apiWithIdentity = undefined;
    this._fs = undefined;
    await this.node.forgetDevice?.();
    const store = this.authStore;
    if (store.clear) await store.clear();
    else if (store.delete) for (const key of mine) await store.delete(key);
    else throw new Error('This storage cannot remove what it holds: the keys of the user are still on the device.');
  }

  static async create({
    initialPeers = [...DEFAULT_INITIAL_PEERS],
    skipIdentityLoad = false,
    directoryCacheTtlMs,
    portalRetry,
    storageServices,
    portalHints,
    blobMissCache,
    allowPrivateDownloadAddresses = false,
    signal,
    // TODO autoConnectToNewNodes = false,
  }: {
    initialPeers?: string[];
    skipIdentityLoad?: boolean;
    directoryCacheTtlMs?: number;
    /** Portal retry / cool-down tuning (see `PortalRetryOptions`); defaults suit interactive use. */
    portalRetry?: PortalRetryOptions;
    /**
     * Account-record behaviour (beta.57). By default an existing record that cannot be read starts
     * the instance degraded (see `storageServicesStatus`); `strict: true` rejects instead.
     */
    storageServices?: StorageServicesOptions;
    /**
     * Portal URLs to read public blobs from before login — notably the account record itself,
     * when P2P has no location for it yet (e.g. right after a browser restart).
     */
    portalHints?: string[];
    /** How long a failed blob fetch is remembered per hash (defaults: 120 s / 30 s). */
    blobMissCache?: BlobMissCacheOptions;
    /**
     * Peers tell the library where a blob can be fetched. An address inside this machine or its own
     * network (`localhost`, `127.0.0.1`, `10.…`, `192.168.…`, `169.254.…` and the like) is refused
     * unless this is `true`. Switch it on only if your own S5 node hands out such addresses, for
     * example in development.
     */
    allowPrivateDownloadAddresses?: boolean;
    /**
     * Cancel start-up (e.g. a sign-in superseded by a sign-out). An aborted create leaves nothing
     * running: peer sockets are closed and no background work is started.
     */
    signal?: AbortSignal;
    // autoConnectToNewNodes?: boolean;
  }): Promise<S5> {
    throwIfAborted(signal, 'read');
    const crypto = new JSCryptoImplementation();
    const node = new S5Node(crypto);
    await node.init((name: string) => IDBStore.open(name));
    node.p2p.allowPrivateLocations = allowPrivateDownloadAddresses === true;
    for (const uri of initialPeers) {
      node.p2p.connectToNode(uri);
    }
    try {
      await awaitWithSignal(node.ensureInitialized(), signal, 'read');
    } catch (e) {
      node.p2p?.close();
      throw e;
    }

    try {
      const authStore = await IDBStore.open("auth");
      if (!skipIdentityLoad && await authStore.contains(utf8ToBytes('identity_main'))) {
        const newIdentity = await S5UserIdentity.unpack(
          (await authStore.get(utf8ToBytes('identity_main'))) as Uint8Array,

        );
        const s5 = new S5({
          node,
          authStore,
          identity: newIdentity,
          directoryCacheTtlMs,
          portalRetry,
          storageServices,
          portalHints,
          blobMissCache,
        });
        const apiWithIdentity = s5.newApiWithIdentity(newIdentity);
        s5.apiWithIdentity = apiWithIdentity;
        try {
          // Resolves degraded when the account record exists but cannot be read (not strict).
          await apiWithIdentity.initStorageServices({ signal });
        } catch (e) {
          s5.close();
          throw e;
        }
        return s5;
      }
      return new S5({
        node,
        authStore,
        identity: undefined,
        directoryCacheTtlMs,
        portalRetry,
        storageServices,
        portalHints,
        blobMissCache,
      });
    } catch (e) {
      node.p2p?.close(); // nobody could do it later
      throw e;
    }
  }

  generateSeedPhrase(): string {
    return generatePhrase(this.crypto);
  }

  /**
   * Load the identity behind `seedPhrase` and read its portal-account record.
   *
   * Resolves once the record has been read — or found unreadable, in which case the instance is
   * degraded (see `storageServicesStatus`) unless `storageServices.strict` is set. The identity
   * is stored for later `S5.create()` calls only when this completes: a recover that rejects
   * leaves nothing behind for the next start to pick up (beta.57).
   */
  async recoverIdentityFromSeedPhrase(seedPhrase: string, opts?: { signal?: AbortSignal }): Promise<void> {
    if (this._closed) throw closedError();
    throwIfAborted(opts?.signal, 'read');
    const newIdentity = await S5UserIdentity.fromSeedPhrase(
      seedPhrase,
      this.crypto,
    );
    const apiWithIdentity = this.newApiWithIdentity(newIdentity);
    const previous = this.apiWithIdentity;
    try {
      await apiWithIdentity.initStorageServices({ signal: opts?.signal });
      // Aborted after the read? Still nothing may be left behind.
      throwIfAborted(opts?.signal, 'read');
      // Closed or signed out meanwhile? Then nobody is signed in on this instance any more.
      if (this._closed) throw closedError();
    } catch (e) {
      apiWithIdentity.close(); // no reload loop, no identity stored
      throw e;
    }
    await this.authStore.put(utf8ToBytes('identity_main'), newIdentity.pack());
    this.apiWithIdentity = apiWithIdentity;
    this.identity = newIdentity;
    // Its events before the swap were not forwarded: report where the new identity stands now.
    this.forwardStorageServicesStatus(apiWithIdentity.storageServicesStatus);
    if (previous && previous !== apiWithIdentity) previous.close();
    // Drop the memoized FS5 so it can't keep serving the previous identity's cached
    // directories. This is the ONLY live-object site that reassigns identity/api;
    // any future logout/switch method MUST clear `_fs` here too.
    this._fs = undefined;
  }

  /**
   * Register an account on the portal at `url`. Refused (`S5StorageServicesUnavailableError`)
   * while the account record cannot be read; idempotent across failures and aborts (a retry
   * resumes the same pending account — never a second registration). An abort rejects with
   * `S5AbortError` (`outcome: 'unknown'`).
   */
  async registerOnNewPortal(url: string, inviteCode?: string, opts?: { signal?: AbortSignal }): Promise<void> {
    if (!this.hasIdentity) {
      throw new Error('No identity available');
    }
    await this.apiWithIdentity!.registerAccount(
      url,
      inviteCode,
      opts,
    );
  }

  /**
   * Get the current connection status to the S5 network.
   * @returns 'connected' if at least one peer has completed handshake,
   *          'connecting' if at least one peer socket is open but handshake not complete,
   *          'disconnected' if no peers or all sockets closed
   */
  getConnectionStatus(): ConnectionStatus {
    return this.node.p2p.getConnectionStatus();
  }

  /**
   * Subscribe to connection status changes.
   * @param callback Called when connection status changes. Also called immediately with current status.
   * @returns Unsubscribe function
   */
  onConnectionChange(callback: (status: ConnectionStatus) => void): () => void {
    return this.node.p2p.onConnectionChange(callback);
  }

  /**
   * Force reconnection to the S5 network.
   * Closes all existing connections and re-establishes them.
   * @throws Error if reconnection fails after 10 second timeout
   */
  async reconnect(): Promise<void> {
    await this.node.p2p.reconnect();
  }

  /**
   * Download content by CID from S5 portals
   *
   * This method provides public download functionality, allowing users to download
   * content that has been shared via CID. It tries each configured portal until
   * one succeeds, then verifies the downloaded data matches the CID hash.
   *
   * @param cid - The CID as string (53-char or 59-char format) or 32-byte Uint8Array
   * @returns The downloaded content as Uint8Array
   * @throws Error if no identity/portals configured, all portals fail, or hash verification fails
   *
   * @example
   * ```typescript
   * // User A: Upload and share
   * await fs5.put("home/public/photo.jpg", imageData);
   * const cid = await advanced.pathToCID("home/public/photo.jpg");
   * const cidString = formatCID(cid);
   * console.log("Share this CID:", cidString);
   *
   * // User B: Download by CID
   * const data = await s5.downloadByCID(cidString);
   * ```
   */
  async downloadByCID(cid: string | Uint8Array, opts?: { signal?: AbortSignal }): Promise<Uint8Array> {
    if (!this.apiWithIdentity) {
      throw new Error('No identity configured. Call recoverIdentityFromSeedPhrase() and registerOnNewPortal() first.');
    }
    return this.apiWithIdentity.downloadByCID(cid, opts);
  }

  /**
   * Get the signing public key for this identity
   * @param seed Optional base64url seed for purpose-specific key derivation
   * @returns base64url-encoded Ed25519 public key (with multikey prefix 0xed)
   */
  async getSigningPublicKey(seed?: string): Promise<string> {
    if (!this.identity) {
      throw new Error('No identity available');
    }
    const keyPair = await this.deriveKeyPair(seed);
    return base64UrlNoPaddingEncode(keyPair.publicKey);
  }

  /**
   * Sign data with this identity's signing key
   * @param data The data to sign
   * @param seed Optional base64url seed for purpose-specific key derivation
   * @returns base64url-encoded Ed25519 signature
   */
  async sign(data: Uint8Array, seed?: string): Promise<string> {
    if (!this.identity) {
      throw new Error('No identity available');
    }
    const keyPair = await this.deriveKeyPair(seed);
    const signature = await this.crypto.signEd25519(keyPair, data);
    return base64UrlNoPaddingEncode(signature);
  }

  /**
   * Store portal credentials after successful backend-mediated registration
   * @param portalUrl The portal URL
   * @param seed The base64url seed used for key derivation
   * @param authToken The auth token from the backend
   */
  async storePortalCredentials(
    portalUrl: string,
    seed: string,
    authToken: string,
    opts?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!this.apiWithIdentity) {
      throw new Error('No identity available');
    }
    await this.apiWithIdentity.storePortalCredentials(portalUrl, seed, authToken, opts);
  }

  /**
   * Set portal auth token for immediate use in current session.
   * This does NOT persist the token - use storePortalCredentials() for persistence.
   * @param portalUrl The portal URL (e.g., 'https://s5.example.com')
   * @param authToken The auth token to use for uploads
   */
  setPortalAuth(portalUrl: string, authToken: string): void {
    if (!this.apiWithIdentity) {
      throw new Error('No identity available');
    }
    this.apiWithIdentity.setPortalAuth(portalUrl, authToken);
  }

  /**
   * Derive a key pair for signing operations
   * @param seed Optional base64url seed for purpose-specific key derivation
   * @returns Ed25519 key pair
   */
  private async deriveKeyPair(seed?: string): Promise<KeyPairEd25519> {
    if (seed) {
      // Purpose-specific key (e.g., for portal auth)
      const seedBytes = base64UrlNoPaddingDecode(seed);
      const derivedKey = await this.crypto.hashBlake3(
        new Uint8Array([...this.identity!.portalAccountSeed, ...seedBytes])
      );
      return this.crypto.newKeyPairEd25519(derivedKey);
    } else {
      // Main signing key (from signingKeyPairTweak)
      return this.crypto.newKeyPairEd25519(this.identity!.signingKey);
    }
  }
}
