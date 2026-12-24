const RANGE_FILTER_TIMEZONE = process.env.APP_TIMEZONE || 'America/Mexico_City';

export function range_bound(raw: string, op: 'gte' | 'lte') {
	const text = raw.trim();
	if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
		return zoned_day_bound(text, op === 'lte', RANGE_FILTER_TIMEZONE).toISOString();
	}
	const parsed = new Date(text);
	return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

export function zoned_day_bound(date_only: string, end_of_day: boolean, tz: string) {
	const [year, month, day] = date_only.split('-').map(Number);
	const hour = end_of_day ? 23 : 0;
	const minute = end_of_day ? 59 : 0;
	const second = end_of_day ? 59 : 0;
	const ms = end_of_day ? 999 : 0;
	return local_wall_time_to_utc(year!, month!, day!, hour, minute, second, ms, tz);
}

function local_wall_time_to_utc(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	second: number,
	ms: number,
	tz: string,
) {
	let utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
	for (let i = 0; i < 2; i++) {
		const offset = tz_offset_ms(new Date(utc), tz);
		utc = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offset;
	}
	return new Date(utc);
}

function tz_offset_ms(date: Date, tz: string) {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone: tz,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(date);
	const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
	// formatToParts no trae milisegundos: sin ellos el fin del día (…59.999)
	// cae un segundo dentro del día siguiente.
	const wall = Date.UTC(
		get('year'),
		get('month') - 1,
		get('day'),
		get('hour'),
		get('minute'),
		get('second'),
		date.getUTCMilliseconds(),
	);
	return wall - date.getTime();
}

/** Día local → instantes UTC de inicio y fin. */
export function local_range_bounds(from_day: string, to_day: string): { start: string; end: string } {
	const start_day = from_day.trim();
	const end_day = to_day.trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(start_day) || !/^\d{4}-\d{2}-\d{2}$/.test(end_day)) {
		throw new Error('La fecha debe ser AAAA-MM-DD.');
	}
	const start = range_bound(start_day <= end_day ? start_day : end_day, 'gte');
	const end = range_bound(start_day <= end_day ? end_day : start_day, 'lte');
	return { start, end };
}

export function calendar_day(now = new Date(), tz = RANGE_FILTER_TIMEZONE): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: tz,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(now);
}
