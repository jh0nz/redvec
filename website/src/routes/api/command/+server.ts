import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { apiFetch } from '#lib/server/api.ts';

export const POST: RequestHandler = async ({ locals, platform, request }) => {
	if (!locals.token) return json({ error: 'No autorizado.' }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { deviceId?: string; out?: number } | null;
	if (!body?.deviceId) return json({ error: 'Falta deviceId.' }, { status: 400 });

	const res = await apiFetch(
		platform,
		`/api/devices/${encodeURIComponent(body.deviceId)}/command`,
		{ method: 'POST', body: JSON.stringify({ out: body.out ? 1 : 0 }) },
		locals.token
	);
	return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
};
