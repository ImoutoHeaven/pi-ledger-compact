import { type Static, type TSchema, Type } from "typebox";
import {
	FOLDED_CHANGES_HEADING,
	MAX_HISTORY_PAGE_SIZE,
	MAX_HISTORY_SEARCH_QUERIES,
	MAX_SOURCE_QUOTE_LENGTH,
	MAX_SOURCE_REFERENCES,
} from "./constants.ts";
import type { ParameterSchema, WithoutNulls } from "./types.ts";

/** A string enum as `{ type: "string", enum }`, which providers without anyOf/const support accept. */
export function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

/**
 * An optional parameter that also accepts null. Endpoints that enforce strict function calling make
 * every parameter required, so the model sends null for a parameter it leaves out; each tool's
 * prepareArguments removes those nulls before pi validates the arguments.
 */
export function optional<T extends TSchema>(schema: T) {
	// A type list, unlike a union with null, keeps TypeBox conversion from turning invalid values into null.
	const json = schema as unknown as { type: string; enum?: unknown[] };
	return Type.Optional(Type.Unsafe<Static<T> | null>({ ...json, type: [json.type, "null"], ...(json.enum ? { enum: [...json.enum, null] } : {}) }));
}

/**
 * Removes null from declared optional parameters and rejects null for required parameters and list
 * items, which pi's argument conversion would otherwise turn into a string. Undeclared keys
 * stay for pi's validation.
 */
export function withoutNulls(value: unknown, schema: ParameterSchema, error: (message: string) => Error, path = ""): unknown {
	if (Array.isArray(value)) {
		const items = schema.items;
		if (!items) return value;
		return value.map((item, index) => {
			if (item === null) throw error(`${path}[${index}] cannot be null`);
			return withoutNulls(item, items, error, `${path}[${index}]`);
		});
	}
	if (!value || typeof value !== "object" || !schema.properties) return value;
	const properties = schema.properties;
	return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
		if (!Object.hasOwn(properties, key)) return [[key, item]];
		const itemPath = path ? `${path}.${key}` : key;
		if (item === null) {
			if (schema.required?.includes(key)) throw error(`${itemPath} cannot be null`);
			return [];
		}
		return [[key, withoutNulls(item, properties[key], error, itemPath)]];
	}));
}

export function preparedArguments<T extends TSchema>(schema: T, error: (message: string) => Error) {
	return (args: unknown) => withoutNulls(args, schema as ParameterSchema, error) as Static<T>;
}

/**
 * pi's argument coercion turns a malformed "", 0 or false into null for a nullable parameter. Prepared
 * arguments carry no nulls, so a null that reaches a tool marks such a value and is rejected.
 */
export function preparedParameters<T>(params: T, error: (message: string) => Error): WithoutNulls<T> {
	const nullPath = (value: unknown, path: string): string | undefined => {
		if (value === null) return path;
		if (!value || typeof value !== "object") return undefined;
		for (const [key, item] of Object.entries(value)) {
			const found = nullPath(item, path ? `${path}.${key}` : key);
			if (found !== undefined) return found;
		}
		return undefined;
	};
	const path = nullPath(params, "");
	if (path !== undefined) throw error(`${path || "parameters"} has a value of the wrong type`);
	return params as WithoutNulls<T>;
}

export const checkpointParameters = Type.Object({
	ledger: optional(Type.String({ description: "Complete current working state, replacing the saved one (<=65536 UTF-8 bytes and the token budget). Use either ledger or edits." })),
	edits: optional(Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }, { additionalProperties: false }), {
		description: `Exact non-overlapping replacements in the saved state (latest checkpoint plus any "${FOLDED_CHANGES_HEADING}" sections); each oldText must occur once. Merge multiple folded sections with a complete ledger. Use either ledger or edits.`,
	})),
	sourceQuotes: optional(
		Type.Array(Type.String({ minLength: 1, maxLength: MAX_SOURCE_QUOTE_LENGTH }), {
			maxItems: MAX_SOURCE_REFERENCES,
			description: "Exact phrases copied from earlier messages locating key evidence, most important first (case-sensitive; any whitespace run matches any other). Omitted or null keeps up to 8 saved references on ledger and edits; non-empty replaces (alone keeps saved state); [] with ledger or edits clears them. Unmatched phrases are reported and the save succeeds.",
		}),
	),
	compact: optional(StringEnum(["continue", "stop"] as const, {
		description: "Also compact your context onto this save (with ledger or edits): continue right after this tool batch, or stop after your final reply.",
	})),
}, { additionalProperties: false });

export const historyKindSchema = StringEnum(["user_input", "assistant_text", "tool_call", "tool_result", "checkpoint", "compaction_delta", "metadata"] as const);
export const historyFilterSchema = Type.Object({
	kinds: optional(Type.Array(historyKindSchema, { minItems: 1, maxItems: 7 })),
	excludeKinds: optional(Type.Array(historyKindSchema, { minItems: 1, maxItems: 7 })),
	toolNames: optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 32, description: "Exact tool names; matches their calls and results." })),
	statuses: optional(Type.Array(StringEnum(["received", "requested", "completed", "failed", "saved", "committed", "metadata"] as const), { minItems: 1, maxItems: 7 })),
	windowIds: optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 32, description: "Window IDs from history_list_windows." })),
	afterEntryId: optional(Type.String({ minLength: 1, description: "Only entries after this entry." })),
	beforeEntryId: optional(Type.String({ minLength: 1, description: "Only entries before this entry." })),
	hasImage: optional(Type.Boolean({ description: "Filter by presence of images." })),
	includeMaintenance: optional(Type.Boolean({ description: "Include maintenance traffic and extension-private custom entries (default false)." })),
}, { additionalProperties: false, description: "AND across fields, OR within; excludeKinds overrides kinds." });
export const historyProjectionSchema = StringEnum(["references", "text", "images", "all"] as const, { description: "Output: all (text + image refs, default), text, images, references (metadata only)." });

export const historyPageFields = {
	truncate: optional(Type.Boolean({ description: "false bypasses default output budget; limit, maxChars, length still apply." })),
	cursor: optional(Type.String({ minLength: 1, description: "nextCursor from previous page; keep same args." })),
	limit: optional(Type.Integer({ minimum: 1, maximum: MAX_HISTORY_PAGE_SIZE, description: "Max results per page (default 20)." })),
	order: optional(StringEnum(["newest", "oldest"] as const, { description: "Default newest (oldest for exchange/neighbors)." })),
};

export const historyItemFields = {
	...historyPageFields,
	filter: optional(historyFilterSchema),
	projection: optional(historyProjectionSchema),
	maxChars: optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Preview length per entry (default 256)." })),
};

export const historyListItemsParameters = Type.Object(historyItemFields, { additionalProperties: false });
export const historyListWindowsParameters = Type.Object({ ...historyPageFields, filter: optional(historyFilterSchema) }, { additionalProperties: false });
export const historySearchParameters = Type.Object({
	...historyItemFields,
	query: optional(Type.String({ minLength: 1, description: "Literal text to find. Use either query or queries." })),
	queries: optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_HISTORY_SEARCH_QUERIES, description: "OR literal texts (<=8192 UTF-8 bytes total); hits list matched 0-based indexes." })),
	caseSensitive: optional(Type.Boolean({ description: "Match letter case exactly (default false)." })),
}, { additionalProperties: false });
export const historyReadItemParameters = Type.Object({
	entryId: Type.String({ minLength: 1 }),
	view: optional(StringEnum(["entry", "image"] as const)),
	contentIndex: optional(Type.Integer({ minimum: 0 })),
	projection: optional(historyProjectionSchema),
	offset: optional(Type.Integer({ minimum: 0 })),
	length: optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
}, { additionalProperties: false });
export const historyReadParameters = Type.Object({
	items: optional(Type.Array(historyReadItemParameters, { minItems: 1, maxItems: MAX_HISTORY_PAGE_SIZE, description: "view=many: entry or image reads, returned in order." })),
	snapshotThrough: optional(Type.String({ minLength: 1, description: "view=many continuation: copy from nextRead." })),
	entryId: optional(Type.String({ minLength: 1, description: "Entry to read; view=many uses items instead." })),
	view: optional(StringEnum(["entry", "image", "exchange", "neighbors", "many"] as const, { description: "entry (default), image, exchange (call + results), neighbors (surrounding entries), or many (items)." })),
	contentIndex: optional(Type.Integer({ minimum: 0, description: "0-based block/call index (required for image; optional for entry/exchange)." })),
	projection: optional(historyProjectionSchema),
	offset: optional(Type.Integer({ minimum: 0, description: "entry start in UTF-16 units (default 0)." })),
	length: optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "entry UTF-16 length (default 65536; truncate=false reads to end)." })),
	before: optional(Type.Integer({ minimum: 0, maximum: 20, description: "neighbors before anchor (default 2)." })),
	after: optional(Type.Integer({ minimum: 0, maximum: 20, description: "neighbors after anchor (default 2)." })),
	...historyPageFields,
}, { additionalProperties: false });

export type CheckpointParameters = WithoutNulls<Static<typeof checkpointParameters>>;
export type HistoryReadParameters = WithoutNulls<Static<typeof historyReadParameters>>;
export type HistoryListItemsParameters = WithoutNulls<Static<typeof historyListItemsParameters>>;
export type HistoryListWindowsParameters = WithoutNulls<Static<typeof historyListWindowsParameters>>;
