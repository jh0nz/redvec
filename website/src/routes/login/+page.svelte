<script lang="ts">
	import { enhance } from '$app/forms';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let mode = $state<'login' | 'register'>('login');
	let showPassword = $state(false);
	let submitting = $state(false);

	$effect(() => {
		if (form?.mode === 'register') mode = 'register';
	});
</script>

<main class="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center px-5 py-10">
	<div class="mb-8 flex items-center gap-3">
		<img src="/icon.svg" alt="" class="h-10 w-10 rounded-xl" />
		<div>
			<p class="text-xs font-semibold tracking-[0.2em] text-red-400 uppercase">RedVec</p>
			<h1 class="text-2xl font-semibold tracking-tight text-white">
				{mode === 'login' ? 'Iniciar sesión' : 'Crear cuenta'}
			</h1>
		</div>
	</div>

	<section class="rounded-2xl border border-slate-800 bg-[#111826] p-6 shadow-xl">
		<div class="mb-6 grid grid-cols-2 rounded-xl bg-[#0b0f17] p-1" role="tablist" aria-label="Modo de acceso">
			<button
				type="button"
				role="tab"
				aria-selected={mode === 'login'}
				onclick={() => (mode = 'login')}
				class="min-h-11 rounded-lg text-sm font-medium transition {mode === 'login'
					? 'bg-slate-800 text-white'
					: 'text-slate-400 hover:text-slate-200'}"
			>
				Entrar
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={mode === 'register'}
				onclick={() => (mode = 'register')}
				class="min-h-11 rounded-lg text-sm font-medium transition {mode === 'register'
					? 'bg-slate-800 text-white'
					: 'text-slate-400 hover:text-slate-200'}"
			>
				Registrarse
			</button>
		</div>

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
			action={mode === 'login' ? '?/login' : '?/register'}
			use:enhance={() => {
				submitting = true;
				return async ({ update }) => {
					submitting = false;
					await update();
				};
			}}
			class="space-y-4"
		>
			<input type="hidden" name="next" value={data.next} />

			<div>
				<label for="email" class="mb-1.5 block text-sm font-medium text-slate-300">
					Correo electrónico
				</label>
				<input
					id="email"
					name="email"
					type="email"
					required
					autocomplete="username"
					value={form?.email ?? ''}
					placeholder="tu@correo.com"
					class="min-h-12 w-full rounded-xl border border-slate-700 bg-[#0b0f17] px-3.5 text-white placeholder:text-slate-500"
				/>
			</div>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<label for="password" class="text-sm font-medium text-slate-300">Contraseña</label>
					<button
						type="button"
						aria-pressed={showPassword}
						onclick={() => (showPassword = !showPassword)}
						class="min-h-8 rounded-md px-2 text-xs font-medium text-slate-400 hover:text-white"
					>
						{showPassword ? 'Ocultar' : 'Mostrar'}
					</button>
				</div>
				<input
					id="password"
					name="password"
					type={showPassword ? 'text' : 'password'}
					required
					minlength={8}
					autocomplete={mode === 'login' ? 'current-password' : 'new-password'}
					placeholder="Mínimo 8 caracteres"
					class="min-h-12 w-full rounded-xl border border-slate-700 bg-[#0b0f17] px-3.5 text-white placeholder:text-slate-500"
				/>
			</div>

			<button
				type="submit"
				disabled={submitting}
				class="mt-2 min-h-12 w-full rounded-xl bg-red-600 px-4 font-semibold text-white transition hover:bg-red-500 disabled:opacity-60"
			>
				{#if submitting}
					Procesando…
				{:else}
					{mode === 'login' ? 'Entrar a mi alarma' : 'Crear cuenta'}
				{/if}
			</button>
		</form>
	</section>
</main>
