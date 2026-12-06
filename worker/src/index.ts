import { AlarmDevice, type Env, type OtaInfo } from './alarm-device.ts';
import {
	hashPassword,
	sha256Hex,
	signToken,
	verifyGithubSignature,
	verifyPassword,
	verifyToken
} from './crypto.ts';

export { AlarmDevice };

interface AuthPayload {
	uid: string;
	email: string;
	[key: string]: unknown;
}

interface WsTicketPayload {
	uid: string;
	did: string;
	[key: string]: unknown;
}

const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{3,48}$/;
const SESSION_TTL_SEC = 30 * 24 * 3600;

function jsonError(message: string, status = 400): Response {
	return Response.json({ error: message }, { status });
}

function getBearer(request: Request): string | null {
	const auth = request.headers.get('authorization');
	if (!auth?.startsWith('Bearer ')) return null;
	return auth.slice(7).trim() || null;
}

async function requireUser(request: Request, env: Env): Promise<AuthPayload | Response> {
	const token = getBearer(request);
	if (!token) return jsonError('No autorizado.', 401);
	const payload = await verifyToken<AuthPayload>(token, env.AUTH_SECRET);
	if (!payload?.uid) return jsonError('Sesión inválida o expirada.', 401);
	return payload;
}

async function fetchLatestGithubOta(repo: string): Promise<OtaInfo | null> {
	if (!repo || repo === 'owner/redvec') return null;
	const url = `https://github.com/${repo}/releases/latest/download/version.json`;
	const res = await fetch(url, {
		headers: { 'User-Agent': 'redvec-worker/1.0', Accept: 'application/json' },
		redirect: 'follow'
	});
	if (!res.ok) return null;
	const data = (await res.json()) as Partial<OtaInfo>;
	if (!data.version || !data.url || !data.sha256) return null;
	return { version: data.version, url: data.url, sha256: data.sha256 };
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path === '/health') {
			return Response.json({ ok: true });
		}

		// 1. ESP32 WebSocket entrypoint (validates before touching DO)
		if (path === '/esp/ws' && request.method === 'GET') {
			if (request.headers.get('Upgrade') !== 'websocket') {
				return new Response('Expected Upgrade: websocket', { status: 426 });
			}
			const deviceId = url.searchParams.get('id')?.trim() ?? '';
			const secret = url.searchParams.get('secret')?.trim() ?? '';
			const claimCode = url.searchParams.get('claim')?.trim() ?? '';
			if (!DEVICE_ID_RE.test(deviceId) || secret.length < 16) {
				return new Response('Invalid credentials', { status: 401 });
			}
			const secretHash = await sha256Hex(secret);
			const claimHash = claimCode ? await sha256Hex(claimCode.toUpperCase()) : '';
			const stub = env.ALARM_DEVICE.getByName(deviceId);
			const headers = new Headers(request.headers);
			headers.set('x-esp-secret-hash', secretHash);
			if (claimHash) headers.set('x-esp-claim-hash', claimHash);
			return stub.fetch(new Request('https://do/esp/ws', { headers }));
		}

		// 2. PWA Browser WebSocket entrypoint (uses short-lived signed ticket)
		if (path === '/app/ws' && request.method === 'GET') {
			if (request.headers.get('Upgrade') !== 'websocket') {
				return new Response('Expected Upgrade: websocket', { status: 426 });
			}
			const ticket = url.searchParams.get('ticket') ?? '';
			const payload = await verifyToken<WsTicketPayload>(ticket, env.AUTH_SECRET);
			if (!payload?.did || !DEVICE_ID_RE.test(payload.did)) {
				return new Response('Invalid ticket', { status: 401 });
			}
			const stub = env.ALARM_DEVICE.getByName(payload.did);
			return stub.fetch(new Request('https://do/app/ws', { headers: request.headers }));
		}

		// 3. Optional GitHub Release webhook -> pushes latest OTA to all claimed devices
		if (path === '/hooks/github-release' && request.method === 'POST') {
			const raw = await request.arrayBuffer();
			if (env.GITHUB_WEBHOOK_SECRET) {
				const ok = await verifyGithubSignature(
					raw,
					request.headers.get('x-hub-signature-256'),
					env.GITHUB_WEBHOOK_SECRET
				);
				if (!ok) return jsonError('Invalid signature', 401);
			}
			const event = request.headers.get('x-github-event');
			if (event && event !== 'release') return Response.json({ ignored: true });
			const ota = await fetchLatestGithubOta(env.GITHUB_REPO);
			if (!ota) return jsonError('version.json not found on latest release', 404);
			const { results } = await env.DB.prepare('SELECT id FROM devices').all<{ id: string }>();
			await Promise.all(
				results.map((d) =>
					env.ALARM_DEVICE.getByName(d.id).fetch('https://do/ota', {
						method: 'POST',
						body: JSON.stringify(ota)
					})
				)
			);
			return Response.json({ ok: true, notified: results.length, ota });
		}

		// 4. Auth endpoints
		if (path === '/api/auth/register' && request.method === 'POST') {
			const body = (await request.json().catch(() => null)) as {
				email?: string;
				password?: string;
			} | null;
			const email = body?.email?.trim().toLowerCase() ?? '';
			const password = body?.password ?? '';
			if (!email.includes('@') || email.length < 5 || email.length > 120) {
				return jsonError('Correo electrónico inválido.');
			}
			if (password.length < 8 || password.length > 128) {
				return jsonError('La contraseña debe tener al menos 8 caracteres.');
			}
			const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
			if (existing) return jsonError('Ese correo ya está registrado.', 409);

			const uid = crypto.randomUUID();
			const hash = await hashPassword(password);
			await env.DB.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)')
				.bind(uid, email, hash, Date.now())
				.run();

			const token = await signToken<AuthPayload>({ uid, email }, env.AUTH_SECRET, SESSION_TTL_SEC);
			return Response.json({ user: { id: uid, email }, token }, { status: 201 });
		}

		if (path === '/api/auth/login' && request.method === 'POST') {
			const body = (await request.json().catch(() => null)) as {
				email?: string;
				password?: string;
			} | null;
			const email = body?.email?.trim().toLowerCase() ?? '';
			const password = body?.password ?? '';
			const user = await env.DB.prepare('SELECT id, email, password_hash FROM users WHERE email = ?')
				.bind(email)
				.first<{ id: string; email: string; password_hash: string }>();
			if (!user || !(await verifyPassword(password, user.password_hash))) {
				return jsonError('Credenciales inválidas.', 401);
			}
			const token = await signToken<AuthPayload>(
				{ uid: user.id, email: user.email },
				env.AUTH_SECRET,
				SESSION_TTL_SEC
			);
			return Response.json({ user: { id: user.id, email: user.email }, token });
		}

		// Protected routes below
		const authUser = await requireUser(request, env);
		if (authUser instanceof Response) return authUser;

		if (path === '/api/auth/me' && request.method === 'GET') {
			return Response.json({ user: { id: authUser.uid, email: authUser.email } });
		}

		if (path === '/api/devices' && request.method === 'GET') {
			const { results } = await env.DB.prepare(
				'SELECT id, name, created_at FROM devices WHERE owner_user_id = ? ORDER BY created_at ASC'
			)
				.bind(authUser.uid)
				.all<{ id: string; name: string; created_at: number }>();

			const devices = await Promise.all(
				results.map(async (d) => {
					const res = await env.ALARM_DEVICE.getByName(d.id).fetch('https://do/status');
					const snapshot = (await res.json()) as Record<string, unknown>;
					return { id: d.id, name: d.name, createdAt: d.created_at, ...snapshot };
				})
			);
			return Response.json({ devices });
		}

		if (path === '/api/devices/claim' && request.method === 'POST') {
			const body = (await request.json().catch(() => null)) as {
				deviceId?: string;
				claimCode?: string;
				name?: string;
			} | null;
			const deviceId = body?.deviceId?.trim() ?? '';
			const claimCode = body?.claimCode?.trim().toUpperCase() ?? '';
			const name = (body?.name?.trim() || 'Alarma RedVec').slice(0, 40);
			if (!DEVICE_ID_RE.test(deviceId) || claimCode.length < 4) {
				return jsonError('ID de dispositivo o código inválido.');
			}
			const claimHash = await sha256Hex(claimCode);
			const stub = env.ALARM_DEVICE.getByName(deviceId);
			const claimRes = await stub.fetch('https://do/claim', {
				method: 'POST',
				body: JSON.stringify({ claimHash, ownerUserId: authUser.uid })
			});
			if (!claimRes.ok) return claimRes;

			await env.DB.prepare(
				'INSERT INTO devices (id, owner_user_id, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_user_id = excluded.owner_user_id, name = excluded.name'
			)
				.bind(deviceId, authUser.uid, name, Date.now())
				.run();

			return Response.json({ ok: true, id: deviceId, name });
		}

		const deviceMatch = path.match(/^\/api\/devices\/([a-zA-Z0-9_-]{3,48})\/(command|ws-ticket|ota)$/);
		if (deviceMatch) {
			const [, deviceId, action] = deviceMatch;
			const owned = await env.DB.prepare('SELECT id FROM devices WHERE id = ? AND owner_user_id = ?')
				.bind(deviceId, authUser.uid)
				.first();
			if (!owned) return jsonError('Dispositivo no encontrado.', 404);

			const stub = env.ALARM_DEVICE.getByName(deviceId);

			if (action === 'command' && request.method === 'POST') {
				const body = (await request.json().catch(() => null)) as { out?: number | boolean } | null;
				return stub.fetch('https://do/command', {
					method: 'POST',
					body: JSON.stringify({ out: body?.out ? 1 : 0 })
				});
			}

			if (action === 'ws-ticket' && request.method === 'POST') {
				const ticket = await signToken<WsTicketPayload>(
					{ uid: authUser.uid, did: deviceId },
					env.AUTH_SECRET,
					120
				);
				return Response.json({ ticket });
			}

			if (action === 'ota' && request.method === 'POST') {
				const ota = await fetchLatestGithubOta(env.GITHUB_REPO);
				if (!ota) {
					return jsonError(
						`No se encontró version.json en el último release de GitHub (${env.GITHUB_REPO}).`,
						404
					);
				}
				return stub.fetch('https://do/ota', {
					method: 'POST',
					body: JSON.stringify(ota)
				});
			}
		}

		if (path === '/api/ota/latest' && request.method === 'GET') {
			const ota = await fetchLatestGithubOta(env.GITHUB_REPO);
			return Response.json({ repo: env.GITHUB_REPO, latest: ota });
		}

		if (path === '/api/push/vapid-key' && request.method === 'GET') {
			return Response.json({ publicKey: env.VAPID_PUBLIC_KEY ?? null });
		}

		if (path === '/api/push/subscribe' && request.method === 'POST') {
			const body = (await request.json().catch(() => null)) as {
				endpoint?: string;
				keys?: { p256dh?: string; auth?: string };
			} | null;
			const endpoint = body?.endpoint?.trim() ?? '';
			const p256dh = body?.keys?.p256dh?.trim() ?? '';
			const auth = body?.keys?.auth?.trim() ?? '';
			if (!endpoint.startsWith('https://') || !p256dh || !auth) {
				return jsonError('Suscripción push inválida.');
			}
			await env.DB.prepare(
				'INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth'
			)
				.bind(crypto.randomUUID(), authUser.uid, endpoint, p256dh, auth, Date.now())
				.run();
			return Response.json({ ok: true });
		}

		if (path === '/api/push/unsubscribe' && request.method === 'POST') {
			const body = (await request.json().catch(() => null)) as { endpoint?: string } | null;
			if (body?.endpoint) {
				await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?')
					.bind(body.endpoint, authUser.uid)
					.run();
			}
			return Response.json({ ok: true });
		}

		return jsonError('Ruta no encontrada.', 404);
	}
};
