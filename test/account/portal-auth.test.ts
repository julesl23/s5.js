/**
 * Portal login and register: bounded, typed, load-aware (beta.57, D4 + K18).
 *
 * Both used a bare global `fetch` with no timeout — a portal that accepted the connection and
 * never answered hung `S5.create()` (via setupAccount → login) forever — and their errors
 * interpolated `${res.body}`, a stream object, so the portal's message never reached the caller.
 */
import { describe, expect, test } from "vitest";
import { portalAccountLogin } from "../../src/account/login.js";
import { portalAccountRegister } from "../../src/account/register.js";
import { signChallenge, CHALLENGE_TYPE_LOGIN } from "../../src/account/sign_challenge.js";
import { S5Portal } from "../../src/account/portal.js";
import { isS5PortalError } from "../../src/identity/errors.js";
import { crypto, rejection, scriptedFetch, testIdentity, uniqueHost, FAST_RETRY } from "../identity/helpers/portal-harness.js";

const NO_ABSENCE_WORDING = /not found|does not exist|Path not found|same name/;
const seed = new Uint8Array(32).fill(3);
const portalFor = (host: string) => new S5Portal("https", host, {});

describe("portal login / register (D4)", () => {
  test("T4.1 login against a portal that never answers rejects within its budget", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ hang: true }]);
    const started = Date.now();
    const err = await rejection(
      portalAccountLogin(portalFor(host), await testIdentity(), seed, "s5.js", crypto, {
        fetch: s.fetch as any, headersTimeoutMs: 150, bodyTimeoutMs: 150, portalRetry: FAST_RETRY,
      } as any)
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(isS5PortalError(err)).toBe(true);
    expect(err).toMatchObject({ operation: "login", retryable: true });
  }, 6000);

  test("T4.1b register against a portal that never answers rejects within its budget", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ hang: true }]);
    const err = await rejection(
      portalAccountRegister(portalFor(host), await testIdentity(), seed, "s5.js", crypto, undefined, {
        fetch: s.fetch as any, headersTimeoutMs: 150, bodyTimeoutMs: 150, portalRetry: FAST_RETRY,
      } as any)
    );
    expect(isS5PortalError(err)).toBe(true);
    expect(err).toMatchObject({ operation: "register", retryable: true });
  }, 6000);

  test("T4.2 a busy login is typed (status, Retry-After, the portal's text) and the next login waits out the cool-down", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 503, body: "portal overloaded", headers: { "Retry-After": "9" } }]);
    const opts = { fetch: s.fetch as any, headersTimeoutMs: 500, bodyTimeoutMs: 500, portalRetry: FAST_RETRY } as any;

    const err = await rejection(portalAccountLogin(portalFor(host), await testIdentity(), seed, "s5.js", crypto, opts));
    expect(isS5PortalError(err)).toBe(true);
    expect(err).toMatchObject({ status: 503, reason: "busy", operation: "login", retryAfterMs: 9000 });
    expect(err.message).toMatch(/^HTTP 503:/);
    expect(err.message).not.toMatch(NO_ABSENCE_WORDING);
    expect(err.responseText).toBe("portal overloaded");

    const again = await rejection(portalAccountLogin(portalFor(host), await testIdentity(), seed, "s5.js", crypto, opts));
    expect(again).toMatchObject({ reason: "busy" });
    expect(s.requests).toHaveLength(1);
  });

  test("a rejected login (401) is typed, not retryable, and never echoes absence wording from the portal", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 401, body: "account not found" }]);
    const err = await rejection(
      portalAccountLogin(portalFor(host), await testIdentity(), seed, "s5.js", crypto, { fetch: s.fetch as any, portalRetry: FAST_RETRY } as any)
    );
    expect(err).toMatchObject({ status: 401, reason: "rejected", retryable: false });
    expect(err.message).not.toMatch(NO_ABSENCE_WORDING);
    expect(err.responseText).toBe("account not found"); // available as data, not in the message
  });

  test("signChallenge rejects with an Error, not a string", async () => {
    const kp = await crypto.newKeyPairEd25519(new Uint8Array(32).fill(1));
    const err = await rejection(signChallenge(kp, new Uint8Array(5), CHALLENGE_TYPE_LOGIN, "h", crypto));
    expect(err).toBeInstanceOf(Error);
  });
});

describe("CR9 server errors are not called network failures", () => {
  test("a login answered with HTTP 500 says so", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 500, body: "boom" }]);
    const err = await rejection(
      portalAccountLogin(portalFor(host), await testIdentity(), seed, "s5.js", crypto, { fetch: s.fetch as any, portalRetry: FAST_RETRY } as any)
    );
    expect(err).toMatchObject({ status: 500, reason: "transient" });
    expect(err.message).toMatch(/^HTTP 500:/);
    expect(err.message).not.toMatch(/network level/);
  });
});
