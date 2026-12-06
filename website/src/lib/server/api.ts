import type { RequestEvent } from '@sveltejs/kit';
import { env } from 'cloudflare:workers';

export const SESSION_COOKIE = 'rv_session';

export async function apiFetch(
	path: string,
	init: RequestInit = {},
	token?: string | null
): Promise<Response> {
	const headers = new Headers(init.headers);
	if (token) headers.set('authorization', `Bearer ${token}`);
	if (init.body && !headers.has('content-type')) {
		headers.set('content-type', 'application/json');
	}

	if (env.REDVEC_API) {
		return env.REDVEC_API.fetch(new Request(`https://redvec-worker${path}`, { ...init, headers }));
	}

	const baseUrl = env.WORKER_HTTP_URL || 'http://127.0.0.1:8787';
	return fetch(`${baseUrl}${path}`, { ...init, headers });
}

export function getWsBaseUrl(): string {
	return env.PUBLIC_WORKER_WS_URL || 'ws://127.0.0.1:8787';
}

export function setSessionCookie(event: RequestEvent, token: string): void {
	const secure = event.url.protocol === 'https:';
	event.cookies.set(SESSION_COOKIE, token, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		secure,
		maxAge: 30 * 24 * 3600
	});
}

export function clearSessionCookie(event: RequestEvent): void {
	event.cookies.delete(SESSION_COOKIE, { path: '/' });
}
