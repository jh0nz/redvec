import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { apiFetch } from '#lib/server/api.ts';

export const POST: RequestHandler = async ({ locals, platform, request }) => {
	if (!locals.token) return json({ error: 'No autorizado.' }, { status: 401 });
	const body = await request.text();
	const res = await apiFetch(
		platform,
		'/api/push/subscribe',
		{ method: 'POST', body },
		locals.token
	);
	return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
};

export const DELETE: RequestHandler = async ({ locals, platform, request }) => {
	if (!locals.token) return json({ error: 'No autorizado.' }, { status: 401 });
	const body = await request.text();
	const res = await apiFetch(
		platform,
		'/api/push/unsubscribe',
		{ method: 'POST', body },
		locals.token
	);
	return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
};
