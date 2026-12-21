import { CryptoImplementation } from '../api/crypto.js';
import { S5UserIdentity } from '../identity/identity.js';
import { base64UrlNoPaddingDecode, base64UrlNoPaddingEncode } from '../util/base64.js';
import { S5Portal } from './portal.js';
import { PortalAuthOptions, portalAuthRequest } from './portal-request.js';
import { signChallenge, CHALLENGE_TYPE_REGISTER } from './sign_challenge.js';

const portalAccountRegisterEndpoint = "account/register";

/**
 * Register a portal account derived from the identity and `seed`.
 *
 * Bounded and typed (beta.57) — see `portalAccountLogin`. Errors are `S5PortalError`
 * (`operation: 'register'`).
 */
export async function portalAccountRegister(
    portal: S5Portal,
    identity: S5UserIdentity,
    seed: Uint8Array,
    label: string,
    crypto: CryptoImplementation,
    authToken?: string,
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

    const registerRequestResponse = await portalAuthRequest(
        portal.apiURL(portalAccountRegisterEndpoint, { pubKey: publicKey }),
        {
            headers: authToken === undefined ? {} : {
                'Authorization': `Bearer ${authToken}`,
            },
        },
        portal.host,
        'register',
        opts,
    );

    const challenge = base64UrlNoPaddingDecode(JSON.parse(registerRequestResponse.text).challenge);

    const challengeResponse = await signChallenge(
        portalAccountKeyPair,
        challenge,
        CHALLENGE_TYPE_REGISTER,
        portal.host,
        crypto,
    );
    const registerResponse = await portalAuthRequest(portal.apiURL(portalAccountRegisterEndpoint), {
        method: 'POST',
        headers: authToken === undefined
            ? { 'Content-Type': 'application/json' }
            : {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`,
            },
        body: JSON.stringify({
            'pubKey': publicKey,
            'response': base64UrlNoPaddingEncode(challengeResponse.response),
            'signature': base64UrlNoPaddingEncode(challengeResponse.signature),
            'label': label,
        })
    }, portal.host, 'register', opts);

    // Try to get auth token from cookie header first (new portal behavior)
    const setCookieHeader = registerResponse.headers.get('set-cookie');
    if (setCookieHeader) {
        const match = setCookieHeader.match(/s5-auth-token=([^;]+)/);
        if (match) {
            return match[1];
        }
    }
    
    // Fall back to JSON body (old portal behavior)
    try {
        const responseText = registerResponse.text;
        if (responseText) {
            const result = JSON.parse(responseText);
            return result.authToken;
        }
    } catch (e) {
        // If no JSON body and no cookie, throw error
        throw new Error('No auth token found in response (neither in cookie nor JSON body)');
    }
    
    throw new Error('No auth token found in response');
}
