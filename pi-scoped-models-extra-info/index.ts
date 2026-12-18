/**
 * /scoped-models-extra-info — Pi coding agent extension
 *
 * Shows scoped models with the Artificial Analysis Intelligence Index and input modalities.
 * Also registers the virtual model `router/auto`: on every user request it
 * routes to the highest-AA healthy model+reasoning, and after a model error
 * to the next healthy one (skipping the failed model). Select it via
 * /model → router/auto.
 *
 * Press Enter on a row to switch to that model.
 * Shows one row per model per supported reasoning level (Reasoning column);
 * press r to collapse to the session's current thinking level.
 * Rows whose model errored within the last hour are shown in red;
 * press e to hide them.
 * Shortcut: Alt+E
 *
 * Optional AA API key: ~/.explyt/secrets/artificial-analysis.key, or AA_API_KEY.
 * Optional score bounds for router models: ~/.explyt/scoped-models-tiers.json.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ModelRoute, ModelRouteRequest, Theme } from "@earendil-works/pi-coding-agent";
import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, isContextOverflow, type Api, type Model } from "@earendil-works/pi-ai";
import { truncateToWidth, matchesKey, visibleWidth, Key } from "@earendil-works/pi-tui";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, type Dirent } from "fs";
import { join } from "path";
import { homedir } from "os";

// ── Config ─────────────────────────────────────────────────────────────────
//
// The AA index column is powered by the Artificial Analysis API:
//   https://artificialanalysis.ai/api/v2/language/models/free
//
// When a key is configured, the extension fetches Artificial Analysis
// Intelligence Index scores and caches them locally for 24 hours. Without
// the key, the AA index column is simply absent — everything else works
// the same.
//
// Note: the legacy endpoint (/api/v2/data/llms/models) is retired and
// returns 410 Gone. The coding index it exposed no longer exists — AA
// deprecated it (`artificial_analysis_coding_index` is always null), so
// the column now shows the Intelligence Index instead.
//

const AA_KEY_FILE = homedir() + "/.explyt/secrets/artificial-analysis.key";

function readAAKey(): string {
	try {
		const key = readFileSync(AA_KEY_FILE, "utf8").trim();
		if (key) return key;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return process.env.AA_API_KEY?.trim() || "";
}
const AA_API_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
const AA_MAX_PAGES = 10; // pagination guard (200 models per page)
const AA_CACHE_DIR = homedir() + "/.cache/pi/scoped-models-extra-info";
const AA_CACHE_FILE = AA_CACHE_DIR + "/aa-models-v2.json";
const AA_SEEN_MODELS_FILE = AA_CACHE_DIR + "/seen-models.json";

// ── Model data helpers ─────────────────────────────────────────────────────

interface ModelRow {
	slug: string;
	aaSortValue: number;
	aaLabel: string;
	inputModalities: string;
	provider: string;
	modelId: string;
	isFree: boolean;
	reasoning: string;
}

/** What the table returns on Enter: model path plus, in all-levels mode, the row's reasoning level. */
interface TableSelection {
	path: string;
	reasoning?: string;
}

function getSlug(model: { provider: string; id: string; name: string }): string {
	const shortId = model.id.startsWith("~") ? model.id.slice(1) : model.id;
	return `${model.provider}/${shortId}`;
}

/** Split "provider/modelId" into [provider, modelId]. Returns ["", text] when no slash found. */
function splitPath(path: string): [string, string] {
	const slash = path.indexOf("/");
	if (slash < 0) return ["", path];
	return [path.slice(0, slash), path.slice(slash + 1)];
}

function getInputModalitiesLabel(modalities: string[] | undefined | null): string {
	if (Array.isArray(modalities) && modalities.includes("image")) return "text+img";
	return "text";
}

function isFreeModelLocal(model: { _freeKnown?: boolean; _isFree?: boolean; _pricingKnown?: boolean; cost?: { input?: number | null; output?: number | null } | null; name?: string; id?: string }): boolean {
	if ((model as any)._freeKnown === true) return (model as any)._isFree === true;
	const name = ((model as any).name ?? (model as any).id ?? "").toLowerCase();
	const hasFreeInName = name.includes("free");
	if ((model as any)._pricingKnown === false) return hasFreeInName;
	// Only treat as free when pricing is actually KNOWN to be zero — a missing/null
	// cost means unknown, which contradicts "free" (rendering shows — for those).
	const isZeroCost = model.cost?.input === 0 && model.cost?.output === 0;
	return isZeroCost || hasFreeInName;
}

/** Fit plain text into a fixed-width cell (truncate then pad). */
function padVisibleLeft(text: string, width: number): string {
	const cur = visibleWidth(text);
	const needed = width - cur;
	if (needed > 0) return " ".repeat(needed) + text;
	return text;
}

function padVisibleRight(text: string, width: number): string {
	const cur = visibleWidth(text);
	const needed = width - cur;
	if (needed > 0) return text + " ".repeat(needed);
	return text;
}

/** Simple truncation that cuts text at maxWidth visible columns without adding "...". */
function truncatePlain(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text;
	let result = "";
	let w = 0;
	for (const ch of text) {
		const cw = visibleWidth(ch);
		if (w + cw > maxWidth) break;
		result += ch;
		w += cw;
	}
	return result;
}

function fitCell(text: string, width: number, align: "left" | "right" = "left"): string {
	const fitted = truncatePlain(text, width);
	return align === "right" ? padVisibleLeft(fitted, width) : padVisibleRight(fitted, width);
}

// ── Artificial Analysis Intelligence Index data ───────────────────────────
//
// The Artificial Analysis dataset has one entry per model+thinking-level
// combination, e.g. "deepseek-v3-0324" or "kimi-k2-6-low". Each entry has
// an Intelligence Index score (0-100) and the model creator info.
//
// We parse this into a Map<"provider/baseSlug", Map<thinkingLevel, score>>
// then use a multi-strategy matching algorithm (see findLevelMap) to
// connect pi model IDs to AA scores.
//
// Key challenge: pi model IDs and AA slugs don't follow the same naming
// conventions. For example pi has "kimi-k2-7-code" but AA only has
// "kimi-k2" (original) and "kimi-k2-6" (v2.6). The matching below
// handles these cases with a two-direction prefix search guarded
// by suffix validation (see validPrefixSuffix).

interface AAModelEntry {
	name: string;
	slug: string;
	release_date?: string | null;
	model_creator: { name: string; slug?: string };
	evaluations: { artificial_analysis_intelligence_index?: number | null };
}

/** Envelope returned by /api/v2/language/models/free (one page). */
interface AAResponse {
	tier?: string;
	pagination?: { page: number; page_size: number; total_pages: number; has_more: boolean };
	data: AAModelEntry[];
}

/** Slug suffix → pi thinking level mapping (longest-first). */
const SUFFIX_TO_LEVEL: ReadonlyArray<{ suffix: string; level: string }> = [
	{ suffix: "-non-reasoning-low-effort", level: "off" },
	{ suffix: "-non-reasoning-high-effort", level: "off" },
	{ suffix: "-non-reasoning", level: "off" },
	{ suffix: "-minimal", level: "minimal" },
	{ suffix: "-low-effort", level: "low" },
	{ suffix: "-low", level: "low" },
	{ suffix: "-medium-effort", level: "medium" },
	{ suffix: "-medium", level: "medium" },
	{ suffix: "-high-effort", level: "high" },
	{ suffix: "-high", level: "high" },
	{ suffix: "-xhigh-effort", level: "xhigh" },
	{ suffix: "-xhigh", level: "xhigh" },
	{ suffix: "-max-effort", level: "max" },
	{ suffix: "-max", level: "max" },
];

const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** per-model: baseKey → Map<thinkingLevel, intelligenceIndex> */
type AAModelLevels = Map<string, Map<string, number>>;

let aaModelData: AAModelLevels | null = null;

/**
 * AA files a model's newest snapshot under the bare slug and names its tag only
 * in the display name ("deepseek-v4-1-flash" is "DeepSeek V4.1 Flash 1214 (Max)"),
 * while older snapshots keep the tag in the slug ("deepseek-v4-1-flash-1017").
 */
interface AALatestSnapshot {
	tag: string;
	/** Scores of the newest older snapshot, when AA has scored one. */
	previous?: Map<string, number>;
}

const aaLatestSnapshots = new WeakMap<Map<string, number>, AALatestSnapshot>();

/** Extract base slug and pi thinking level from an AA entry slug. */
function parseEntryLevel(slug: string, name: string): { baseSlug: string; level: string } | null {
	const s = slug.toLowerCase();
	const n = name.toLowerCase();

	// "-max" is ambiguous: it can be a thinking-effort suffix, but it is
	// also part of model names such as Qwen3.8 Max. Only treat it as an
	// effort suffix when the display name explicitly identifies max effort.
	const maxIsModelName =
		s.endsWith("-max") &&
		!/\(\s*max\s*\)/.test(n) &&
		!/\bmax[- ]effort\b/.test(n);

	for (const { suffix, level } of SUFFIX_TO_LEVEL) {
		// Do not strip the model-name "-max" suffix (for example,
		// "qwen3-8-max"). Other effort suffixes remain unaffected.
		if (maxIsModelName && suffix === "-max") continue;
		if (s.endsWith(suffix)) {
			const base = s.slice(0, -suffix.length);
			if (base.length > 0) return { baseSlug: base, level };
		}
	}
	// No known slug suffix — check name for reasoning-mode hints
	const nameLevelRe = /\(\s*(minimal|low|medium|high|xhigh|max|non.reasoning|non reasoning|reasoning)\s*\)/;
	const nameMatch = n.match(nameLevelRe);
	if (nameMatch) {
		const raw = nameMatch[1].replace(/[^a-z]/g, "");
		const level = raw === "nonreasoning" ? "off" : raw === "reasoning" ? "reasoning" : raw;
		return { baseSlug: s, level };
	}
	// Check for "Max Effort" (maps to max)
	if (n.includes("max effort")) {
		return { baseSlug: s, level: "max" };
	}
	return { baseSlug: s, level: "unknown" };
}

function buildAAModelData(data: AAModelEntry[]): AAModelLevels {
	const map: AAModelLevels = new Map();
	const released = new Map<string, string>();
	const latestTags = new Map<string, string>();
	for (const entry of data) {
		const ci = entry.evaluations?.artificial_analysis_intelligence_index;
		if (ci == null) continue;
		const parsed = parseEntryLevel(entry.slug, entry.name);
		if (!parsed) continue;
		const key = `${(entry.model_creator.slug ?? entry.model_creator.name).toLowerCase()}/${parsed.baseSlug}`;
		let levelMap = map.get(key);
		if (!levelMap) {
			levelMap = new Map();
			map.set(key, levelMap);
		}
		// Keep highest CI when the same base+level appears in multiple AA entries
		const existing = levelMap.get(parsed.level);
		if (existing === undefined || ci > existing) {
			levelMap.set(parsed.level, ci);
		}
		const date = entry.release_date ?? "";
		if (date >= (released.get(key) ?? "")) released.set(key, date);
		const tag = entry.name.match(/\b\d{4}\b/)?.[0];
		if (tag && !entry.slug.includes(tag)) latestTags.set(key, tag);
	}
	latestTags.forEach((tag, key) => {
		const previousKey = [...released.keys()]
			.filter((other) => other.startsWith(`${key}-`) && /^\d{4,}$/.test(other.slice(key.length + 1)))
			.sort((a, b) => released.get(a)!.localeCompare(released.get(b)!))
			.pop();
		aaLatestSnapshots.set(map.get(key)!, { tag, previous: previousKey ? map.get(previousKey) : undefined });
	});
	return map;
}

/**
 * Match a pi model (provider + ID) against the AA dataset to find its
 * per-thinking-level Intelligence Index scores.
 *
 * The matching is a multi-strategy fallback chain because pi model IDs
 * and AA slugs use different naming conventions:
 *
 *   1. Exact match with the pi provider ("openrouter" → "provider/key")
 *   2. If model ID contains a sub-provider (e.g. "deepseek/deepseek-v3"),
 *      extract it and try exact + prefix matching
 *   3. Prefix matching with the pi provider (catches version suffixes
 *      like "deepseek-v3" vs "deepseek-v3-0324")
 *   4. Common provider aliases ("qwen" → "alibaba", "moonshotai" → "kimi")
 *   5. Cleaned names (strip ":free", "-latest") then retry all of the above
 *
 * Each step uses validPrefixSuffix to avoid false matches — see the
 * tryPrefix function for details on the two-direction search.
 */
function findLevelMap(
	provider: string,
	modelId: string,
	data: AAModelLevels,
): Map<string, number> | undefined {
	const p = provider.toLowerCase();
	const mid = modelId.toLowerCase().replace(/\./g, "-");

	/** Model variant suffixes that AA systematically omits from slugs. */
	const OMITTED_VARIANT_SUFFIXES = ["-it", "-instruct", "-chat"];

	/** Collect normalized forms (with date and variant suffix stripping) for a model name. */
	const normalForms = (name: string): string[] => {
		const r = [name];
		// Strip date suffixes: -2025-01-01-1 or -20250101
		const s1 = name.replace(/-\d{4}-\d{2}-\d{2}(?:-\d+)?$/, "");
		if (s1 !== name) r.push(s1);
		const s2 = name.replace(/-\d{8}$/, "");
		if (s2 !== name && s2 !== s1) r.push(s2);
		// Strip common model variant suffixes that AA omits (e.g. "-it", "-instruct", "-chat")
		// AA entry slugs never include these suffixes, but pi/OpenRouter model IDs often do.
		for (const suffix of OMITTED_VARIANT_SUFFIXES) {
			if (name.endsWith(suffix)) {
				const stripped = name.slice(0, -suffix.length);
				if (!r.includes(stripped)) r.push(stripped);
			}
		}
		return r;
	};

	/** Try exact lookup with a given (provider, model) pair. */
	const tryLookup = (pr: string, md: string): Map<string, number> | undefined => {
		const forms = normalForms(md);
		for (const c of forms) {
			const found = data.get(`${pr}/${c}`);
			if (found) return found;
		}
		// Some gateways omit the Claude brand from Anthropic model IDs.
		if (pr === "anthropic") {
			for (const c of forms) {
				if (!/^(haiku|opus|sonnet|fable)-\d+(?:-\d+)*$/.test(c)) continue;
				const found = data.get(`anthropic/claude-${c}`);
				if (found) return found;
			}
		}
		return undefined;
	};

	/**
	 * Gateway providers (such as opencode-go) expose canonical model IDs
	 * without the upstream creator in the provider name. If an exact model
	 * slug identifies one AA creator unambiguously, use that match as a safe
	 * provider-agnostic fallback.
	 */
	const getUniqueMatch = (matches: Set<Map<string, number>>): Map<string, number> | undefined => {
		if (matches.size !== 1) return undefined;
		let onlyMatch: Map<string, number> | undefined;
		matches.forEach((match) => { onlyMatch = match; });
		return onlyMatch;
	};

	const tryLookupAnyCreator = (md: string): Map<string, number> | undefined => {
		const matches = new Set<Map<string, number>>();
		for (const c of normalForms(md)) {
			const suffix = `/${c}`;
			data.forEach((value, key) => {
				if (key.endsWith(suffix)) matches.add(value);
			});
		}
		return getUniqueMatch(matches);
	};

	/**
	 * Prefix match is only valid when the pi model name suffix after the AA slug
	 * is a version/checkpoint suffix (only dashes and digits starting with -N),
	 * a known AA naming variant, or empty — not a sub-model name like
	 * "-7-code". This prevents false matches like K2 → K2.7-Code while allowing
	 * DeepSeek-V3 → DeepSeek-V3-0324 and Qwen3.8 Flash → Qwen3.8-Flash-Next.
	 */
	const KNOWN_AA_VARIANT_SUFFIXES = new Set(["-next"]);
	const validPrefixSuffix = (rest: string): boolean =>
		rest === "" || /^-\d[\d-]*$/.test(rest) || KNOWN_AA_VARIANT_SUFFIXES.has(rest);

	/** Try prefix matching with a given (provider, model) pair. */
	const tryPrefix = (pr: string, md: string): Map<string, number> | undefined => {
		const prefix = pr + "/";
		const norm = normalForms(md);

		const findFirst = (
			predicate: (aaSlug: string, val: Map<string, number>) => boolean,
		): Map<string, number> | undefined => {
			let found: Map<string, number> | undefined;
			data.forEach((val, key) => {
				if (found) return;
				if (!key.startsWith(prefix)) return;
				const aaSlug = key.slice(prefix.length);
				if (predicate(aaSlug, val)) found = val;
			});
			return found;
		};

		// Direction 1: pi model name starts with AA slug
		const r1 = findFirst((aaSlug) =>
			md.startsWith(aaSlug) && validPrefixSuffix(md.slice(aaSlug.length)),
		);
		if (r1) return r1;

		// Direction 2: AA slug starts with pi model name
		return findFirst((aaSlug) =>
			norm.some((c) => aaSlug.startsWith(c) && validPrefixSuffix(aaSlug.slice(c.length))),
		);
	};

	/** Prefix fallback for gateway providers without a creator mapping. */
	const tryPrefixAnyCreator = (md: string): Map<string, number> | undefined => {
		const norm = normalForms(md);
		const matches = new Set<Map<string, number>>();
		data.forEach((value, key) => {
			const slash = key.indexOf("/");
			if (slash < 0) return;
			const aaSlug = key.slice(slash + 1);
			const piStartsAA = md.startsWith(aaSlug) && validPrefixSuffix(md.slice(aaSlug.length));
			const aaStartsPi = norm.some((c) =>
				aaSlug.startsWith(c) && validPrefixSuffix(aaSlug.slice(c.length)),
			);
			if (piStartsAA || aaStartsPi) matches.add(value);
		});
		return getUniqueMatch(matches);
	};

	// 1. Try pi's provider directly (e.g. openrouter/deepseek-v4-flash)
	const hit1 = tryLookup(p, mid);
	if (hit1) return hit1;

	// 2. ModelId may contain a sub-provider, e.g. "deepseek/deepseek-v4-flash"
	const slashIdx = mid.indexOf("/");
	if (slashIdx >= 0) {
		const rawProvider = mid.slice(0, slashIdx);
		const rawModel = mid.slice(slashIdx + 1);
		const realProvider = rawProvider.replace(/^~/, "");
		const hit2 = tryLookup(realProvider, rawModel);
		if (hit2) return hit2;
		const hit3 = tryPrefix(realProvider, rawModel);
		if (hit3) return hit3;
	}

	// 3. Fallback: prefix matching with pi's provider
	const hit4 = tryPrefix(p, mid);
	if (hit4) return hit4;

	// 4. Try common provider aliases (e.g. openai-codex → openai)
	const aliasMap: Record<string, string> = {
		"openai-codex": "openai",
		"qwen": "alibaba",
		"moonshotai": "kimi",
		"arcee-ai": "arcee ai",
		"z-ai": "zai",
	};
	const alias = aliasMap[p];
	if (alias) {
		const hit5 = tryLookup(alias, mid);
		if (hit5) return hit5;
	}
	// Also try sub-provider aliased (e.g. qwen → alibaba)
	if (slashIdx >= 0) {
		const rawProvider = mid.slice(0, slashIdx);
		const rawModel = mid.slice(slashIdx + 1);
		const realProvider = rawProvider.replace(/^~/, "");
		const subAlias = aliasMap[realProvider];
		if (subAlias) {
			const hit6 = tryLookup(subAlias, rawModel);
			if (hit6) return hit6;
			const hit6b = tryPrefix(subAlias, rawModel);
			if (hit6b) return hit6b;
		}
		// Also try stripped-hyphen provider (e.g. "z-ai" → "zai")
		const strippedProvider = realProvider.replace(/-/g, "");
		if (strippedProvider !== realProvider) {
			const hit6c = tryLookup(strippedProvider, rawModel);
			if (hit6c) return hit6c;
			const hit6d = tryPrefix(strippedProvider, rawModel);
			if (hit6d) return hit6d;
		}
	}

	// Gateway providers may not have a creator alias. An exact, unique
	// model-slug match is still safe and covers those provider catalogs.
	const sourceModel = slashIdx >= 0 ? mid.slice(slashIdx + 1) : mid;
	const hitAnyCreator = tryLookupAnyCreator(sourceModel);
	if (hitAnyCreator) return hitAnyCreator;
	const hitAnyCreatorPrefix = tryPrefixAnyCreator(sourceModel);
	if (hitAnyCreatorPrefix) return hitAnyCreatorPrefix;

	// 5. Clean model name (strip ":free", "-latest" etc.) and retry
	const cleanMid = mid.replace(/:.*$/, "").replace(/-latest$/, "");
	if (cleanMid !== mid) {
		const hit7 = tryLookup(p, cleanMid);
		if (hit7) return hit7;
		if (slashIdx >= 0) {
			const rawProvider = mid.slice(0, slashIdx);
			const rawModel = mid.slice(slashIdx + 1);
			const cleanModel = rawModel.replace(/:.*$/, "").replace(/-latest$/, "");
			const realProvider = rawProvider.replace(/^~/, "");
			const hit8 = tryLookup(realProvider, cleanModel);
			if (hit8) return hit8;
			const hit9 = tryPrefix(realProvider, cleanModel);
			if (hit9) return hit9;
			const subAlias = aliasMap[realProvider];
			if (subAlias) {
				const hit10 = tryLookup(subAlias, cleanModel);
				if (hit10) return hit10;
			}
		}
	}

	return undefined;
}

function formatEstimate(lower: number | undefined, upper: number | undefined) {
	if (lower != null && upper != null) {
		const score = (lower + upper) / 2;
		return { score, label: `${score.toFixed(1)}*, >${lower.toFixed(1)}, <${upper.toFixed(1)}` };
	}
	if (lower != null) return { score: lower, label: `>${lower.toFixed(1)}` };
	if (upper != null) return { score: upper, label: `<${upper.toFixed(1)}` };
	return undefined;
}

/** An AA model at a reasoning level: [AA creator, AA model, level]. */
type TierEndpoint = [creator: string, model: string, effort: string];
/** The weakest and the strongest model a router model may answer with; its score is estimated between them. */
type TierBounds = [lower: TierEndpoint, upper: TierEndpoint];

// A gateway's router models have no AA entry of their own. Which models stand behind each one is
// the user's knowledge of their gateway, so it lives in a local file, not in this code:
//   { "<router model id>": [["<creator>", "<model>", "<level>"], ["<creator>", "<model>", "<level>"]] }
const TIERS_FILE = homedir() + "/.explyt/scoped-models-tiers.json";

function readTierBounds(): Map<string, TierBounds> {
	let raw: string;
	try {
		raw = readFileSync(TIERS_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return new Map();
	}
	const isEndpoint = (value: unknown) =>
		Array.isArray(value) && value.length === 3 && value.every(part => typeof part === "string");
	const tiers = new Map<string, TierBounds>();
	for (const [id, bounds] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
		if (!Array.isArray(bounds) || bounds.length !== 2 || !bounds.every(isEndpoint)) {
			throw new Error(`${TIERS_FILE}: "${id}" must be two [creator, model, level] entries`);
		}
		tiers.set(id.toLowerCase(), bounds as TierBounds);
	}
	return tiers;
}

let tierBounds = new Map<string, TierBounds>();

/** A mistake in the optional file costs only the router estimates, with a warning; it must not stop the extension. */
function loadTierBounds(ctx: ExtensionContext): void {
	try {
		tierBounds = readTierBounds();
	} catch (error) {
		tierBounds = new Map();
		ctx.ui.notify(`Router score bounds ignored: ${(error as Error).message}`, "warning");
	}
}

function routerEndpoints(modelId: string) {
	return tierBounds.get(modelId.toLowerCase());
}

function getIndexForModel(provider: string, modelId: string, requested: string, data: AAModelLevels, catalog: ReadonlySet<string>) {
	const missing = { score: -1, label: "—" };
	const router = routerEndpoints(modelId);
	if (router) {
		const endpoints = router.map(([creator, model, effort]) => {
			const levels = findLevelMap(creator, model, data);
			const exact = levels?.get(effort);
			const unspecified = levels?.get("unknown") ?? levels?.get("reasoning");
			return { score: exact ?? unspecified, approximate: exact == null && unspecified != null };
		});
		const estimate = formatEstimate(endpoints[0].score, endpoints[1].score);
		if (!estimate) return missing;
		return endpoints.some(endpoint => endpoint.approximate)
			? { ...estimate, label: `${estimate.label} ~` }
			: estimate;
	}

	let levels = findLevelMap(provider, modelId, data);
	// The catalog offers the newest snapshot under its own dated id, so the bare id is an older one.
	const latest = levels && aaLatestSnapshots.get(levels);
	if (latest && catalog.has(`${provider}/${modelId}-${latest.tag}`.toLowerCase())) levels = latest.previous;
	let base = false;
	if (!levels && /(?:^|\/)kimi-k3[.-]1-pro-highspeed$/i.test(modelId)) {
		levels = findLevelMap(provider, modelId.replace(/-highspeed$/i, ""), data);
		base = !!levels;
	}
	if (!levels) return missing;

	const exact = levels.get(requested);
	if (exact != null) return { score: exact, label: `${exact.toFixed(1)} ${base ? "base/" : ""}${requested}` };

	const index = THINKING_ORDER.indexOf(requested);
	if (index >= 0) {
		const lower = THINKING_ORDER.slice(0, index).reverse().find(level => levels.has(level));
		const upper = THINKING_ORDER.slice(index + 1).find(level => levels.has(level));
		const estimate = formatEstimate(lower ? levels.get(lower) : undefined, upper ? levels.get(upper) : undefined);
		if (estimate) return base ? { ...estimate, label: `${estimate.label} base` } : estimate;
	}

	const unranked = levels.get("unknown") ?? levels.get("reasoning");
	return unranked == null ? missing : { score: unranked, label: `${unranked.toFixed(1)} ${base ? "base/" : ""}unspecified` };
}

//
// ── Caching strategy ────
//
// Keep the cached catalog until the picker encounters a previously unseen model.
//

function loadStaleCache(): void {
	try {
		const raw = readFileSync(AA_CACHE_FILE, "utf-8");
		aaModelData = buildAAModelData(JSON.parse(raw) as AAModelEntry[]);
	} catch { /* no cache file yet */ }
}

async function fetchAAData(apiKey: string): Promise<void> {
	const signal = AbortSignal.timeout(10_000);
	const entries: AAModelEntry[] = [];
	let page: number | null = 1;
	while (page != null) {
		const url = page === 1 ? AA_API_URL : `${AA_API_URL}?page=${page}`;
		const resp = await fetch(url, { headers: { "x-api-key": apiKey }, signal });
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
		const json = (await resp.json()) as AAResponse;
		if (!Array.isArray(json.data) || json.data.length === 0) throw new Error("Empty catalog page");
		entries.push(...json.data);
		if (json.pagination?.has_more && (json.pagination.page !== page || page >= AA_MAX_PAGES)) {
			throw new Error("Unexpected catalog pagination");
		}
		page = json.pagination?.has_more ? page + 1 : null;
	}

	const nextData = buildAAModelData(entries);
	writeFileSync(AA_CACHE_FILE, JSON.stringify(entries));
	aaModelData = nextData;
}

async function initAAData(ctx: ExtensionContext, models: { provider: string; id: string }[]): Promise<void> {
	loadStaleCache();
	try {
		const apiKey = readAAKey();
		if (!apiKey) return;
		const ids = models.map(({ provider, id }) => `${provider}/${id}`);
		let seen: Set<string> | undefined;
		try {
			seen = new Set(JSON.parse(readFileSync(AA_SEEN_MODELS_FILE, "utf8")) as string[]);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (seen && ids.every(id => seen.has(id))) return;
		mkdirSync(AA_CACHE_DIR, { recursive: true });
		// Record attempts too, so missing scores or API errors never cause polling.
		writeFileSync(AA_SEEN_MODELS_FILE, JSON.stringify([...new Set([...(seen ?? []), ...ids])]));
		if (seen || !aaModelData) await fetchAAData(apiKey);
	} catch {
		ctx.ui.notify("Could not refresh Artificial Analysis; showing cached scores", "warning");
	}
}

//
// ── Recent model errors ───────────────────────────────────────────────────────
//
// Session JSONL files record failed assistant turns as messages with
// stopReason "error", the provider/model that failed and a millisecond
// timestamp. Scan session files touched within the last hour (across all
// projects, including subagents) and collect the models that errored, so
// the table can highlight them in red.
//
// "No provider is currently available" (upstream capacity exhausted) is an
// upstream-wide outage on that gateway, not a single-model fault: it marks
// every model of the same sub-provider on the same gateway (e.g. all
// o/OpenAI/* when o/OpenAI/gpt-6.1-terra fails), but not other gateways.
//
// A router model listed in the tiers file is red when both of its bounds
// are red on the same gateway.
//

const ERROR_WINDOW_MS = 60 * 60 * 1000;
const CAPACITY_ERROR_MARKER = "No provider is currently available for this model";

interface RecentModelErrors {
	/** Exact "provider/modelId" keys that errored. */
	models: Set<string>;
	/** "provider/creator" prefixes hit by capacity errors (same gateway only). */
	subProviders: Set<string>;
	/** Model keys with the model part lowercased and dots dashed, for tier endpoint lookup. */
	normalizedModels: Set<string>;
}

function modelKey(provider: string, modelId: string): string {
	return `${provider}/${modelId.startsWith("~") ? modelId.slice(1) : modelId}`;
}

/** Gateway model IDs carry the upstream creator as a first segment ("OpenAI/gpt-6.1-terra"). */
function subProviderKey(provider: string, modelId: string): string | undefined {
	const id = modelId.startsWith("~") ? modelId.slice(1) : modelId;
	const slash = id.indexOf("/");
	if (slash < 0) return undefined;
	return `${provider}/${id.slice(0, slash).toLowerCase()}`;
}

/** Gateway catalogs name some creators differently than AA ("Qwen" vs "alibaba"). */
const BENCHMARK_GATEWAY_CREATOR: Record<string, string> = { alibaba: "qwen" };

/** A router model is treated as down when both of its bounds are down on this gateway. */
function tierHasRecentError(provider: string, modelId: string, errors: RecentModelErrors): boolean {
	const endpoints = routerEndpoints(modelId);
	if (!endpoints) return false;
	return endpoints.every(([creator, model]) => {
		const prefix = `${provider}/${BENCHMARK_GATEWAY_CREATOR[creator] ?? creator}`;
		return (
			errors.subProviders.has(prefix) ||
			errors.normalizedModels.has(`${prefix}/${model.toLowerCase().replace(/\./g, "-")}`)
		);
	});
}

function noModelErrors(): RecentModelErrors {
	return { models: new Set(), subProviders: new Set(), normalizedModels: new Set() };
}

function recordModelError(errored: RecentModelErrors, provider: string, model: string, errorMessage: string | undefined): void {
	const key = modelKey(provider, model);
	errored.models.add(key);
	errored.normalizedModels.add(`${provider}/${key.slice(provider.length + 1).toLowerCase().replace(/\./g, "-")}`);
	if (errorMessage?.includes(CAPACITY_ERROR_MARKER)) {
		const sub = subProviderKey(provider, model);
		if (sub) errored.subProviders.add(sub);
	}
}

function collectRecentModelErrors(now: number): RecentModelErrors {
	const errored = noModelErrors();
	const cutoff = now - ERROR_WINDOW_MS;

	const scanDir = (dir: string, depth: number): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				// sessions/<project>/<session>/<hash>/run-N/ (subagent runs)
				if (depth < 4) scanDir(path, depth + 1);
				continue;
			}
			if (!entry.name.endsWith(".jsonl")) continue;
			try {
				if (statSync(path).mtimeMs < cutoff) continue;
				for (const line of readFileSync(path, "utf8").split("\n")) {
					if (!line.includes('"stopReason":"error"')) continue;
					let record: { timestamp?: string; message?: { role?: string; stopReason?: string; timestamp?: number; provider?: string; model?: string; errorMessage?: string } };
					try {
						record = JSON.parse(line);
					} catch {
						continue;
					}
					const msg = record.message;
					if (msg?.role !== "assistant" || msg.stopReason !== "error") continue;
					const ts = typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(record.timestamp ?? "");
					if (!(ts >= cutoff)) continue;
					if (typeof msg.provider === "string" && typeof msg.model === "string") {
						recordModelError(errored, msg.provider, msg.model, msg.errorMessage);
					}
				}
			} catch { /* unreadable session file — skip */ }
		}
	};

	scanDir(join(getAgentDir(), "sessions"), 0);
	return errored;
}

//
// ── Terminal table component ───────────────────────────────────────────────
//
// The table is rendered as a custom TUI widget via pi's ctx.ui.custom() API.
// Pi's TUI engine calls:
//   render(width)   → get display lines
//   handleInput(k)  → process a keypress
//   invalidate()    → mark cached lines dirty so render() rebuilds
//
// The component owns the data, scroll position, selection, sort state,
// and a line cache. It's fully self-contained — no external deps.
//

type SortColumn = "model" | "index";

/**
 * Tie-break for equal AA scores. Must stay a total order (transitive), or
 * sort results depend on input order, so directions cannot mix per pair:
 * groups are "unspecified" first, then router tiers, then the rest.
 * Tiers share one estimate across levels and list high → off; ordinary
 * tied rows keep off → high (none above high).
 */
function compareReasoningTiebreak(a: ModelRow, b: ModelRow): number {
	const group = (r: ModelRow) => (r.aaLabel.endsWith("unspecified") ? 0 : routerEndpoints(r.modelId) ? 1 : 2);
	const ga = group(a);
	const gb = group(b);
	if (ga !== gb) return ga - gb;
	const order = THINKING_ORDER.indexOf(a.reasoning) - THINKING_ORDER.indexOf(b.reasoning);
	return ga === 2 ? order : -order;
}

class ExtraInfoTable {
	private allRows: ModelRow[];
	private rows: ModelRow[];
	private baseRows: ModelRow[];
	private expandedRows: ModelRow[];
	private recentErrors: RecentModelErrors;
	private allReasoning = true;
	private theme: Theme;
	private done: (value: TableSelection | undefined) => void;
	private scrollOffset = 0;
	selectedIndex = 0;
	private sortColumn: SortColumn = "index";
	private sortDirection: "asc" | "desc" = "desc";
	private cachedLines: string[] | undefined;
	private cachedWidth: number | undefined;
	private terminalRows: number;
	private freeOnly = false;
	private hideErrors = false;

	constructor(
		rows: ModelRow[],
		expandedRows: ModelRow[],
		recentErrors: RecentModelErrors,
		theme: Theme,
		done: (value: TableSelection | undefined) => void,
		terminalRows?: number,
	) {
		this.baseRows = [...rows];
		this.expandedRows = expandedRows;
		this.recentErrors = recentErrors;
		this.allRows = [...expandedRows];
		this.rows = expandedRows;
		this.theme = theme;
		this.done = done;
		this.terminalRows = terminalRows ?? (typeof process !== "undefined" && (process.stdout as any)?.rows) ?? 30;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "q")) {
			this.done(undefined);
			return;
		}

		// ── Sort shortcuts ──
		if (matchesKey(data, "m")) {
			this.sortBy("model");
			return;
		}
		if (matchesKey(data, "a")) {
			this.sortBy("index");
			return;
		}

		if (matchesKey(data, "f")) {
			this.toggleFreeOnly();
			return;
		}

		if (matchesKey(data, "e")) {
			this.toggleHideErrors();
			return;
		}

		if (matchesKey(data, "r")) {
			this.toggleAllReasoning();
			return;
		}

		// ── Navigation ──
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.ensureVisible();
			this.invalidate();
			return;
		}

		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selectedIndex = Math.max(0, Math.min(this.rows.length - 1, this.selectedIndex + 1));
			this.ensureVisible();
			this.invalidate();
			return;
		}

		if (matchesKey(data, "home")) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			this.invalidate();
			return;
		}

		if (matchesKey(data, "end")) {
			this.selectedIndex = Math.max(0, this.rows.length - 1);
			this.scrollOffset = Math.max(0, this.rows.length - this.maxVisibleRows());
			this.invalidate();
			return;
		}

		if (matchesKey(data, "pageUp")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisibleRows());
			this.ensureVisible();
			this.invalidate();
			return;
		}

		if (matchesKey(data, "pageDown")) {
			this.selectedIndex = Math.max(0, Math.min(this.rows.length - 1, this.selectedIndex + this.maxVisibleRows()));
			this.ensureVisible();
			this.invalidate();
			return;
		}

		if (matchesKey(data, "return") || matchesKey(data, "space")) {
			const row = this.rows[this.selectedIndex];
			if (!row) return;
			this.done({
				path: `${row.provider}/${row.modelId}`,
				reasoning: this.allReasoning ? row.reasoning : undefined,
			});
			return;
		}
	}

	private rowComparator(): (a: ModelRow, b: ModelRow) => number {
		const dir = this.sortDirection === "asc" ? 1 : -1;
		const column = this.sortColumn;
		return (a, b) => {
			const bySlug = a.slug.localeCompare(b.slug);
			const byReasoning = compareReasoningTiebreak(a, b);
			if (column === "model") return bySlug * dir || byReasoning;
			const missingLast = Number(a.aaSortValue < 0) - Number(b.aaSortValue < 0);
			return missingLast || (a.aaSortValue - b.aaSortValue) * dir || Number(a.aaLabel.startsWith("<")) - Number(b.aaLabel.startsWith("<")) || byReasoning || bySlug;
		};
	}

	private sortBy(column: SortColumn): void {
		if (this.sortColumn === column) {
			// Toggle direction
			this.sortDirection = this.sortDirection === "asc" ? "desc" : "asc";
		} else {
			this.sortColumn = column;
			this.sortDirection = column === "index" ? "desc" : "asc";
		}
		this.applySort();
	}

	private applySort(): void {
		const cmpFn = this.rowComparator();
		this.allRows.sort(cmpFn);
		this.rows.sort(cmpFn);

		this.selectedIndex = 0;
		this.scrollOffset = 0;
		this.invalidate();
	}

	private toggleAllReasoning(): void {
		this.allReasoning = !this.allReasoning;
		this.allRows = [...(this.allReasoning ? this.expandedRows : this.baseRows)];
		this.allRows.sort(this.rowComparator());
		this.applyFilters();
	}

	private toggleFreeOnly(): void {
		this.freeOnly = !this.freeOnly;
		this.applyFilters();
	}

	private toggleHideErrors(): void {
		this.hideErrors = !this.hideErrors;
		this.applyFilters();
	}

	/** Rebuild the visible rows from allRows under the active filters, keeping sort order. */
	private applyFilters(): void {
		this.rows = this.allRows.filter((r) =>
			(!this.freeOnly || r.isFree) && (!this.hideErrors || !this.hasRecentError(r)));
		this.selectedIndex = 0;
		this.scrollOffset = 0;
		this.invalidate();
	}

	private maxVisibleRows(): number {
		// Reserve lines for header (blank+header+separator+filter) + footer (blank+hint+separator)
		const overhead = 9;
		const available = this.terminalRows - overhead;
		// Clamp to sensible range: at least 5 rows, at most 30 so table stays readable on tall terminals
		const capped = Math.max(5, Math.min(30, available));
		return Math.min(this.rows.length, capped);
	}

	ensureVisible(): void {
		const maxVis = this.maxVisibleRows();
		if (this.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.selectedIndex;
		} else if (this.selectedIndex >= this.scrollOffset + maxVis) {
			this.scrollOffset = this.selectedIndex - maxVis + 1;
		}
	}

	invalidate(): void {
		this.cachedLines = undefined;
	}

	private hasRecentError(row: ModelRow): boolean {
		if (this.recentErrors.models.has(modelKey(row.provider, row.modelId))) return true;
		const sub = subProviderKey(row.provider, row.modelId);
		if (sub !== undefined && this.recentErrors.subProviders.has(sub)) return true;
		return tierHasRecentError(row.provider, row.modelId, this.recentErrors);
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

		const t = this.theme;
		const accent = (s: string) => t.fg("accent", s);
		const text = (s: string) => t.fg("text", s);
		const dim = (s: string) => t.fg("dim", s);
		const success = (s: string) => t.fg("success", s);
		const error = (s: string) => t.fg("error", s);

		const arrow = this.sortDirection === "asc" ? ">" : "<";

		const lines: string[] = [];
		const add = (s: string) => lines.push(truncateToWidth(s, width));

		// Column widths (visible character counts)
		const sep = " | ";
		const colIndex = Math.max(19, ...this.rows.map(row => visibleWidth(row.aaLabel)));
		const colMod = 10;
		const colReason = 9; // fits the "Reasoning" header; widest level name is "minimal"
		const fixedWidth = colIndex + colMod + 2 * sep.length + (this.allReasoning ? colReason + sep.length : 0);
		const colSlug = Math.max(5, Math.min(50, width - 2 - fixedWidth));
		const rowWidth = colSlug + fixedWidth;

		// ── Header ──
		add("");

		interface HeaderCellDef { label: string; col: SortColumn | null; width: number; align: "left" | "right" }
		const headerDefs: HeaderCellDef[] = [
			{ label: "Model", col: "model", width: colSlug, align: "left" },
			...(this.allReasoning ? [{ label: "Reasoning", col: null, width: colReason, align: "left" as const }] : []),
			{ label: "AA index", col: "index", width: colIndex, align: "right" },
			{ label: "Modalities", col: null, width: colMod, align: "left" },
		];

		const headerCells = headerDefs.map(({ label, col, width, align }) => {
			const isSorted = col !== null && this.sortColumn === col;
			const content = fitCell(isSorted ? label + success(arrow) : label, width, align);
			return isSorted ? accent(content) : dim(content);
		});
		add("  " + headerCells.join(sep));

		// Separator line
		add(dim("  " + "-".repeat(Math.min(width, rowWidth))));

		// ── Data rows (viewport with paging) ──
		const maxVisible = this.maxVisibleRows();
		const endIndex = Math.min(this.scrollOffset + maxVisible, this.rows.length);
		if (this.rows.length === 0) {
			add(dim("  (no models match filters — press f/e to toggle)"));
		} else {
			if (this.scrollOffset > 0) {
				add(dim(`  ↑ ${this.scrollOffset} more above`));
			}
			for (let i = this.scrollOffset; i < endIndex; i++) {
				const row = this.rows[i];
				const isSelected = i === this.selectedIndex;

				const cells = [fitCell(row.slug, colSlug, "left")];
				if (this.allReasoning) cells.push(fitCell(row.reasoning, colReason, "left"));
				cells.push(fitCell(row.aaLabel, colIndex, "right"), fitCell(row.inputModalities, colMod, "left"));
				const plainRow = cells.join(sep);

				if (this.hasRecentError(row)) {
					add((isSelected ? accent("> ") : "  ") + error(plainRow));
				} else if (isSelected) {
					add(accent("> " + plainRow));
				} else {
					add("  " + text(plainRow));
				}
			}
			if (endIndex < this.rows.length) {
				add(dim(`  ↓ ${this.rows.length - endIndex} more below`));
			}
		}

		// ── Footer ──
		add("");
		let scrollInfo: string;
		if (this.rows.length === 0) {
			scrollInfo = "0 models";
		} else if (this.rows.length > this.maxVisibleRows()) {
			scrollInfo = `${this.selectedIndex + 1}/${this.rows.length}`;
		} else {
			scrollInfo = `${this.rows.length} models`;
		}
		const sortDefs: [string, SortColumn][] = [
			["m", "model"],
			["a", "index"],
		];
		const sortHints = sortDefs
			.map(([key, col]) => (this.sortColumn === col ? accent(key) : dim(key)))
			.join("/");
		const filterHint = this.freeOnly ? accent("f") + dim(" free") : dim("f free");
		const errorFilterHint = this.hideErrors ? accent("e") + dim(" no errors") : dim("e no errors");
		const reasoningHint = this.allReasoning ? accent("r") + dim(" all levels") : dim("r all levels");
		add(
			dim("  ↑↓/jk PgUp/Dn navigate  •  ") +
				sortHints +
				dim(" sort  •  ") +
				filterHint +
				dim("  •  ") +
				errorFilterHint +
				dim("  •  ") +
				reasoningHint +
				dim(`  •  Enter select  •  q/Esc quit  •  ${scrollInfo}`),
		);
		add(dim("  " + "-".repeat(Math.min(width, rowWidth))));

		this.cachedLines = lines;
		this.cachedWidth = width;
		return lines;
	}
}

/**
 * Enabled (scoped) models from settings, restricted to what's available and
 * excluding virtual router models — shared by the table and the auto router.
 */
function getScopedModels(ctx: ExtensionContext): Model<Api>[] {
	const sm = SettingsManager.create(ctx.cwd);
	const allModels = ctx.modelRegistry.getAvailable();

	// Build a lookup by "provider/id"
	const modelLookup = new Map<string, (typeof allModels)[0]>();
	for (const m of allModels) {
		modelLookup.set(`${m.provider}/${m.id}`, m);
	}

	const globalSettings = sm.getGlobalSettings();
	const enabledPatterns = globalSettings.enabledModels;

	let matchedModels: typeof allModels;

	if (!enabledPatterns || enabledPatterns.length === 0) {
		matchedModels = allModels;
	} else {
		matchedModels = [];

		for (const pattern of enabledPatterns) {
			const [provider, modelId] = splitPath(pattern);
			if (!provider) continue;

			const key = `${provider}/${modelId}`;
			let model = modelLookup.get(key);

			if (!model) {
				model = allModels.find((m) => m.provider === provider && m.id === modelId);
			}

			if (model) {
				matchedModels.push(model);
			}
		}
	}

	// Virtual models cannot be routed to, so router/ is always excluded
	return matchedModels.filter((m) => !getSlug(m).startsWith("router/"));
}

/** Lowercased "provider/id" of every available model, scoped or not. */
function getCatalogIds(ctx: ExtensionContext): Set<string> {
	return new Set(ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`.toLowerCase()));
}

// ── Auto router (virtual model router/auto) ─────────────────────────────────
//
// Picks the top-ranked healthy model per request, using the same ranking and
// recent-error highlighting as the table:
//   - user request  → highest-AA row that is not red
//   - retry         → same, also excluding the models that failed in this run
//   - continuation  → stay on the previous model (prompt cache)
// Every user message re-evaluates from the top, so a top model that has
// recovered (its errors aged past the 1-hour window) is picked again.
// Falls back to the previous model, then the top row regardless of errors.
//
// The agent itself retries only the errors it takes for transient. After any
// other model error the run would end, so the extension drops the failed
// response and asks for one more request, which goes to the next model.
//

/** Cached ranked rows + errors, refreshed every route call with the AA cache. */
interface RankedSnapshot {
	rows: ModelRow[];
	errors: RecentModelErrors;
}

function loadRankedSnapshot(ctx: ExtensionContext): RankedSnapshot | null {
	// Reuse the AA data cache; never block a request on network. Errors rescan
	// each call so a failure that just hit the log turns rows red immediately.
	loadStaleCache();
	const models = getScopedModels(ctx);
	if (models.length === 0) return null;
	const rows = buildAllReasoningRows(models, aaModelData, getCatalogIds(ctx));
	if (rows.length === 0) return null;
	return { rows, errors: collectRecentModelErrors(Date.now()) };
}

function isHealthy(row: ModelRow, errors: RecentModelErrors): boolean {
	if (errors.models.has(modelKey(row.provider, row.modelId))) return false;
	const sub = subProviderKey(row.provider, row.modelId);
	if (sub !== undefined && errors.subProviders.has(sub)) return false;
	return !tierHasRecentError(row.provider, row.modelId, errors);
}

/**
 * Explyt's status bar replaces the selected model's name with the status
 * published under "fallback" (the contract of its built-in model-fallback
 * extension): the text must be exactly "⚠ fallback <name>".
 */
const FALLBACK_STATUS_KEY = "fallback";

function updateAutoStatus(ctx: ExtensionContext, model: Model<Api>, level: string): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(FALLBACK_STATUS_KEY, `⚠ fallback ${getSlug(model)} · ${level}`);
}

function isAutoModel(provider: string, id: string): boolean {
	return provider === "router" && id === "auto";
}

/** Models that failed since the run started; router/auto keeps off them until the next user message. */
interface RunFailures {
	errors: RecentModelErrors;
	/** Id of the model whose failure has not been answered with another model yet. */
	latest?: string;
}

/** The best row to try next: a healthy one first, then any whose model has not failed in this run. */
function pickRow(snapshot: RankedSnapshot, failed: RecentModelErrors): ModelRow | undefined {
	const untried = snapshot.rows.filter((r) => !failed.models.has(modelKey(r.provider, r.modelId)));
	return untried.find((r) => isHealthy(r, snapshot.errors) && isHealthy(r, failed)) ?? untried[0];
}

function routeAutoModel(request: ModelRouteRequest, ctx: ExtensionContext, run: RunFailures): ModelRoute {
	const previous = request.previous;
	const previousFailed = previous !== undefined && run.errors.models.has(modelKey(previous.model.provider, previous.model.id));
	// Tool follow-ups stay on the model that handled the turn (prompt cache), unless it has failed since.
	if ((request.reason === "continuation" || request.reason === "direct") && previous && !previousFailed) {
		updateAutoStatus(ctx, previous.model, previous.thinkingLevel ?? request.thinkingLevel);
		return { model: previous.model, thinkingLevel: previous.thinkingLevel ?? request.thinkingLevel };
	}

	const snapshot = loadRankedSnapshot(ctx);

	if (snapshot) {
		const pick = pickRow(snapshot, run.errors) ?? snapshot.rows[0];
		const model = ctx.modelRegistry.find(pick.provider, pick.modelId);
		if (model) {
			updateAutoStatus(ctx, model, pick.reasoning);
			if (ctx.hasUI && run.latest) {
				ctx.ui.notify(`Fallback: ${run.latest} → ${pick.slug} (${pick.reasoning})`, "warning");
			}
			run.latest = undefined;
			return { model, thinkingLevel: pick.reasoning as ModelRoute["thinkingLevel"] };
		}
	}

	// No ranking available (no models, empty rows): degrade to previous, else any available model.
	if (request.previous) {
		updateAutoStatus(ctx, request.previous.model, request.previous.thinkingLevel ?? request.thinkingLevel);
		return { model: request.previous.model, thinkingLevel: request.previous.thinkingLevel ?? request.thinkingLevel };
	}
	const anyModel = ctx.modelRegistry.getAvailable().find((m) => !getSlug(m).startsWith("router/"));
	if (anyModel) return { model: anyModel, thinkingLevel: request.thinkingLevel };
	throw new Error("router/auto: no available model with credentials");
}

//
// ── Extension registration ─────────────────────────────────────────────────
//
// Registers a command and a keyboard shortcut (Ctrl+Alt+F), both of which
// open the interactive scoped-models table. The shortcut is the primary
// entry point for most users.
//
// The flow:
//   1. Read enabled models from pi's settings (enabledModels)
//   2. Initialize AA data from cache (or fire background fetch)
//   3. Build and rank rows by AA Intelligence Index
//   4. Show the interactive table via ctx.ui.custom()
//   5. If user picks a model (Enter), switch to it via pi.setModel()
//

export default function (pi: ExtensionAPI) {
	pi.registerCommand("scoped-models-extra-info", {
		description:
			"Show scoped models with Artificial Analysis Intelligence Index and input modalities",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			await showScopedModelsTable(pi, ctx);
		},
	});

	pi.registerShortcut(Key.alt("e"), {
		description: "Open scoped models table",
		handler: async (ctx: ExtensionContext) => {
			await showScopedModelsTable(pi, ctx);
		},
	});

	const run: RunFailures = { errors: noModelErrors() };

	pi.registerVirtualModel({
		provider: "router",
		id: "auto",
		name: "Auto (top healthy by AA index)",
		// The level is chosen by the router per request, so the selected level is
		// meaningless here; "off"-only also hides the status bar's thinking item
		// for router/auto (it would show this formal level, not the routed one).
		thinkingLevels: ["off"],
		route: (request, ctx) => routeAutoModel(request, ctx, run),
	});

	pi.on("before_agent_start", () => {
		run.errors = noModelErrors();
		run.latest = undefined;
	});
	pi.on("message_end", (event) => {
		const message = event.message;
		// A request that could not be routed names router/auto itself; no model failed then.
		if (message.role !== "assistant" || message.stopReason !== "error" || isAutoModel(message.provider, message.model)) return;
		recordModelError(run.errors, message.provider, message.model, message.errorMessage);
		run.latest = message.model;
	});
	pi.on("agent_before_settle", (event, ctx) => {
		if (!ctx.model || !isAutoModel(ctx.model.provider, ctx.model.id)) return;
		const last = event.context.contextEntries.findLast((entry) => entry.messages.length > 0);
		const message = last?.messages.at(-1);
		if (!last || message?.role !== "assistant" || message.stopReason !== "error") return;
		// A context overflow is the agent's to compact; another model would get the same context.
		if (isContextOverflow(message) || !run.errors.models.has(modelKey(message.provider, message.model))) return;
		const snapshot = loadRankedSnapshot(ctx);
		if (!snapshot || !pickRow(snapshot, run.errors)) return;
		return {
			entries: [...event.entries, { type: "context_edit", targetId: last.sourceEntry.id, replacement: null }],
			continue: true,
		};
	});

	// The routed model is shown only while router/auto is selected. Explyt's own
	// model-fallback extension shares this key, so enable only one of the two.
	pi.on("model_select", (event, ctx) => {
		if (isAutoModel(event.model.provider, event.model.id)) return;
		ctx.ui.setStatus(FALLBACK_STATUS_KEY, undefined);
	});
	pi.on("session_start", (_event, ctx) => {
		loadTierBounds(ctx);
		ctx.ui.setStatus(FALLBACK_STATUS_KEY, undefined);
	});
}

async function showScopedModelsTable(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("Command requires interactive mode", "error");
		return;
	}

	const matchedModels = getScopedModels(ctx);
	if (matchedModels.length === 0) {
		ctx.ui.notify("No available models found", "warning");
		return;
	}

	await initAAData(ctx, matchedModels);

	const catalog = getCatalogIds(ctx);
	const rows = buildRows(matchedModels, aaModelData, pi.getThinkingLevel(), catalog);
	const expandedRows = buildAllReasoningRows(matchedModels, aaModelData, catalog);
	const recentErrors = collectRecentModelErrors(Date.now());

	// Pre-select the currently active model at the current thinking level, if present
	let initialIndex = 0;
	if (ctx.model) {
		const currentSlug = `${ctx.model.provider}/${ctx.model.id}`;
		const currentLevel = pi.getThinkingLevel();
		let found = expandedRows.findIndex((r) => r.slug === currentSlug && r.reasoning === currentLevel);
		if (found < 0) found = expandedRows.findIndex((r) => r.slug === currentSlug);
		if (found >= 0) initialIndex = found;
	}

	// Show interactive table — pass terminal height so table can page and fit on screen
	const selection = await ctx.ui.custom<TableSelection | undefined>(
		(tui, theme, _kb, done) => {
			const termRows =
				(tui as unknown as { terminal?: { rows?: number } })?.terminal?.rows ??
				(typeof process !== "undefined" ? (process.stdout as unknown as { rows?: number })?.rows : undefined) ??
				30;
			const table = new ExtraInfoTable(rows, expandedRows, recentErrors, theme, done, termRows);
			table.selectedIndex = initialIndex;
			table.ensureVisible();
			return table;
		},
	);

	// If user selected a model (Enter/Space), switch to it
	if (selection) {
		const [provider, modelId] = splitPath(selection.path);

		const model = ctx.modelRegistry.find(provider, modelId);
		if (model) {
			const ok = await pi.setModel(model);
			if (ok) {
				// setModel re-clamps the thinking level, so apply the row's level after it
				if (selection.reasoning) {
					pi.setThinkingLevel(selection.reasoning as ReturnType<typeof pi.getThinkingLevel>);
				}
				const levelNote = selection.reasoning ? ` (reasoning: ${selection.reasoning})` : "";
				ctx.ui.notify(`✓ Switched to ${provider}/${modelId}${levelNote}`, "info");
			} else {
				ctx.ui.notify(`✗ No API key available for ${provider}/${modelId}`, "error");
			}
		} else {
			ctx.ui.notify(`✗ Model ${selection.path} not found in registry`, "error");
		}
	}
}

//
// ── Row building ───────────────────────────────────────────────────────────
//
// Build display rows for the session's requested thinking level.
//

function buildRows(
	models: {
		provider: string;
		id: string;
		name: string;
		cost: { input: number | null; output: number | null; cacheRead: number; cacheWrite: number } | null | undefined;
		input: string[] | null | undefined;
	}[],
	aaModelData: AAModelLevels | null,
	thinkingLevel: string,
	catalog: ReadonlySet<string>,
): ModelRow[] {
	const rows: ModelRow[] = [];

	for (const model of models) {
		const { score, label } = aaModelData
			? getIndexForModel(model.provider, model.id, thinkingLevel, aaModelData, catalog)
			: { score: -1, label: "—" };
		rows.push({
			slug: getSlug(model),
			aaSortValue: score,
			aaLabel: label,
			inputModalities: getInputModalitiesLabel(model.input as string[] | null | undefined),
			provider: model.provider,
			modelId: model.id,
			isFree: isFreeModelLocal(model as any),
			reasoning: thinkingLevel,
		});
	}

	return rows.sort((a, b) => b.aaSortValue - a.aaSortValue || Number(a.aaLabel.startsWith("<")) - Number(b.aaLabel.startsWith("<")) || a.slug.localeCompare(b.slug));
}

/** One row per model per supported reasoning level, each scored at its own level. */
function buildAllReasoningRows(models: Model<Api>[], aaModelData: AAModelLevels | null, catalog: ReadonlySet<string>): ModelRow[] {
	const rows: ModelRow[] = [];

	for (const model of models) {
		for (const level of getSupportedThinkingLevels(model)) {
			const { score, label } = aaModelData
				? getIndexForModel(model.provider, model.id, level, aaModelData, catalog)
				: { score: -1, label: "—" };
			rows.push({
				slug: getSlug(model),
				aaSortValue: score,
				aaLabel: label,
				inputModalities: getInputModalitiesLabel(model.input),
				provider: model.provider,
				modelId: model.id,
				isFree: isFreeModelLocal(model),
				reasoning: level,
			});
		}
	}

	return rows.sort((a, b) => b.aaSortValue - a.aaSortValue || Number(a.aaLabel.startsWith("<")) - Number(b.aaLabel.startsWith("<")) || compareReasoningTiebreak(a, b) || a.slug.localeCompare(b.slug));
}
