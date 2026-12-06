declare global {
	namespace App {
		interface Locals {
			token: string | null;
		}
		interface Platform {
			env: Cloudflare.Env;
		}
	}
}

export {};
