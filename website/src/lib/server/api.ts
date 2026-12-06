import type { RequestEvent } from '@sveltejs/kit';

export const SESSION_COOKIE = 'rv_session';

export async function apiFetch(
	platform: App.Platform | undefined,
	path: string,
	init: RequestInit = {},
	token?: string | null
): Promise<Response> {
	const headers = new Headers(init.headers);
	if (token) headers.set('authorization', `Bearer ${token}`);
	if (init.body && !headers.has('content-type')) {
		headers.set('content-type', 'application/json');
	}

	const binding = platform?.env?.REDVEC_API;
	if (binding) {
		try {
			return await binding.fetch(new Request(`https://redvec-worker${path}`, { ...init, headers }));
		} catch {
			// Fallback to local dev HTTP URL if service binding isn't running locally
		}
	}

	const baseUrl = platform?.env?.WORKER_HTTP_URL || 'http://127.0.0.1:8787';
	return fetch(`${baseUrl}${path}`, { ...init, headers });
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
