import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { clearSessionCookie } from '#lib/server/api.ts';

export const POST: RequestHandler = async (event) => {
	clearSessionCookie(event);
	redirect(303, '/login');
};
