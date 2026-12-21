import { CryptoImplementation } from '../api/crypto.js';
import { S5UserIdentity } from '../identity/identity.js';
import { base64UrlNoPaddingDecode, base64UrlNoPaddingEncode } from '../util/base64.js';
import { S5Portal } from './portal.js';
import { PortalAuthOptions, portalAuthRequest } from './portal-request.js';
import { signChallenge, CHALLENGE_TYPE_LOGIN } from './sign_challenge.js';

const portalAccountLoginEndpoint = "account/login";

/**
 * Log in to a portal account derived from the identity and `seed`.
 *
 * Bounded and typed (beta.57): each request has a headers and a body budget, a busy portal
 * (429/503) enters the shared cool-down, and every failure is an `S5PortalError`
 * (`operation: 'login'`) with the status and, as data, the portal's response text.
 */
export async function portalAccountLogin(
    portal: S5Portal,
    identity: S5UserIdentity,
    seed: Uint8Array,
    label: string,
    crypto: CryptoImplementation,
    opts?: PortalAuthOptions,
): Promise<string> {
    const portalAccountsSeed: Uint8Array = identity.portalAccountSeed;

    const portalAccountKey = await crypto.hashBlake3(
        new Uint8Array(
            [...portalAccountsSeed, ...seed],
        ),
    );

    const portalAccountKeyPair = await crypto.newKeyPairEd25519(portalAccountKey);

    const publicKey = base64UrlNoPaddingEncode(portalAccountKeyPair.publicKey);

    const loginRequestResponse = await portalAuthRequest(
        portal.apiURL(portalAccountLoginEndpoint, { pubKey: publicKey }),
        {},
        portal.host,
        'login',
        opts,
    );

    const challenge = base64UrlNoPaddingDecode(JSON.parse(loginRequestResponse.text).challenge);

    const challengeResponse = await signChallenge(
        portalAccountKeyPair,
        challenge,
        CHALLENGE_TYPE_LOGIN,
        portal.host,
        crypto,
    );
    const loginResponse = await portalAuthRequest(
        portal.apiURL(portalAccountLoginEndpoint),
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                'pubKey': publicKey,
                'response': base64UrlNoPaddingEncode(challengeResponse.response),
                'signature': base64UrlNoPaddingEncode(challengeResponse.signature),
                'label': label,
            }),
        },
        portal.host,
        'login',
        opts,
    );

    return JSON.parse(loginResponse.text).authToken;
}
