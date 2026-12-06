import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { apiFetch } from '#lib/server/api.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.token) {
		const next = `${url.pathname}${url.search}`;
		redirect(303, `/login?next=${encodeURIComponent(next)}`);
	}
	return {
		deviceId: url.searchParams.get('id') ?? '',
		claimCode: url.searchParams.get('code') ?? ''
	};
};

export const actions: Actions = {
	default: async ({ locals, platform, request }) => {
		if (!locals.token) redirect(303, '/login');
		const data = await request.formData();
		const deviceId = String(data.get('deviceId') ?? '').trim();
		const claimCode = String(data.get('claimCode') ?? '').trim().toUpperCase();
		const name = String(data.get('name') ?? '').trim();

		const res = await apiFetch(
			platform,
			'/api/devices/claim',
			{
				method: 'POST',
				body: JSON.stringify({ deviceId, claimCode, name })
			},
			locals.token
		);
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		if (!res.ok) {
			return fail(res.status || 400, {
				error: body.error ?? 'No se pudo vincular el ESP32.',
				deviceId,
				claimCode,
				name
			});
		}
		redirect(303, '/');
	}
};
