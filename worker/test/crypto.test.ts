import assert from 'node:assert/strict';
import test from 'node:test';
import {
	b64UrlDecode,
	b64UrlEncode,
	hashPassword,
	signToken,
	verifyGithubSignature,
	verifyPassword,
	verifyToken
} from '../src/crypto.ts';
import { encryptWebPushPayload } from '../src/push.ts';

test('password hashing and verification', async () => {
	const hash = await hashPassword('super-secret-123');
	assert.equal(await verifyPassword('super-secret-123', hash), true);
	assert.equal(await verifyPassword('wrong-password', hash), false);
});

test('HMAC token sign, verify, tamper and expiry', async () => {
	const secret = 'test-hmac-secret-32-bytes-minimum';
	const token = await signToken({ uid: 'u1', did: 'rv-123' }, secret, 60);
	const decoded = await verifyToken<{ uid: string; did: string }>(token, secret);
	assert.equal(decoded?.uid, 'u1');
	assert.equal(decoded?.did, 'rv-123');

	const tampered = token.slice(0, -1) + (token.at(-1) === 'a' ? 'b' : 'a');
	assert.equal(await verifyToken(tampered, secret), null);

	const expired = await signToken({ uid: 'u1' }, secret, -5);
	assert.equal(await verifyToken(expired, secret), null);
});

test('GitHub webhook signature verification', async () => {
	const secret = 'gh-secret';
	const body = new TextEncoder().encode('{"action":"published"}');
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
	const hex = [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
	assert.equal(await verifyGithubSignature(body.buffer, `sha256=${hex}`, secret), true);
	assert.equal(await verifyGithubSignature(body.buffer, `sha256=${'0'.repeat(64)}`, secret), false);
});

test('RFC 8291 aes128gcm Web Push payload round-trip decrypts cleanly', async () => {
	const uaKeys = (await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		true,
		['deriveBits']
	)) as CryptoKeyPair;
	const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeys.publicKey));
	const authSecret = crypto.getRandomValues(new Uint8Array(16));

	const payload = JSON.stringify({ title: 'Alarma RedVec', out: 1 });
	const encrypted = await encryptWebPushPayload(
		payload,
		b64UrlEncode(uaPubRaw),
		b64UrlEncode(authSecret)
	);

	// Parse header: salt(16) || rs(4) || idlen(1) || asPub(idlen) || ciphertext
	const salt = encrypted.slice(0, 16);
	const rs = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength).getUint32(16, false);
	const idlen = encrypted[20];
	assert.equal(rs, 4096);
	assert.equal(idlen, 65);
	const asPubRaw = encrypted.slice(21, 21 + idlen);
	const ciphertext = encrypted.slice(21 + idlen);

	const asPubKey = await crypto.subtle.importKey(
		'raw',
		asPubRaw,
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[]
	);
	const shared = new Uint8Array(
		await crypto.subtle.deriveBits({ name: 'ECDH', public: asPubKey }, uaKeys.privateKey, 256)
	);
	const sharedKey = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
	const info = new Uint8Array([
		...new TextEncoder().encode('WebPush: info\0'),
		...uaPubRaw,
		...asPubRaw
	]);
	const prkBytes = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info },
			sharedKey,
			256
		)
	);
	const prkKey = await crypto.subtle.importKey('raw', prkBytes, 'HKDF', false, ['deriveBits']);
	const cekBytes = new Uint8Array(
		await crypto.subtle.deriveBits(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt,
				info: new TextEncoder().encode('Content-Encoding: aes128gcm\0')
			},
			prkKey,
			128
		)
	);
	const nonceBytes = new Uint8Array(
		await crypto.subtle.deriveBits(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt,
				info: new TextEncoder().encode('Content-Encoding: nonce\0')
			},
			prkKey,
			96
		)
	);
	const cek = await crypto.subtle.importKey('raw', cekBytes, 'AES-GCM', false, ['decrypt']);
	const decrypted = new Uint8Array(
		await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonceBytes }, cek, ciphertext)
	);
	assert.equal(decrypted.at(-1), 0x02);
	const decoded = new TextDecoder().decode(decrypted.slice(0, -1));
	assert.equal(decoded, payload);
	assert.equal(b64UrlDecode(b64UrlEncode(salt)).length, 16);
});
