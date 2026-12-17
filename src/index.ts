import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { DATA_TYPE_NAMES } from "./data-types";
import { GoogleHandler } from "./google-handler";
import {
	getDailySummary,
	getExerciseRoute,
	getHealthData,
	getHeartRate,
	getHrv,
	getProfile,
	getRestingHr,
	getSleep,
	HealthClient,
} from "./health";
import { isEmailAllowed, type Props } from "./utils";

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const range = z.object({
	start_date: dateStr.describe("First day, YYYY-MM-DD (inclusive)"),
	end_date: dateStr.describe("Last day, YYYY-MM-DD (inclusive)"),
});

function client(): HealthClient {
	const props = getMcpAuthContext()?.props as Props | undefined;
	if (!props?.userId) throw new Error("Not authenticated");
	return new HealthClient(env, props);
}

async function run(fn: () => Promise<unknown>) {
	try {
		const data = await fn();
		return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
	} catch (e: any) {
		return { content: [{ type: "text" as const, text: e?.message ?? String(e) }], isError: true };
	}
}

function createServer() {
	const server = new McpServer({ name: "Google Health (Fitbit)", version: "0.1.0" });

	server.registerTool(
		"get_sleep",
		{
			description:
				"Sleep sessions that ended between start_date and end_date (by local wake date). Returns start/end, minutes asleep/awake/in bed and minutes per stage. Max 90 days.",
			inputSchema: range,
		},
		async ({ start_date, end_date }) => run(() => getSleep(client(), start_date, end_date)),
	);

	server.registerTool(
		"get_hrv",
		{
			description:
				"Daily heart rate variability (RMSSD in ms, measured during sleep) per day. Max 90 days.",
			inputSchema: range,
		},
		async ({ start_date, end_date }) => run(() => getHrv(client(), start_date, end_date)),
	);

	server.registerTool(
		"get_resting_hr",
		{
			description: "Daily resting heart rate (bpm) per day. Max 90 days.",
			inputSchema: range,
		},
		async ({ start_date, end_date }) => run(() => getRestingHr(client(), start_date, end_date)),
	);

	server.registerTool(
		"get_heart_rate",
		{
			description:
				"Daily heart-rate rollup (min/avg/max bpm) per day. Max 14 days (Google API limit).",
			inputSchema: range,
		},
		async ({ start_date, end_date }) => run(() => getHeartRate(client(), start_date, end_date)),
	);

	server.registerTool(
		"get_daily_summary",
		{
			description:
				"One-day overview: sleep, HRV, resting HR, heart-rate rollup, SpO2, respiratory rate, steps, distance, calories and active zone minutes. Sections that fail are listed under `errors`.",
			inputSchema: z.object({ date: dateStr.describe("Day, YYYY-MM-DD") }),
		},
		async ({ date }) => run(() => getDailySummary(client(), date)),
	);

	server.registerTool(
		"get_health_data",
		{
			description:
				"Any other Google Health data type: exercise, weight, VO2 max, ECG, irregular rhythm alerts, nutrition, hydration, mindfulness, skin temperature, floors, etc. mode `daily` returns one total or average per day; `points` returns individual records. Defaults to `daily` where supported. Newest records come first in `points`; `truncated` means more exist than `limit`. Max 90 days (14 for daily heart-rate, active-minutes, total-calories, calories-in-heart-rate-zone).",
			inputSchema: range.extend({
				data_type: z.enum(DATA_TYPE_NAMES),
				mode: z.enum(["daily", "points"]).optional(),
				limit: z.number().int().min(1).max(1000).default(100).describe("Max records in points mode"),
			}),
		},
		async ({ data_type, start_date, end_date, mode, limit }) =>
			run(() => getHealthData(client(), data_type, start_date, end_date, mode, limit)),
	);

	server.registerTool(
		"get_exercise_route",
		{
			description:
				"GPS route for one exercise. Get exercise_id from get_health_data with data_type `exercise`. Returns evenly spaced points with location, altitude, distance and heart rate.",
			inputSchema: z.object({
				exercise_id: z.string(),
				max_points: z.number().int().min(2).max(500).default(100),
			}),
		},
		async ({ exercise_id, max_points }) => run(() => getExerciseRoute(client(), exercise_id, max_points)),
	);

	server.registerTool(
		"get_profile",
		{
			description:
				"Google Health profile, unit and time zone settings, paired devices (battery, last sync), and irregular rhythm notification enrollment.",
			inputSchema: z.object({}),
		},
		async () => run(() => getProfile(client())),
	);

	return server;
}

const mcpHandler = createMcpHandler(createServer);

export default new OAuthProvider<Env>({
	apiHandler: {
		fetch(request: Request, env: Env, ctx: ExecutionContext) {
			// Defense in depth: re-check the allowlist on every MCP request so that
			// removing an email from EMAIL_ALLOWLIST revokes access immediately.
			const props = (ctx as any).props as Props | undefined;
			if (!isEmailAllowed(env, props?.email)) {
				return new Response("Forbidden", { status: 403 });
			}
			return mcpHandler(request, env, ctx);
		},
	},
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GoogleHandler as any,
	tokenEndpoint: "/token",
	// The URL MCP clients connect to. Every token is bound to it.
	resourceMetadata: { resource: env.MCP_RESOURCE },
});
