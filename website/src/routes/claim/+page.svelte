<script lang="ts">
	import { enhance } from '$app/forms';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
	let submitting = $state(false);
</script>

<main class="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center px-5 py-10">
	<header class="mb-6 flex items-center justify-between">
		<h1 class="text-2xl font-semibold tracking-tight text-white">Vincular alarma</h1>
		<a
			href="/"
			class="inline-flex min-h-11 items-center rounded-xl border border-slate-800 px-3.5 text-sm text-slate-300 hover:border-slate-700 hover:text-white"
		>
			Volver
		</a>
	</header>

	<section class="rounded-2xl border border-slate-800 bg-[#111826] p-6 shadow-xl">
		<p class="mb-5 text-sm leading-relaxed text-slate-400">
			Conéctate primero al WiFi temporal <strong class="text-slate-200">RedVec-XXXX</strong> desde tu celular, configura tu router en
			<span class="font-mono text-slate-200">192.168.4.1</span> y copia el ID y código de vinculación que aparecen ahí.
		</p>

		{#if form?.error}
			<p
				role="alert"
				class="mb-4 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
			>
				{form.error}
			</p>
		{/if}

		<form
			method="POST"
			use:enhance={() => {
				submitting = true;
				return async ({ update }) => {
					submitting = false;
					await update();
				};
			}}
			class="space-y-4"
		>
			<div>
				<label for="deviceId" class="mb-1.5 block text-sm font-medium text-slate-300">
					ID del dispositivo
				</label>
				<input
					id="deviceId"
					name="deviceId"
					type="text"
					required
					value={form?.deviceId ?? data.deviceId}
					placeholder="rv-a1b2c3d4e5f6"
					class="min-h-12 w-full rounded-xl border border-slate-700 bg-[#0b0f17] px-3.5 font-mono text-white placeholder:text-slate-500"
				/>
			</div>

			<div>
				<label for="claimCode" class="mb-1.5 block text-sm font-medium text-slate-300">
					Código de vinculación
				</label>
				<input
					id="claimCode"
					name="claimCode"
					type="text"
					required
					autocapitalize="characters"
					value={form?.claimCode ?? data.claimCode}
					placeholder="A1B2C3"
					class="min-h-12 w-full rounded-xl border border-slate-700 bg-[#0b0f17] px-3.5 font-mono uppercase tracking-widest text-white placeholder:text-slate-500"
				/>
			</div>

			<div>
				<label for="name" class="mb-1.5 block text-sm font-medium text-slate-300">
					Nombre (opcional)
				</label>
				<input
					id="name"
					name="name"
					type="text"
					value={form?.name ?? ''}
					placeholder="Alarma Entrada"
					class="min-h-12 w-full rounded-xl border border-slate-700 bg-[#0b0f17] px-3.5 text-white placeholder:text-slate-500"
				/>
			</div>

			<button
				type="submit"
				disabled={submitting}
				class="mt-2 min-h-12 w-full rounded-xl bg-red-600 px-4 font-semibold text-white transition hover:bg-red-500 disabled:opacity-60"
			>
				{submitting ? 'Vinculando…' : 'Vincular a mi cuenta'}
			</button>
		</form>
	</section>
</main>
