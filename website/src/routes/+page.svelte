<script lang="ts">
	import type { PageData } from './$types';
	import type { DeviceView, OtaInfo } from './+page.server';

	let { data }: { data: PageData } = $props();

	let devices = $state<DeviceView[]>([]);
	let selectedId = $state<string>('');
	let wsConnected = $state(false);
	let busyCmd = $state(false);
	let busyOta = $state(false);
	let pushEnabled = $state(false);
	let pushBusy = $state(false);
	let banner = $state<{ kind: 'ok' | 'err'; text: string } | null>(null);

	let activeWs: WebSocket | null = null;

	$effect(() => {
		devices = data.devices;
		if (!selectedId && data.devices.length > 0) {
			selectedId = data.devices[0].id;
		}
	});

	let current = $derived(devices.find((d) => d.id === selectedId) ?? devices[0] ?? null);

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

	let availableOta = $derived.by((): OtaInfo | null => {
		const candidate = current?.latestOta ?? data.githubOta;
		if (!candidate || !current?.fw) return null;
		return compareSemver(candidate.version, current.fw) > 0 ? candidate : null;
	});

	function updateDevice(id: string, patch: Partial<DeviceView>) {
		devices = devices.map((d) => (d.id === id ? { ...d, ...patch } : d));
	}

	$effect(() => {
		if (!selectedId) return;
		let closedByCleanup = false;
		let retryMs = 1500;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		const deviceId = selectedId;

		async function connect() {
			if (closedByCleanup) return;
			try {
				const res = await fetch('/api/ws-ticket', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ deviceId })
				});
				if (!res.ok) return;
				const { ticket } = (await res.json()) as { ticket: string };
				if (closedByCleanup) return;

				const ws = new WebSocket(`${data.wsBaseUrl}/app/ws?ticket=${encodeURIComponent(ticket)}`);
				activeWs = ws;

				ws.onopen = () => {
					wsConnected = true;
					retryMs = 1500;
				};

				ws.onmessage = (ev) => {
					try {
						const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
						if (msg.t === 'snapshot') {
							updateDevice(deviceId, {
								online: Boolean(msg.online),
								out: Number(msg.out ?? 0),
								fw: (msg.fw as string | null) ?? null,
								lastSrc: (msg.lastSrc as string | null) ?? null,
								lastEventAt: (msg.lastEventAt as number | null) ?? null,
								latestOta: (msg.latestOta as OtaInfo | null) ?? null,
								events: (msg.events as DeviceView['events']) ?? []
							});
						} else if (msg.t === 'presence') {
							updateDevice(deviceId, { online: Boolean(msg.online) });
						} else if (msg.t === 'ota_info') {
							updateDevice(deviceId, { latestOta: (msg.latestOta as OtaInfo | null) ?? null });
						} else if (msg.t === 'error') {
							banner = { kind: 'err', text: String(msg.message ?? 'Error del dispositivo') };
						}
					} catch {
						// ignore malformed frames
					}
				};

				ws.onclose = () => {
					wsConnected = false;
					if (activeWs === ws) activeWs = null;
					if (!closedByCleanup) {
						retryTimer = setTimeout(connect, retryMs);
						retryMs = Math.min(retryMs * 2, 30000);
					}
				};
			} catch {
				if (!closedByCleanup) {
					retryTimer = setTimeout(connect, retryMs);
					retryMs = Math.min(retryMs * 2, 30000);
				}
			}
		}

		connect();

		return () => {
			closedByCleanup = true;
			wsConnected = false;
			if (retryTimer) clearTimeout(retryTimer);
			if (activeWs) {
				activeWs.close();
				activeWs = null;
			}
		};
	});

	$effect(() => {
		if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
		navigator.serviceWorker
			.register('/service-worker.js')
			.then((reg) => reg.pushManager.getSubscription())
			.then((sub) => {
				pushEnabled = Boolean(sub);
			})
			.catch(() => {});
	});

	async function toggleAlarm() {
		if (!current || busyCmd) return;
		const nextOut = current.out ? 0 : 1;
		banner = null;

		if (activeWs && activeWs.readyState === WebSocket.OPEN) {
			activeWs.send(JSON.stringify({ t: 'cmd', out: nextOut }));
			return;
		}

		busyCmd = true;
		try {
			const res = await fetch('/api/command', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ deviceId: current.id, out: nextOut })
			});
			const body = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) {
				banner = { kind: 'err', text: body.error ?? 'No se pudo enviar el comando.' };
			}
		} finally {
			busyCmd = false;
		}
	}

	async function triggerOta() {
		if (!current || busyOta) return;
		busyOta = true;
		banner = null;
		try {
			const res = await fetch('/api/ota', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ deviceId: current.id })
			});
			const body = (await res.json().catch(() => ({}))) as { pushed?: boolean; error?: string };
			if (!res.ok) {
				banner = { kind: 'err', text: body.error ?? 'Error al iniciar actualización.' };
			} else {
				banner = {
					kind: 'ok',
					text: body.pushed
						? 'Actualización enviada al ESP32. Se reiniciará al terminar.'
						: 'Actualización registrada; se aplicará cuando el ESP32 reconecte.'
				};
			}
		} finally {
			busyOta = false;
		}
	}

	function urlBase64ToUint8Array(base64String: string): Uint8Array {
		const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
		const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
		const rawData = atob(base64);
		return Uint8Array.from(rawData, (char) => char.charCodeAt(0));
	}

	async function togglePush() {
		if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
			banner = { kind: 'err', text: 'Este navegador no soporta notificaciones Web Push.' };
			return;
		}
		if (!data.vapidPublicKey) {
			banner = { kind: 'err', text: 'Falta configurar VAPID_PUBLIC_KEY en Cloudflare.' };
			return;
		}

		pushBusy = true;
		banner = null;
		try {
			const reg = await navigator.serviceWorker.ready;
			const existing = await reg.pushManager.getSubscription();
			if (existing) {
				await fetch('/api/push', {
					method: 'DELETE',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ endpoint: existing.endpoint })
				});
				await existing.unsubscribe();
				pushEnabled = false;
				banner = { kind: 'ok', text: 'Notificaciones desactivadas en este celular.' };
				return;
			}

			const perm = await Notification.requestPermission();
			if (perm !== 'granted') {
				banner = { kind: 'err', text: 'Permiso de notificaciones denegado.' };
				return;
			}

			const sub = await reg.pushManager.subscribe({
				userVisibleOnly: true,
				applicationServerKey: urlBase64ToUint8Array(data.vapidPublicKey) as BufferSource
			});
			const res = await fetch('/api/push', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(sub.toJSON())
			});
			if (!res.ok) {
				banner = { kind: 'err', text: 'No se pudo guardar la suscripción push.' };
				return;
			}
			pushEnabled = true;
			banner = { kind: 'ok', text: 'Alertas activadas en este dispositivo.' };
		} finally {
			pushBusy = false;
		}
	}

	function srcLabel(src: string | null): string {
		if (src === 'btn') return 'Botón físico G23';
		if (src === 'cmd') return 'Control remoto PWA';
		if (src === 'boot') return 'Arranque ESP32';
		return src ?? '—';
	}

	function formatTime(ts: number | null): string {
		if (!ts) return 'Sin registros';
		return new Date(ts).toLocaleString('es-ES', {
			dateStyle: 'short',
			timeStyle: 'medium'
		});
	}
</script>

<div class="mx-auto flex min-h-dvh w-full max-w-2xl flex-col px-4 py-6 sm:px-6">
	<header class="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
		<div class="flex items-center gap-3">
			<img src="/icon.svg" alt="" class="h-9 w-9 rounded-lg" />
			<div>
				<h1 class="text-lg font-semibold tracking-tight text-white">RedVec Control</h1>
				<p class="text-xs text-slate-400">{data.user?.email ?? ''}</p>
			</div>
		</div>

		<nav class="flex items-center gap-2" aria-label="Acciones de cuenta">
			<a
				href="/claim"
				class="inline-flex min-h-11 items-center rounded-xl border border-slate-700 bg-[#111826] px-3.5 text-sm font-medium text-slate-200 hover:border-slate-600 hover:text-white"
			>
				+ Vincular
			</a>
			<form method="POST" action="/logout">
				<button
					type="submit"
					class="min-h-11 rounded-xl border border-slate-800 px-3.5 text-sm text-slate-400 hover:border-slate-700 hover:text-white"
				>
					Salir
				</button>
			</form>
		</nav>
	</header>

	{#if banner}
		<p
			role={banner.kind === 'err' ? 'alert' : 'status'}
			aria-live="polite"
			class="mb-4 rounded-xl border px-4 py-3 text-sm {banner.kind === 'err'
				? 'border-red-500/40 bg-red-500/10 text-red-200'
				: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'}"
		>
			{banner.text}
		</p>
	{/if}

	<main class="flex-1 space-y-5">
		{#if !current}
			<section class="rounded-2xl border border-slate-800 bg-[#111826] p-6 text-center">
				<h2 class="mb-2 text-lg font-semibold text-white">No tienes alarmas vinculadas</h2>
				<p class="mb-5 text-sm text-slate-400">
					Conecta tu ESP32 al WiFi desde su red temporal <strong class="text-slate-200">RedVec-XXXX</strong> y luego regístralo aquí.
				</p>
				<a
					href="/claim"
					class="inline-flex min-h-12 items-center rounded-xl bg-red-600 px-5 font-semibold text-white hover:bg-red-500"
				>
					Vincular mi primer ESP32
				</a>
			</section>
		{:else}
			{#if devices.length > 1}
				<div>
					<label for="device-select" class="mb-1.5 block text-xs font-medium tracking-wider text-slate-400 uppercase">
						Dispositivo
					</label>
					<select
						id="device-select"
						bind:value={selectedId}
						class="min-h-12 w-full rounded-xl border border-slate-700 bg-[#111826] px-3.5 text-white"
					>
						{#each devices as dev (dev.id)}
							<option value={dev.id}>{dev.name} ({dev.id})</option>
						{/each}
					</select>
				</div>
			{/if}

			<section
				aria-live="polite"
				class="rounded-2xl border p-6 transition-colors {current.out
					? 'border-red-500/60 bg-gradient-to-b from-red-950/50 to-[#111826]'
					: 'border-slate-800 bg-[#111826]'}"
			>
				<div class="mb-5 flex flex-wrap items-center justify-between gap-2">
					<div>
						<p class="text-sm font-medium text-slate-400">{current.name}</p>
						<p class="font-mono text-xs text-slate-500">{current.id}</p>
					</div>

					<div class="flex items-center gap-2 text-xs font-medium">
						<span
							class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 {current.online
								? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
								: 'border-slate-700 bg-slate-800/70 text-slate-400'}"
						>
							<span
								class="h-2 w-2 rounded-full {current.online ? 'bg-emerald-400' : 'bg-slate-500'}"
								aria-hidden="true"
							></span>
							{current.online ? 'ESP32 en línea' : 'ESP32 desconectado'}
						</span>
						{#if wsConnected}
							<span class="rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-sky-300">
								Tiempo real
							</span>
						{/if}
					</div>
				</div>

				<div class="mb-6 flex items-baseline justify-between gap-4 border-y border-slate-800/70 py-5">
					<div>
						<p class="text-xs tracking-wider text-slate-400 uppercase">Estado salida G18</p>
						<p class="mt-1 text-3xl font-bold tracking-tight {current.out ? 'text-red-400' : 'text-emerald-400'}">
							{current.out ? 'ALARMA ACTIVA' : 'DESARMADA'}
						</p>
					</div>
					<div class="text-right text-xs text-slate-400">
						<p>Último origen: <span class="text-slate-200">{srcLabel(current.lastSrc)}</span></p>
						<p class="mt-0.5">{formatTime(current.lastEventAt)}</p>
					</div>
				</div>

				<button
					type="button"
					disabled={!current.online || busyCmd}
					onclick={toggleAlarm}
					class="min-h-14 w-full rounded-xl px-5 text-base font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 {current.out
						? 'bg-slate-100 text-slate-950 hover:bg-white'
						: 'bg-red-600 text-white hover:bg-red-500'}"
				>
					{#if !current.online}
						ESP32 sin conexión
					{:else if current.out}
						Desactivar alarma
					{:else}
						Activar alarma
					{/if}
				</button>
			</section>

			<div class="grid gap-4 sm:grid-cols-2">
				<section class="rounded-2xl border border-slate-800 bg-[#111826] p-5">
					<h2 class="text-sm font-semibold text-white">Alertas en este celular</h2>
					<p class="mt-1 text-xs leading-relaxed text-slate-400">
						Recibe notificaciones push al instante si cambian físicamente el botón G23.
					</p>
					<button
						type="button"
						disabled={pushBusy}
						onclick={togglePush}
						class="mt-4 min-h-11 w-full rounded-xl border px-4 text-sm font-medium transition {pushEnabled
							? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
							: 'border-slate-700 bg-[#0b0f17] text-slate-200 hover:border-slate-500'}"
					>
						{pushBusy
							? 'Configurando…'
							: pushEnabled
								? 'Notificaciones activas (desactivar)'
								: 'Activar notificaciones'}
					</button>
				</section>

				<section class="rounded-2xl border border-slate-800 bg-[#111826] p-5">
					<h2 class="text-sm font-semibold text-white">Firmware OTA</h2>
					<p class="mt-1 text-xs text-slate-400">
						Versión actual:
						<span class="font-mono text-slate-200">{current.fw ? `v${current.fw}` : 'desconocida'}</span>
					</p>
					{#if availableOta}
						<p class="mt-1 text-xs text-amber-300">
							Nueva versión disponible: <span class="font-mono">v{availableOta.version}</span>
						</p>
						<button
							type="button"
							disabled={busyOta}
							onclick={triggerOta}
							class="mt-3 min-h-11 w-full rounded-xl bg-amber-500 px-4 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
						>
							{busyOta ? 'Enviando OTA…' : `Actualizar a v${availableOta.version}`}
						</button>
					{:else}
						<p class="mt-3 text-xs text-slate-500">Al día con el último release publicado.</p>
					{/if}
				</section>
			</div>

			<section class="rounded-2xl border border-slate-800 bg-[#111826] p-5">
				<h2 class="mb-3 text-sm font-semibold text-white">Historial reciente</h2>
				{#if current.events.length === 0}
					<p class="text-sm text-slate-500">Aún no hay eventos registrados.</p>
				{:else}
					<ul class="divide-y divide-slate-800/80 text-sm">
						{#each current.events as ev (ev.id)}
							<li class="flex items-center justify-between gap-3 py-2.5">
								<div class="flex items-center gap-2.5">
									<span
										class="h-2.5 w-2.5 rounded-full {ev.out ? 'bg-red-500' : 'bg-emerald-500'}"
										aria-hidden="true"
									></span>
									<span class="font-medium text-slate-200">{ev.out ? 'Activada' : 'Desarmada'}</span>
									<span class="text-xs text-slate-400">· {srcLabel(ev.src)}</span>
								</div>
								<span class="font-mono text-xs text-slate-500">{formatTime(ev.createdAt)}</span>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{/if}
	</main>
</div>
