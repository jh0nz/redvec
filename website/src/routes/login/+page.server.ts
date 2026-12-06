import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { apiFetch, setSessionCookie } from '#lib/server/api.ts';

function safeNext(raw: string | null): string {
	if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return '/';
	return raw;
}

export const load: PageServerLoad = async ({ locals, url }) => {
	const next = safeNext(url.searchParams.get('next'));
	if (locals.token) redirect(303, next);
	return { next };
};

export const actions: Actions = {
	login: async (event) => {
		const data = await event.request.formData();
		const email = String(data.get('email') ?? '').trim();
		const password = String(data.get('password') ?? '');
		const next = safeNext(String(data.get('next') ?? '/'));

		const res = await apiFetch(event.platform, '/api/auth/login', {
			method: 'POST',
			body: JSON.stringify({ email, password })
		});
		const body = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
		if (!res.ok || !body.token) {
			return fail(res.status || 400, { error: body.error ?? 'No se pudo iniciar sesión.', email, mode: 'login' });
		}
		setSessionCookie(event, body.token);
		redirect(303, next);
	},
	register: async (event) => {
		const data = await event.request.formData();
		const email = String(data.get('email') ?? '').trim();
		const password = String(data.get('password') ?? '');
		const next = safeNext(String(data.get('next') ?? '/'));

		const res = await apiFetch(event.platform, '/api/auth/register', {
			method: 'POST',
			body: JSON.stringify({ email, password })
		});
		const body = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
		if (!res.ok || !body.token) {
			return fail(res.status || 400, { error: body.error ?? 'No se pudo crear la cuenta.', email, mode: 'register' });
		}
		setSessionCookie(event, body.token);
		redirect(303, next);
	}
};
