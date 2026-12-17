import { DATA_TYPES, type DataType, type DataTypeInfo } from "./data-types";
import { refreshGoogleToken, type Props } from "./utils";

const HOST = "https://health.googleapis.com";
const typeUrl = (dataType: string) => {
	const info: DataTypeInfo | undefined = DATA_TYPES[dataType as DataType];
	return `${HOST}/${info?.beta ? "v4beta" : "v4"}/users/me/dataTypes/${dataType}/dataPoints`;
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------- errors ----------

export class HealthApiError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

// ---------- token handling ----------

/**
 * Returns a valid Google access token. The token inside props expires after an
 * hour, so later calls use the refresh token and cache the result in KV.
 */
export async function getGoogleAccessToken(env: Env, props: Props, forceRefresh = false) {
	const now = Date.now();
	if (!forceRefresh && props.accessToken && props.accessTokenExpiresAt - 60_000 > now) {
		return props.accessToken;
	}
	const cacheKey = `gtoken:${props.userId}`;
	if (!forceRefresh) {
		const cached = await env.OAUTH_KV.get<{ t: string; exp: number }>(cacheKey, "json");
		if (cached && cached.exp - 60_000 > now) return cached.t;
	}
	if (!props.refreshToken) {
		throw new HealthApiError(
			401,
			"Google access token expired and no refresh token is stored. Reconnect the MCP server to sign in again.",
		);
	}
	const fresh = await refreshGoogleToken(env, props.refreshToken);
	const exp = now + fresh.expires_in * 1000;
	// KV TTL minimum is 60s.
	await env.OAUTH_KV.put(cacheKey, JSON.stringify({ t: fresh.access_token, exp }), {
		expirationTtl: Math.max(60, fresh.expires_in - 120),
	});
	return fresh.access_token;
}

// ---------- HTTP ----------

export class HealthClient {
	constructor(
		private env: Env,
		private props: Props,
	) {}

	private async send(url: string, init: RequestInit = {}, retried = false): Promise<Response> {
		const token = await getGoogleAccessToken(this.env, this.props, retried);
		const resp = await fetch(url, {
			...init,
			headers: {
				...(init.headers ?? {}),
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
		});
		if (resp.status === 401 && !retried) return this.send(url, init, true);
		if (!resp.ok) {
			const text = await resp.text();
			let msg = text;
			try {
				const j = JSON.parse(text);
				msg = j.error?.message ?? text;
				const reasons = j.error?.details
					?.map((d: any) => d.metadata?.detailedReasons ?? d.reason)
					.filter(Boolean);
				if (reasons?.length) msg += ` (${reasons.join("; ")})`;
			} catch {}
			throw new HealthApiError(resp.status, `Google Health API ${resp.status}: ${msg}`);
		}
		return resp;
	}

	private async request(url: string, init?: RequestInit): Promise<any> {
		return (await this.send(url, init)).json();
	}

	/** GET /v4/users/me/<path> */
	getUser(path: string): Promise<any> {
		return this.request(`${HOST}/v4/users/me/${path}`);
	}

	/** Raw TCX file (XML) for one exercise. Needs activity_and_fitness + location. */
	async exerciseTcx(id: string): Promise<string> {
		return (await this.send(`${typeUrl("exercise")}/${id}:exportExerciseTcx?alt=media`)).text();
	}

	/**
	 * GET .../dataPoints with a filter. Pages can hold fewer records than pageSize,
	 * so follow nextPageToken until `want` records are in hand or none are left.
	 */
	async list(dataType: string, filter: string, pageSize: number, want = Infinity): Promise<any[]> {
		const out: any[] = [];
		let pageToken: string | undefined;
		for (let i = 0; i < 20 && out.length < want; i++) {
			const u = new URL(typeUrl(dataType));
			u.searchParams.set("filter", filter);
			u.searchParams.set("pageSize", String(pageSize));
			if (pageToken) u.searchParams.set("pageToken", pageToken);
			const j = await this.request(u.href);
			out.push(...(j.dataPoints ?? []));
			pageToken = j.nextPageToken;
			if (!pageToken) break;
		}
		return out;
	}

	/** POST .../dataPoints:dailyRollUp over [start, endExclusive) civil dates. */
	async dailyRollUp(dataType: string, start: string, endExclusive: string, pageSize: number): Promise<any[]> {
		const out: any[] = [];
		let pageToken: string | undefined;
		for (let i = 0; i < 10; i++) {
			const body: any = {
				range: { start: civil(start), end: civil(endExclusive) },
				windowSizeDays: 1,
				pageSize,
			};
			if (pageToken) body.pageToken = pageToken;
			const j = await this.request(`${typeUrl(dataType)}:dailyRollUp`, {
				method: "POST",
				body: JSON.stringify(body),
			});
			out.push(...(j.rollupDataPoints ?? []));
			pageToken = j.nextPageToken;
			if (!pageToken) break;
		}
		return out;
	}
}

// ---------- date helpers ----------

function civil(date: string) {
	const [year, month, day] = date.split("-").map(Number);
	return { date: { year, month, day }, time: { hours: 0, minutes: 0, seconds: 0 } };
}

export function validateDate(d: string, name: string) {
	if (!DATE_RE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
		throw new HealthApiError(400, `${name} must be YYYY-MM-DD, got "${d}"`);
	}
}

export function addDays(d: string, n: number): string {
	const t = new Date(`${d}T00:00:00Z`);
	t.setUTCDate(t.getUTCDate() + n);
	return t.toISOString().slice(0, 10);
}

/** Validates a start/end pair (end inclusive) and returns the exclusive end. */
export function checkRange(start: string, end: string, maxDays: number): string {
	validateDate(start, "start_date");
	validateDate(end, "end_date");
	if (end < start) throw new HealthApiError(400, "end_date must be on or after start_date");
	const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
	if (days > maxDays) {
		throw new HealthApiError(400, `Range is ${days} days; max for this tool is ${maxDays}.`);
	}
	return addDays(end, 1);
}

/** Formats a Google Date / CivilDateTime object or string as YYYY-MM-DD[THH:MM]. */
function fmtCivil(v: any, withTime = true): string | undefined {
	if (!v) return undefined;
	if (typeof v === "string") return withTime ? v.slice(0, 16) : v.slice(0, 10);
	const d = v.date ?? v;
	if (d.year == null) return undefined;
	const ds = `${d.year}-${pad(d.month)}-${pad(d.day)}`;
	if (!withTime || !v.time) return ds;
	return `${ds}T${pad(v.time.hours ?? 0)}:${pad(v.time.minutes ?? 0)}`;
}
const pad = (n: number | undefined) => String(n ?? 0).padStart(2, "0");

/**
 * Local YYYY-MM-DDTHH:MM for one end of an interval. Google omits civil times on some
 * types (sleep, exercise), so fall back to the physical time plus its UTC offset.
 */
function localTime(iv: any, end: "start" | "end"): string | undefined {
	const civilTime = fmtCivil(iv?.[end === "start" ? "civilStartTime" : "civilEndTime"]);
	if (civilTime) return civilTime;
	const t = Date.parse(iv?.[`${end}Time`]);
	if (Number.isNaN(t)) return undefined;
	const offset = Number.parseFloat(iv[`${end}UtcOffset`] ?? "0"); // e.g. "19800s"
	return new Date(t + offset * 1000).toISOString().slice(0, 16);
}

// ---------- compaction ----------

/** Drop noise, turn int64 strings into numbers, round floats. */
function compact(v: any): any {
	if (Array.isArray(v)) return v.map(compact);
	if (v && typeof v === "object") {
		const o: any = {};
		for (const [k, val] of Object.entries(v)) {
			if (k === "name" || k === "dataSource" || k === "dataPointName") continue;
			const c = compact(val);
			if (c === undefined || c === null || (typeof c === "object" && !Array.isArray(c) && !Object.keys(c).length))
				continue;
			o[k] = c;
		}
		return o;
	}
	if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return round(Number(v));
	if (typeof v === "number") return round(v);
	return v;
}
const round = (n: number) => Math.round(n * 100) / 100;

/** For a daily-type point: { date, ...value fields } */
function dailyPoint(p: any, field: string) {
	const val = { ...(p[field] ?? {}) };
	const date = fmtCivil(val.date, false);
	delete val.date;
	return { date, ...compact(val) };
}

function sleepPoint(p: any) {
	const s = p.sleep ?? {};
	const sum = s.summary ?? {};
	const stages: Record<string, number> = {};
	for (const st of sum.stagesSummary ?? []) {
		stages[String(st.type).toLowerCase()] = Number(st.minutes ?? 0);
	}
	return compact({
		wake_date: localTime(s.interval, "end")?.slice(0, 10),
		start: localTime(s.interval, "start"),
		end: localTime(s.interval, "end"),
		main: s.metadata?.mainSleep,
		nap: s.metadata?.nap || undefined,
		type: s.type,
		in_bed_min: sum.minutesInSleepPeriod,
		asleep_min: sum.minutesAsleep,
		awake_min: sum.minutesAwake,
		to_fall_asleep_min: sum.minutesToFallAsleep,
		stages_min: stages,
	});
}

// ---------- queries ----------

const dateFilter = (f: string, start: string, endEx: string) =>
	`${f}.date >= "${start}" AND ${f}.date < "${endEx}"`;

export async function getSleep(c: HealthClient, start: string, end: string) {
	const endEx = checkRange(start, end, 90);
	// Sleep can only be filtered on end time: sessions that end (wake up) within the range.
	const pts = await c.list(
		"sleep",
		`sleep.interval.civil_end_time >= "${start}" AND sleep.interval.civil_end_time < "${endEx}"`,
		25,
	);
	return pts.map(sleepPoint).sort((a: any, b: any) => (a.start < b.start ? -1 : 1));
}

export async function getHrv(c: HealthClient, start: string, end: string) {
	const endEx = checkRange(start, end, 90);
	const pts = await c.list("daily-heart-rate-variability", dateFilter("daily_heart_rate_variability", start, endEx), 100);
	return pts
		.map((p) => {
			const d = dailyPoint(p, "dailyHeartRateVariability");
			return compact({
				date: d.date,
				avg_rmssd_ms: d.averageHeartRateVariabilityMilliseconds,
				deep_sleep_rmssd_ms: d.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds,
				non_rem_hr_bpm: d.nonRemHeartRateBeatsPerMinute,
				entropy: d.entropy,
			});
		})
		.sort(byDate);
}

export async function getRestingHr(c: HealthClient, start: string, end: string) {
	const endEx = checkRange(start, end, 90);
	const pts = await c.list("daily-resting-heart-rate", dateFilter("daily_resting_heart_rate", start, endEx), 100);
	return pts
		.map((p) => {
			const d = dailyPoint(p, "dailyRestingHeartRate");
			return compact({
				date: d.date,
				bpm: d.beatsPerMinute,
				method: d.dailyRestingHeartRateMetadata?.calculationMethod,
			});
		})
		.sort(byDate);
}

/** Daily min/avg/max heart rate via dailyRollUp (API limit: 14 days). */
export async function getHeartRate(c: HealthClient, start: string, end: string) {
	const endEx = checkRange(start, end, 14);
	const pts = await c.dailyRollUp("heart-rate", start, endEx, 14);
	return pts.map(rollupPoint).sort(byDate);
}

export async function getDailySummary(c: HealthClient, date: string) {
	validateDate(date, "date");
	const next = addDays(date, 1);
	const jobs = {
		sleep: () => getSleep(c, date, date),
		hrv: async () => (await getHrv(c, date, date))[0] ?? null,
		resting_hr: async () => (await getRestingHr(c, date, date))[0] ?? null,
		heart_rate: async () => (await getHeartRate(c, date, date))[0] ?? null,
		spo2: async () => {
			const p = (await c.list("daily-oxygen-saturation", dateFilter("daily_oxygen_saturation", date, next), 10))[0];
			return p ? dailyPoint(p, "dailyOxygenSaturation") : null;
		},
		respiratory_rate: async () => {
			const p = (await c.list("daily-respiratory-rate", dateFilter("daily_respiratory_rate", date, next), 10))[0];
			return p ? dailyPoint(p, "dailyRespiratoryRate") : null;
		},
		steps: async () => (await c.dailyRollUp("steps", date, next, 1)).map(rollupPoint)[0] ?? null,
		distance: async () => (await c.dailyRollUp("distance", date, next, 1)).map(rollupPoint)[0] ?? null,
		calories: async () => (await c.dailyRollUp("total-calories", date, next, 1)).map(rollupPoint)[0] ?? null,
		active_zone_minutes: async () =>
			(await c.dailyRollUp("active-zone-minutes", date, next, 1)).map(rollupPoint)[0] ?? null,
	};
	const entries = Object.entries(jobs);
	const results = await Promise.allSettled(entries.map(([, fn]) => fn()));
	const out: Record<string, unknown> = { date };
	const errors: Record<string, string> = {};
	results.forEach((r, i) => {
		const key = entries[i][0];
		if (r.status === "fulfilled") {
			const v: any = r.value;
			if (v && typeof v === "object" && !Array.isArray(v)) delete v.date;
			out[key] = v;
		} else errors[key] = String((r.reason as Error)?.message ?? r.reason);
	});
	if (Object.keys(errors).length) out.errors = errors;
	return out;
}

// ---------- generic access ----------

const DROP = new Set([
	"name",
	"dataSource",
	"dataPointName",
	"medicalDeviceInfo",
	"createTime",
	"updateTime",
	// Raw signal data: thousands of values per record.
	"waveformSamples",
	"heartBeats",
]);

/** Collapse Google's verbose time objects to local-time strings and drop noise. */
function tidy(v: any): any {
	if (Array.isArray(v)) return v.map(tidy);
	if (!v || typeof v !== "object") return v;
	if (v.year != null && v.month != null) return fmtCivil(v, false);
	const o: any = {};
	if (v.startTime || v.civilStartTime) {
		o.start = localTime(v, "start");
		o.end = localTime(v, "end");
	}
	for (const [k, val] of Object.entries<any>(v)) {
		if (DROP.has(k) || /^(start|end|civilStart|civilEnd)Time$|^(start|end)UtcOffset$/.test(k)) continue;
		if (k === "interval") Object.assign(o, tidy(val));
		else if (k === "sampleTime") o.time = fmtCivil(val.civilTime) ?? val.physicalTime;
		else o[k] = tidy(val);
	}
	return o;
}

function pointsFilter(type: DataType, kind: DataTypeInfo["kind"], start: string, endEx: string) {
	const f = type.replaceAll("-", "_");
	const between = (field: string) => `${field} >= "${start}" AND ${field} < "${endEx}"`;
	switch (kind) {
		case "daily":
			return between(`${f}.date`);
		case "sample":
			return between(`${f}.sample_time.civil_time`);
		case "sleep":
			return between(`${f}.interval.civil_end_time`);
		case "ecg":
			// ECG only supports `start_time >=` in physical time. Start a day early to cover
			// every UTC offset; getHealthData then trims by local date.
			return `${f}.interval.start_time >= "${addDays(start, -1)}T00:00:00Z"`;
		default:
			return between(`${f}.interval.civil_start_time`);
	}
}

// Google caps the dailyRollUp range at 14 days for these types, 90 for the rest.
const SHORT_ROLLUP = new Set<DataType>([
	"calories-in-heart-rate-zone",
	"heart-rate",
	"active-minutes",
	"total-calories",
]);

export async function getHealthData(
	c: HealthClient,
	type: DataType,
	start: string,
	end: string,
	mode: "daily" | "points" | undefined,
	limit: number,
) {
	const info: DataTypeInfo = DATA_TYPES[type];
	const m = mode ?? (info.daily ? "daily" : "points");
	if (!info[m]) {
		throw new HealthApiError(400, `${type} does not support mode "${m}"; use "${m === "daily" ? "points" : "daily"}".`);
	}
	if (m === "daily") {
		const max = SHORT_ROLLUP.has(type) ? 14 : 90;
		const pts = await c.dailyRollUp(type, start, checkRange(start, end, max), max);
		return { data_type: type, mode: m, data: pts.map(rollupPoint).sort(byDate) };
	}

	const endEx = checkRange(start, end, 90);
	const pageMax = type === "sleep" || type === "exercise" ? 25 : 1000;
	// Ask for one extra record so we can tell the caller when results were cut off.
	// ECG has no end filter, so fetch more and trim by date below.
	const want = info.kind === "ecg" ? Math.max(limit + 1, 100) : limit + 1;
	const raw = await c.list(
		type,
		pointsFilter(type, info.kind, start, endEx),
		Math.min(want, pageMax),
		want,
	);
	const field = type.replace(/-(\w)/g, (_, ch) => ch.toUpperCase());
	let data = raw.map((p) => {
		const out = compact(tidy(p[field] ?? {}));
		// IDs exceed Number.MAX_SAFE_INTEGER, so add them as strings after compact().
		if (type === "exercise") out.id = String(p.name ?? "").split("/").pop();
		return out;
	});
	if (info.kind === "ecg") data = data.filter((d) => d.start >= start && d.start < endEx);
	const truncated = data.length > limit;
	return { data_type: type, mode: m, ...(truncated ? { truncated: true } : {}), data: data.slice(0, limit) };
}

/** For a dailyRollUp point: { date, ...rolled-up values }, dated by the start of the window. */
function rollupPoint(p: any) {
	const { civilStartTime, civilEndTime, ...rest } = p;
	return { date: fmtCivil(civilStartTime, false), ...compact(tidy(Object.assign({}, ...Object.values(rest)))) };
}

export async function getProfile(c: HealthClient) {
	const parts = {
		profile: "profile",
		settings: "settings",
		devices: "pairedDevices",
		irregular_rhythm_enrollment: "irnProfile",
	};
	const keys = Object.keys(parts);
	const results = await Promise.allSettled(Object.values(parts).map((p) => c.getUser(p)));
	const out: Record<string, unknown> = {};
	const errors: Record<string, string> = {};
	results.forEach((r, i) => {
		if (r.status === "rejected") errors[keys[i]] = String(r.reason?.message ?? r.reason);
		else if (keys[i] === "devices") {
			out.devices = (r.value.pairedDevices ?? []).map(({ macAddress, features, ...d }: any) => compact(tidy(d)));
		} else out[keys[i]] = compact(tidy(r.value));
	});
	if (Object.keys(errors).length) out.errors = errors;
	return out;
}

/** GPS route of one exercise, thinned out to at most maxPoints. */
export async function getExerciseRoute(c: HealthClient, id: string, maxPoints: number) {
	if (!/^[\w-]+$/.test(id)) throw new HealthApiError(400, "Invalid exercise_id");
	const xml = await c.exerciseTcx(id);
	const tps = xml.match(/<Trackpoint>[\s\S]*?<\/Trackpoint>/g) ?? [];
	const step = Math.max(1, (tps.length - 1) / Math.max(1, maxPoints - 1));
	const route: any[] = [];
	for (let i = 0; Math.round(i) < tps.length; i += step) {
		const tp = tps[Math.round(i)];
		const num = (re: RegExp) => {
			const m = tp.match(re);
			return m ? Number(m[1]) : undefined;
		};
		route.push({
			time: tp.match(/<Time>([^<]+)/)?.[1],
			lat: num(/<LatitudeDegrees>([^<]+)/),
			lon: num(/<LongitudeDegrees>([^<]+)/),
			alt_m: num(/<AltitudeMeters>([^<]+)/),
			dist_m: num(/<DistanceMeters>([^<]+)/),
			bpm: num(/<HeartRateBpm[^>]*>\s*<Value>([^<]+)/),
		});
	}
	const note = tps.length ? undefined : "No GPS route was recorded for this exercise.";
	return { exercise_id: id, total_points: tps.length, route, note };
}

const byDate = (a: any, b: any) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
