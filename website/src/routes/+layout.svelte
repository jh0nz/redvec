<script lang="ts">
	import './layout.css';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
</script>

<svelte:head>
	<link rel="icon" href="/icon.svg" type="image/svg+xml" />
	<link rel="apple-touch-icon" href="/icon.svg" />
	<title>RedVec Alarma</title>
</svelte:head>

<div class="min-h-dvh bg-[#0b0f17] text-slate-100">
	{@render children()}
</div>
