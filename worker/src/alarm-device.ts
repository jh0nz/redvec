import { DurableObject } from 'cloudflare:workers';
import { sendWebPush, type PushSubscriptionRecord, type VapidConfig } from './push.ts';

export interface OtaInfo {
	version: string;
	url: string;
	sha256: string;
}

export interface DeviceEvent {
	id: number;
	out: number;
	src: string;
	createdAt: number;
}

export interface DeviceSnapshot {
	online: boolean;
	out: number;
	fw: string | null;
	lastSrc: string | null;
	lastEventAt: number | null;
	latestOta: OtaInfo | null;
	claimed: boolean;
	events: DeviceEvent[];
}

export interface Env {
	ALARM_DEVICE: DurableObjectNamespace<AlarmDevice>;
	DB: D1Database;
	AUTH_SECRET: string;
	GITHUB_REPO: string;
	GITHUB_WEBHOOK_SECRET?: string;
	VAPID_PUBLIC_KEY?: string;
	VAPID_PRIVATE_KEY?: string;
	VAPID_SUBJECT?: string;
}

function compareSemver(a: string, b: string): number {
	const pa = a.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
	const pb = b.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		const da = pa[i] ?? 0;
		const db = pb[i] ?? 0;
		if (da !== db) return da > db ? 1 : -1;
	}
	return 0;
}

export class AlarmDevice extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS kv (
					k TEXT PRIMARY KEY,
					v TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS events (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					out_state INTEGER NOT NULL,
					src TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
			`);
		});
	}

	private getKv(key: string): string | null {
		const rows = [...this.ctx.storage.sql.exec<{ v: string }>('SELECT v FROM kv WHERE k = ?', key)];
		return rows[0]?.v ?? null;
	}

	private setKv(key: string, value: string): void {
		this.ctx.storage.sql.exec(
			'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
			key,
			value
		);
	}

	private getSnapshot(): DeviceSnapshot {
		const otaRaw = this.getKv('ota_json');
		let latestOta: OtaInfo | null = null;
		if (otaRaw) {
			try {
				latestOta = JSON.parse(otaRaw) as OtaInfo;
			} catch {
				latestOta = null;
			}
		}
		const events = [
			...this.ctx.storage.sql.exec<{ id: number; out_state: number; src: string; created_at: number }>(
				'SELECT id, out_state, src, created_at FROM events ORDER BY id DESC LIMIT 30'
			)
		].map((r) => ({
			id: r.id,
			out: r.out_state,
			src: r.src,
			createdAt: r.created_at
		}));

		return {
			online: this.ctx.getWebSockets('esp').length > 0,
			out: Number(this.getKv('out_state') ?? '0'),
			fw: this.getKv('fw_version'),
			lastSrc: this.getKv('last_src'),
			lastEventAt: this.getKv('last_event_at') ? Number(this.getKv('last_event_at')) : null,
			latestOta,
			claimed: this.getKv('claimed') === '1',
			events
		};
	}

	private broadcastApp(payload: Record<string, unknown>): void {
		const text = JSON.stringify(payload);
		for (const ws of this.ctx.getWebSockets('app')) {
			try {
				ws.send(text);
			} catch {
				// stale socket handled on close/error
			}
		}
	}

	private sendToEsp(payload: Record<string, unknown>): boolean {
		const espSockets = this.ctx.getWebSockets('esp');
		if (espSockets.length === 0) return false;
		const text = JSON.stringify(payload);
		let sent = false;
		for (const ws of espSockets) {
			try {
				ws.send(text);
				sent = true;
			} catch {
				// ignore broken socket
			}
		}
		return sent;
	}

	private maybeOtaFor(fw: string | null): OtaInfo | null {
		const otaRaw = this.getKv('ota_json');
		if (!otaRaw || !fw) return null;
		try {
			const ota = JSON.parse(otaRaw) as OtaInfo;
			return compareSemver(ota.version, fw) > 0 ? ota : null;
		} catch {
			return null;
		}
	}

	private async notifyOwnerPush(out: number, src: string): Promise<void> {
		const ownerUserId = this.getKv('owner_user_id');
		if (!ownerUserId || !this.env.VAPID_PUBLIC_KEY || !this.env.VAPID_PRIVATE_KEY) return;

		const { results } = await this.env.DB.prepare(
			'SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?'
		)
			.bind(ownerUserId)
			.all<PushSubscriptionRecord>();

		if (!results.length) return;

		const vapid: VapidConfig = {
			publicKey: this.env.VAPID_PUBLIC_KEY,
			privateKey: this.env.VAPID_PRIVATE_KEY,
			subject: this.env.VAPID_SUBJECT ?? 'mailto:admin@redvec.local'
		};
		const title = out ? 'Alarma RedVec ACTIVADA' : 'Alarma RedVec desactivada';
		const body =
			src === 'btn'
				? `Cambio físico detectado en el botón G23 (${out ? 'G18 HIGH' : 'G18 LOW'}).`
				: `Estado actualizado remotamente (${out ? 'G18 HIGH' : 'G18 LOW'}).`;

		await Promise.all(
			results.map(async (sub) => {
				try {
					const res = await sendWebPush(sub, { title, body, out, src, ts: Date.now() }, vapid);
					if (res.gone) {
						await this.env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
					}
				} catch {
					// push failure shouldn't crash state updates
				}
			})
		);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === '/esp/ws') {
			const secretHash = request.headers.get('x-esp-secret-hash');
			const claimHash = request.headers.get('x-esp-claim-hash');
			if (!secretHash) return new Response('Missing secret', { status: 401 });

			const storedSecret = this.getKv('secret_hash');
			if (!storedSecret) {
				this.setKv('secret_hash', secretHash);
				if (claimHash) this.setKv('claim_hash', claimHash);
			} else if (storedSecret !== secretHash) {
				return new Response('Forbidden', { status: 403 });
			} else if (claimHash && this.getKv('claimed') !== '1') {
				this.setKv('claim_hash', claimHash);
			}

			for (const oldWs of this.ctx.getWebSockets('esp')) {
				try {
					oldWs.close(1000, 'replaced');
				} catch {
					// ignore
				}
			}

			const pair = new WebSocketPair();
			const [client, server] = Object.values(pair);
			this.ctx.acceptWebSocket(server, ['esp']);

			const fw = this.getKv('fw_version');
			const out = Number(this.getKv('out_state') ?? '0');
			const pendingOta = this.maybeOtaFor(fw);
			server.send(JSON.stringify({ t: 'sync', out, ota: pendingOta }));

			this.broadcastApp({ t: 'presence', online: true });
			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname === '/app/ws') {
			const pair = new WebSocketPair();
			const [client, server] = Object.values(pair);
			this.ctx.acceptWebSocket(server, ['app']);
			server.send(JSON.stringify({ t: 'snapshot', ...this.getSnapshot() }));
			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname === '/status' && request.method === 'GET') {
			return Response.json(this.getSnapshot());
		}

		if (url.pathname === '/claim' && request.method === 'POST') {
			const body = (await request.json()) as { claimHash: string; ownerUserId: string };
			if (this.getKv('claimed') === '1') {
				return Response.json({ error: 'El dispositivo ya fue vinculado.' }, { status: 409 });
			}
			const storedClaimHash = this.getKv('claim_hash');
			if (!storedClaimHash) {
				return Response.json(
					{ error: 'El ESP32 aún no se ha conectado a la nube. Configura su WiFi primero.' },
					{ status: 409 }
				);
			}
			if (storedClaimHash !== body.claimHash) {
				return Response.json({ error: 'Código de vinculación incorrecto.' }, { status: 403 });
			}
			this.setKv('claimed', '1');
			this.setKv('owner_user_id', body.ownerUserId);
			return Response.json({ ok: true, snapshot: this.getSnapshot() });
		}

		if (url.pathname === '/command' && request.method === 'POST') {
			const body = (await request.json()) as { out: number };
			const out = body.out ? 1 : 0;
			const sent = this.sendToEsp({ t: 'cmd', out });
			if (!sent) {
				return Response.json({ error: 'ESP32 desconectado.' }, { status: 409 });
			}
			return Response.json({ ok: true, requestedOut: out });
		}

		if (url.pathname === '/ota' && request.method === 'POST') {
			const ota = (await request.json()) as OtaInfo;
			this.setKv('ota_json', JSON.stringify(ota));
			const fw = this.getKv('fw_version');
			const pushed = fw && compareSemver(ota.version, fw) > 0 ? this.sendToEsp({ t: 'ota', ...ota }) : false;
			this.broadcastApp({ t: 'ota_info', latestOta: ota, pushed });
			return Response.json({ ok: true, pushed, latestOta: ota });
		}

		return new Response('Not found', { status: 404 });
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== 'string') return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(message) as Record<string, unknown>;
		} catch {
			return;
		}

		const tags = this.ctx.getTags(ws);

		if (tags.includes('esp')) {
			if (msg.t === 'hello') {
				const fw = typeof msg.fw === 'string' ? msg.fw : null;
				if (fw) this.setKv('fw_version', fw);
				if (typeof msg.out === 'number') {
					this.setKv('out_state', msg.out ? '1' : '0');
				}
				const ota = this.maybeOtaFor(fw);
				if (ota) {
					ws.send(JSON.stringify({ t: 'ota', ...ota }));
				}
				this.broadcastApp({ t: 'snapshot', ...this.getSnapshot() });
				return;
			}

			if (msg.t === 'state') {
				const out = msg.out ? 1 : 0;
				const src = typeof msg.src === 'string' ? msg.src.slice(0, 16) : 'esp';
				const now = Date.now();
				const prevOut = Number(this.getKv('out_state') ?? '0');

				this.setKv('out_state', String(out));
				this.setKv('last_src', src);
				this.setKv('last_event_at', String(now));
				this.ctx.storage.sql.exec(
					'INSERT INTO events (out_state, src, created_at) VALUES (?, ?, ?)',
					out,
					src,
					now
				);
				this.ctx.storage.sql.exec(
					'DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 30)'
				);

				const snap = this.getSnapshot();
				this.broadcastApp({ t: 'snapshot', ...snap });

				if (src === 'btn' || (src !== 'boot' && out !== prevOut)) {
					this.ctx.waitUntil(this.notifyOwnerPush(out, src));
				}
				return;
			}
		}

		if (tags.includes('app')) {
			if (msg.t === 'cmd') {
				const out = msg.out ? 1 : 0;
				const sent = this.sendToEsp({ t: 'cmd', out });
				if (!sent) {
					ws.send(JSON.stringify({ t: 'error', message: 'ESP32 desconectado' }));
				}
			}
		}
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		const tags = this.ctx.getTags(ws);
		if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
			ws.close(code, reason);
		} else {
			ws.close();
		}
		if (tags.includes('esp') && this.ctx.getWebSockets('esp').filter((s) => s !== ws).length === 0) {
			this.broadcastApp({ t: 'presence', online: false });
		}
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		const tags = this.ctx.getTags(ws);
		try {
			ws.close(1011, 'socket error');
		} catch {
			// ignore
		}
		if (tags.includes('esp') && this.ctx.getWebSockets('esp').filter((s) => s !== ws).length === 0) {
			this.broadcastApp({ t: 'presence', online: false });
		}
	}
}
