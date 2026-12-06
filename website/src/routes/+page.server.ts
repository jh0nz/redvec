import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { apiFetch, clearSessionCookie } from '#lib/server/api.ts';

export interface DeviceEvent {
	id: number;
	out: number;
	src: string;
	createdAt: number;
}

export interface OtaInfo {
	version: string;
	url: string;
	sha256: string;
}

export interface DeviceView {
	id: string;
	name: string;
	online: boolean;
	out: number;
	fw: string | null;
	lastSrc: string | null;
	lastEventAt: number | null;
	latestOta: OtaInfo | null;
	events: DeviceEvent[];
}

export const load: PageServerLoad = async (event) => {
	const { locals, platform } = event;
	if (!locals.token) redirect(303, '/login');

	const meRes = await apiFetch(platform, '/api/auth/me', {}, locals.token);
	if (meRes.status === 401) {
		clearSessionCookie(event);
		redirect(303, '/login');
	}
	const meData = (await meRes.json().catch(() => ({}))) as { user?: { id: string; email: string } };

	const [devicesRes, vapidRes, otaRes] = await Promise.all([
		apiFetch(platform, '/api/devices', {}, locals.token),
		apiFetch(platform, '/api/push/vapid-key', {}, locals.token),
		apiFetch(platform, '/api/ota/latest', {}, locals.token).catch(() => null)
	]);

	const devicesData = (await devicesRes.json().catch(() => ({ devices: [] }))) as {
		devices?: DeviceView[];
	};
	const vapidData = (await vapidRes.json().catch(() => ({ publicKey: null }))) as {
		publicKey?: string | null;
	};
	const otaData = otaRes
		? ((await otaRes.json().catch(() => ({ latest: null }))) as {
				repo?: string;
				latest?: OtaInfo | null;
			})
		: { latest: null };

	return {
		user: meData.user ?? null,
		devices: devicesData.devices ?? [],
		vapidPublicKey: vapidData.publicKey ?? null,
		githubOta: otaData.latest ?? null,
		wsBaseUrl: platform?.env?.PUBLIC_WORKER_WS_URL || 'ws://127.0.0.1:8787'
	};
};
