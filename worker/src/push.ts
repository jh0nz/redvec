import { b64UrlDecode, b64UrlEncode } from './crypto.ts';

const encoder = new TextEncoder();

export interface PushSubscriptionRecord {
	id: string;
	endpoint: string;
	p256dh: string;
	auth: string;
}

export interface VapidConfig {
	publicKey: string;
	privateKey: string;
	subject: string;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, p) => sum + p.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

async function signVapidJwt(audience: string, vapid: VapidConfig): Promise<string> {
	const pubBytes = b64UrlDecode(vapid.publicKey);
	if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
		throw new Error('Invalid VAPID public key (expected 65-byte uncompressed P-256 key)');
	}
	const jwk: JsonWebKey = {
		kty: 'EC',
		crv: 'P-256',
		x: b64UrlEncode(pubBytes.slice(1, 33)),
		y: b64UrlEncode(pubBytes.slice(33, 65)),
		d: vapid.privateKey
	};
	const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
		'sign'
	]);
	const header = b64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
	const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
	const claims = b64UrlEncode(encoder.encode(JSON.stringify({ aud: audience, exp, sub: vapid.subject })));
	const signingInput = `${header}.${claims}`;
	const sig = new Uint8Array(
		await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(signingInput))
	);
	return `${signingInput}.${b64UrlEncode(sig)}`;
}

// RFC 8291 (aes128gcm) content encryption using pure Web Crypto
export async function encryptWebPushPayload(
	plaintext: string,
	uaPublicKeyB64: string,
	authSecretB64: string
): Promise<Uint8Array> {
	const uaPubBytes = b64UrlDecode(uaPublicKeyB64);
	const authSecret = b64UrlDecode(authSecretB64);
	if (uaPubBytes.length !== 65 || uaPubBytes[0] !== 0x04) {
		throw new Error('Invalid subscription p256dh key');
	}

	const uaPublicKey = await crypto.subtle.importKey(
		'raw',
		uaPubBytes,
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[]
	);

	const asKeys = (await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		true,
		['deriveBits']
	)) as CryptoKeyPair;
	const asPubBytes = new Uint8Array(
		(await crypto.subtle.exportKey('raw', asKeys.publicKey)) as ArrayBuffer
	);

	const sharedSecret = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'ECDH', public: uaPublicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
			asKeys.privateKey,
			256
		)
	);

	const sharedKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits']);
	const infoKey = concatBytes(encoder.encode('WebPush: info\0'), uaPubBytes, asPubBytes);
	const prkKeyBytes = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: infoKey },
			sharedKey,
			256
		)
	);
	const prkKey = await crypto.subtle.importKey('raw', prkKeyBytes, 'HKDF', false, ['deriveBits']);

	const salt = crypto.getRandomValues(new Uint8Array(16));
	const cekBytes = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('Content-Encoding: aes128gcm\0') },
			prkKey,
			128
		)
	);
	const nonceBytes = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('Content-Encoding: nonce\0') },
			prkKey,
			96
		)
	);

	const cek = await crypto.subtle.importKey('raw', cekBytes, 'AES-GCM', false, ['encrypt']);
	const padded = concatBytes(encoder.encode(plaintext), new Uint8Array([0x02]));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceBytes }, cek, padded)
	);

	const header = new Uint8Array(16 + 4 + 1 + asPubBytes.length);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, 4096, false);
	header[20] = asPubBytes.length;
	header.set(asPubBytes, 21);

	return concatBytes(header, ciphertext);
}

export async function sendWebPush(
	sub: PushSubscriptionRecord,
	payload: Record<string, unknown>,
	vapid: VapidConfig
): Promise<{ ok: boolean; gone: boolean; status: number }> {
	const audience = new URL(sub.endpoint).origin;
	const jwt = await signVapidJwt(audience, vapid);
	const body = await encryptWebPushPayload(JSON.stringify(payload), sub.p256dh, sub.auth);

	const res = await fetch(sub.endpoint, {
		method: 'POST',
		headers: {
			Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
			'Content-Encoding': 'aes128gcm',
			'Content-Type': 'application/octet-stream',
			TTL: '60',
			Urgency: 'high'
		},
		body
	});

	return {
		ok: res.ok,
		gone: res.status === 404 || res.status === 410,
		status: res.status
	};
}
