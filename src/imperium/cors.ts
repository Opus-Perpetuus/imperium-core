function canonical_http_origin(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed || trimmed === '*') return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		return url.origin;
	} catch {
		return null;
	}
}

export function cors_allowlist(): Set<string> {
	const raw = process.env.ORIGIN ?? '';
	const allowed = new Set<string>();
	for (const part of raw.split(',')) {
		const origin = canonical_http_origin(part);
		if (origin) allowed.add(origin);
	}
	return allowed;
}

export function add_cors(req: Request, res: Response | null): Response | null {
	if (!res) return null;
	const origin = req.headers.get('origin');
	if (!origin) return res;
	const canonical = canonical_http_origin(origin);
	if (!canonical || !cors_allowlist().has(canonical)) return res;
	const headers = new Headers(res.headers);
	headers.set('access-control-allow-origin', origin);
	headers.set('access-control-allow-credentials', 'true');
	headers.set(
		'access-control-allow-headers',
		req.headers.get('access-control-request-headers') ??
			'content-type,authorization,x-user-pin-token,x-imperium-client',
	);
	headers.set('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS');
	const vary = headers.get('vary');
	if (!vary) headers.set('vary', 'Origin');
	else if (!vary.split(',').some((part) => part.trim().toLowerCase() === 'origin')) {
		headers.set('vary', `${vary}, Origin`);
	}
	return new Response(res.body, { status: res.status, headers });
}
