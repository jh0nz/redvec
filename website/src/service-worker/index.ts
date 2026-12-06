import { self } from '$app/service-worker';
import { immutable, assets } from '$app/manifest';
import { version } from '$app/env';

const CACHE = `redvec-${version}`;
const ASSETS = [...immutable, ...assets].map((item) => item.path);

self.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(ASSETS))
			.then(() => self.skipWaiting())
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
			.then(() => self.clients.claim())
	);
});

self.addEventListener('fetch', (event) => {
	if (event.request.method !== 'GET') return;
	const url = new URL(event.request.url);
	if (url.origin !== self.location.origin) return;

	if (ASSETS.includes(url.pathname)) {
		event.respondWith(
			caches.match(event.request).then((cached) => cached ?? fetch(event.request))
		);
	}
});

self.addEventListener('push', (event) => {
	let data: { title?: string; body?: string; url?: string } = {};
	try {
		data = event.data ? (event.data.json() as typeof data) : {};
	} catch {
		data = { body: event.data?.text() ?? 'Cambio de estado en tu alarma RedVec' };
	}

	const title = data.title ?? 'RedVec Alarma';
	const options: NotificationOptions = {
		body: data.body ?? 'Se detectó un evento en tu dispositivo.',
		icon: '/icon.svg',
		badge: '/icon.svg',
		data: { url: data.url ?? '/' }
	};

	event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const targetUrl = String((event.notification.data as { url?: string } | undefined)?.url ?? '/');

	event.waitUntil(
		self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
			for (const client of clients) {
				if ('focus' in client) {
					void client.navigate(targetUrl);
					return client.focus();
				}
			}
			return self.clients.openWindow(targetUrl);
		})
	);
});
