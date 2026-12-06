const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64UrlEncode(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64UrlDecode(str: string): Uint8Array {
	const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
	const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hashPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
		'deriveBits'
	]);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
		keyMaterial,
		256
	);
	return `${b64UrlEncode(salt)}.${b64UrlEncode(new Uint8Array(bits))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const [saltB64, hashB64] = stored.split('.');
	if (!saltB64 || !hashB64) return false;
	const salt = b64UrlDecode(saltB64);
	const expected = b64UrlDecode(hashB64);
	const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
		'deriveBits'
	]);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
		keyMaterial,
		256
	);
	return timingSafeEqual(new Uint8Array(bits), expected);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify']
	);
}

export async function signToken<T extends Record<string, unknown>>(
	payload: T,
	secret: string,
	ttlSec: number
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const body = b64UrlEncode(encoder.encode(JSON.stringify({ ...payload, iat: now, exp: now + ttlSec })));
	const key = await importHmacKey(secret);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
	return `${body}.${b64UrlEncode(sig)}`;
}

export async function verifyToken<T extends Record<string, unknown>>(
	token: string,
	secret: string
): Promise<(T & { iat: number; exp: number }) | null> {
	const dot = token.indexOf('.');
	if (dot <= 0) return null;
	const body = token.slice(0, dot);
	const sigStr = token.slice(dot + 1);
	if (!sigStr) return null;
	try {
		const key = await importHmacKey(secret);
		const sig = b64UrlDecode(sigStr);
		const ok = await crypto.subtle.verify('HMAC', key, sig, encoder.encode(body));
		if (!ok) return null;
		const data = JSON.parse(decoder.decode(b64UrlDecode(body))) as T & { iat: number; exp: number };
		if (typeof data.exp !== 'number' || data.exp < Math.floor(Date.now() / 1000)) return null;
		return data;
	} catch {
		return null;
	}
}

export async function verifyGithubSignature(
	rawBody: ArrayBuffer,
	signatureHeader: string | null,
	secret: string
): Promise<boolean> {
	if (!signatureHeader?.startsWith('sha256=')) return false;
	const hex = signatureHeader.slice(7);
	if (hex.length !== 64) return false;
	const sig = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
		if (Number.isNaN(byte)) return false;
		sig[i] = byte;
	}
	const key = await importHmacKey(secret);
	return crypto.subtle.verify('HMAC', key, sig, rawBody);
}
