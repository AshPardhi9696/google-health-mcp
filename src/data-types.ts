// `menstrual-period`, `moods`, `ovulation-test` and `symptoms` are left out: the API
// rejects reads for them (UNSUPPORTED_DATA_TYPE_ACTION).
//
// Readable Google Health data types, from https://developers.google.com/health/data-types
// and the API discovery document. `kind` decides which time field can be filtered on.

type Kind = "interval" | "sample" | "daily" | "ecg" | "sleep";
export type DataTypeInfo = {
	kind: Kind;
	/** Supports individual records (list). */
	points: boolean;
	/** Supports dailyRollUp. */
	daily: boolean;
	/** Only served under /v4beta. */
	beta?: boolean;
};

const points = (kind: Kind): DataTypeInfo => ({ kind, points: true, daily: false });
const both = (kind: Kind): DataTypeInfo => ({ kind, points: true, daily: true });
const dailyOnly: DataTypeInfo = { kind: "interval", points: false, daily: true };
const beta = (t: DataTypeInfo): DataTypeInfo => ({ ...t, beta: true });

export const DATA_TYPES = {
	// activity_and_fitness
	"active-energy-burned": both("interval"),
	"active-minutes": both("interval"),
	"active-zone-minutes": both("interval"),
	"activity-level": points("interval"),
	altitude: both("interval"),
	"calories-in-heart-rate-zone": dailyOnly,
	"daily-vo2-max": points("daily"),
	distance: both("interval"),
	exercise: points("interval"),
	floors: dailyOnly,
	"run-vo2-max": both("sample"),
	"running-vertical-oscillation": beta(both("sample")),
	"sedentary-period": both("interval"),
	speed: beta(both("sample")),
	"step-cadence": beta(both("sample")),
	steps: both("interval"),
	"stride-length": beta(both("sample")),
	"swim-lengths-data": both("interval"),
	"time-in-heart-rate-zone": both("interval"),
	"total-calories": dailyOnly,
	"vo2-max": points("sample"),
	// health_metrics_and_measurements
	"blood-glucose": both("sample"),
	"body-fat": both("sample"),
	"core-body-temperature": both("sample"),
	"daily-heart-rate-variability": points("daily"),
	"daily-heart-rate-zones": points("daily"),
	"daily-oxygen-saturation": points("daily"),
	"daily-respiratory-rate": points("daily"),
	"daily-resting-heart-rate": points("daily"),
	"daily-sleep-temperature-derivations": points("daily"),
	"heart-rate": both("sample"),
	"heart-rate-notification": beta(points("interval")),
	"heart-rate-variability": points("sample"),
	height: points("sample"),
	"oxygen-saturation": points("sample"),
	"respiratory-rate-sleep-summary": points("sample"),
	"skin-temperature-sensors": beta(points("sample")),
	weight: both("sample"),
	// sleep, ecg, irn, mindfulness, nutrition
	sleep: points("sleep"),
	electrocardiogram: points("ecg"),
	"irregular-rhythm-notification": points("interval"),
	"mindfulness-session": beta(both("interval")),
	"hydration-log": both("interval"),
	"nutrition-log": both("interval"),
} satisfies Record<string, DataTypeInfo>;

export type DataType = keyof typeof DATA_TYPES;
export const DATA_TYPE_NAMES = Object.keys(DATA_TYPES) as [DataType, ...DataType[]];
