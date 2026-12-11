import { createHash } from "node:crypto";
import {
	estimateTokens,
	type ContextEditEntry,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_ENTRY_TYPE,
	DEFAULT_LEDGER_TOKEN_LIMIT,
	HISTORY_KINDS,
	MAX_HISTORY_IDENTIFIER_LENGTH,
	MAX_HISTORY_PAGE_SIZE,
	MAX_HISTORY_QUERY_DISPLAY_LENGTH,
} from "./constants.ts";
import type {
	CheckpointHistoryDetails,
	HistoryCursor,
	HistoryEntryView,
	HistoryFilter,
	HistoryKind,
	HistoryPageTool,
	HistoryPart,
	HistoryPayloadReference,
	HistoryProjection,
	HistoryScope,
	MessageLike,
} from "./types.ts";
import type { HistoryListWindowsParameters, HistoryReadParameters } from "./schema.ts";
import {
	encodedPayloadBytes,
	historyCursorError,
	historyEntryReference,
	historyValidationError,
	isMaintenanceToolName,
	payloadReference,
	safeJson,
} from "./primitives.ts";
import {
	ledgerCapacityError,
	ledgerTokenEstimate,
	positiveIntegerEnv,
} from "./config.ts";
import {
	contentText,
	entryMessage,
	historyExecutionStatus,
	isForeignCustomEntry,
	messageHeader,
	messageToolCallIds,
	messageToolResultId,
	renderEntry,
} from "./projection.ts";
import {
	deltaForCompaction,
	initialWindowId,
	inputRecordSummary,
	isLedgerCompactionDetails,
	latestLedgerCompaction,
	parseAgentCheckpoint,
} from "./state-validation.ts";

export function historyBlockText(block: any, entryId: string, index: number, projection: HistoryProjection): string {
	if (block?.type === "image") return projection === "text" ? "" :
		`[image mimeType=${block.mimeType ?? "unknown"} bytes=${encodedPayloadBytes(block.data)} ref=${payloadReference(entryId, index)}]`;
	return contentText([block], entryId);
}

export function historyParts(entry: SessionEntry, filter: HistoryFilter): HistoryPart[] {
	const accepts = (kind: HistoryKind, toolName?: string) =>
		(!filter.kinds || filter.kinds.includes(kind)) && !filter.excludeKinds?.includes(kind) &&
		(!filter.toolNames || (toolName !== undefined && filter.toolNames.includes(toolName))) &&
		(filter.includeMaintenance === true || !isMaintenanceToolName(toolName));
	const message = entryMessage(entry);
	if (message?.role === "user" || message?.role === "toolResult") {
		const kind = message.role === "user" ? "user_input" : "tool_result";
		if (!accepts(kind, message.toolName)) return [];
		const base = { kind: kind as HistoryKind, toolName: message.toolName, toolCallId: message.toolCallId };
		return Array.isArray(message.content) && message.content.length > 0
			? message.content.map((block: any, index: number) => ({ ...base, contentIndex: index, text: (projection) => historyBlockText(block, entry.id, index, projection) }))
			: [{ ...base, readOffset: messageHeader(entry as Extract<SessionEntry, { type: "message" }>).length, text: () => contentText(message.content, entry.id) }];
	}
	if (message?.role === "assistant") {
		if (!Array.isArray(message.content) || message.content.length === 0) return accepts("metadata") ? [{ kind: "metadata", text: () => renderEntry(entry) }] : [];
		return message.content.flatMap((block: any, index: number) => {
			const kind: HistoryKind = block?.type === "text" ? "assistant_text" : block?.type === "toolCall" ? "tool_call" : "metadata";
			const toolName = kind === "tool_call" ? block.name : undefined;
			if (!accepts(kind, toolName)) return [];
			return [{ kind, contentIndex: index, toolName, toolCallId: kind === "tool_call" ? block.id : undefined,
				text: (projection: HistoryProjection) => historyBlockText(block, entry.id, index, projection) }];
		});
	}
	if (entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE) {
		return accepts("checkpoint") ? [{ kind: "checkpoint", exactOffset: false, text: () => parseAgentCheckpoint(entry.data)?.ledger ?? "" }] : [];
	}
	if (entry.type === "compaction" && isLedgerCompactionDetails(entry.details) && entry.details.delta.status === "generated") {
		const delta = entry.details.delta.record;
		return accepts("compaction_delta") ? [{ kind: "compaction_delta", exactOffset: false, text: () => delta.ledger }] : [];
	}
	if (isForeignCustomEntry(entry) && filter.includeMaintenance !== true) return [];
	if (!accepts("metadata")) return [];
	return [{ kind: "metadata", text: (projection) => {
		if (projection === "text" && (entry.type === "context_edit" || entry.type === "custom_message")) return projectedHistoryEntry(entry, projection);
		return renderEntry(entry);
	} }];
}

export function historyPartText(parts: HistoryPart[], projection: HistoryProjection): string {
	return parts.map((part) => part.text(projection)).join("\n");
}

export function selectedHistoryEntry(entry: SessionEntry, index: number, windowId: string, filter: HistoryFilter, bounds: { after: number; before: number }) {
	if (index <= bounds.after || index >= bounds.before || (filter.windowIds && !filter.windowIds.includes(windowId))) return undefined;
	if (filter.statuses && !filter.statuses.includes(historyExecutionStatus(entry))) return undefined;
	const parts = historyParts(entry, filter);
	if (parts.length === 0) return undefined;
	const payloads = imagePayloads(entry);
	if (filter.hasImage !== undefined && (payloads.length > 0) !== filter.hasImage) return undefined;
	return { parts, payloads };
}

export function historyRole(entry: SessionEntry): string {
	if (entry.type === "message") return (entry.message as MessageLike).role ?? entry.type;
	return entry.type;
}

export function originalContentArray(entry: SessionEntry): unknown[] | undefined {
	const content = entry.type === "message"
		? (entry.message as MessageLike).content
		: entry.type === "custom_message"
			? entry.content
			: entry.type === "context_edit"
				? entry.replacement?.content
				: undefined;
	return Array.isArray(content) ? content : undefined;
}

export function imagePayloads(entry: SessionEntry): HistoryPayloadReference[] {
	const content = originalContentArray(entry);
	if (!content) return [];
	return content.flatMap((block: any, index: number) => {
		if (block?.type !== "image") return [];
		return [
			{
				kind: "image" as const,
				mimeType: typeof block.mimeType === "string" ? block.mimeType : "unknown",
				bytes: encodedPayloadBytes(block.data),
				reference: payloadReference(entry.id, index),
			},
		];
	});
}

export function branchWindowIds(entries: SessionEntry[], ctx: ExtensionContext, endIndex = entries.length - 1): string[] {
	const windowIds = entries.map(() => initialWindowId(ctx));
	for (const compaction of entries) {
		if (compaction.type !== "compaction" || !isLedgerCompactionDetails(compaction.details)) continue;
		const compactionIndex = entries.findIndex((entry) => entry.id === compaction.id);
		if (compactionIndex > endIndex) continue;
		const firstKeptIndex = entries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		const start = firstKeptIndex >= 0 ? firstKeptIndex : compactionIndex;
		if (start < 0) continue;
		for (let index = start; index <= endIndex && index < windowIds.length; index++) windowIds[index] = compaction.details.windowId;
	}
	return windowIds;
}

export function historyViewAt(entries: SessionEntry[], ctx: ExtensionContext, index: number, projection: HistoryProjection, contentIndex?: number): HistoryEntryView {
	const entry = entries[index];
	const windowIds = branchWindowIds(entries, ctx);
	let text = projectedHistoryEntry(entry, projection, contentIndex);
	const edits = entries.filter((candidate): candidate is ContextEditEntry => candidate.type === "context_edit" && candidate.targetId === entry.id);
	if (edits.length > 0 && contentIndex === undefined && (projection === "all" || projection === "text")) {
		text += `\nContext edit history (body above is the original log record):\n${edits.map((edit) => `${historyEntryReference(edit.id)}: ${edit.replacement === null ? "omission" : "replacement"}`).join("\n")}`;
	}
	const delta = entry.type === "compaction" ? deltaForCompaction(entry, entries) : undefined;
	if (entry.type === "compaction" && isLedgerCompactionDetails(entry.details) && contentIndex === undefined && (projection === "all" || projection === "text")) {
		const { generationFailures: _diagnostics, ...recoveryDetails } = entry.details;
		text += `\nCompaction recovery details:\n${safeJson(recoveryDetails)}`;
	}
	if (delta && delta.entryId === entry.id && contentIndex === undefined && (projection === "all" || projection === "text")) {
		const positions = new Map(entries.map((entry, index) => [entry.id, index]));
		const coverage = delta.data.inputCoverage;
		const browsing = [
			...coverage.omittedRanges.map((range) => {
				const from = positions.get(range.fromEntryId);
				const to = positions.get(range.toEntryId);
				if (from === undefined || to === undefined || !entries[to + 1]) return { ...range, inputForm: "omitted", error: "range unavailable on this branch" };
				return { ...range, inputForm: "omitted", tool: "history_list_items", arguments: { filter: { includeMaintenance: true, ...(from > 0 ? { afterEntryId: entries[from - 1].id } : {}), beforeEntryId: entries[to + 1].id }, order: "oldest", projection: "references" } };
			}),
			...coverage.projections.map((part) => ({ entryId: part.entryId, inputForm: part.kind, tool: "history_read", arguments: { entryId: part.editEntryId ?? part.entryId } })),
		];
		text += `\nInput record browse calls (inclusive recorded ranges, exclusive query bounds):\n${safeJson(browsing)}`;
	}
	return {
		entry,
		text,
		role: historyRole(entry),
		windowId: windowIds[index],
		executionStatus: historyExecutionStatus(entry),
		payloads: projection === "images" || projection === "all" ? imagePayloads(entry).filter((payload) => contentIndex === undefined || payload.reference === payloadReference(entry.id, contentIndex)) : [],
	};
}

export function historyContinueLine(tool: HistoryPageTool, nextCursor: string | null, budgetReached: boolean): string[] {
	return nextCursor === null ? [] : [`More results${budgetReached ? " (output budget reached)" : ""}: call ${tool} again with the same arguments and cursor: ${nextCursor}`];
}

/** One-line identity of a history entry for tool output. */
export function historyEntryLine(entryId: string, role: string, status: string): string {
	return `entry: ${entryId} (${role}, ${status})`;
}

/** Model-facing lines for checkpoint, delta and tool metadata of one history entry. */
export function historyMetadataLines(metadata: Record<string, unknown>): string[] {
	const lines: string[] = [];
	if (typeof metadata.checkpointEntryId === "string") {
		lines.push(`checkpoint: ${metadata.active ? "current" : "earlier version"}`);
		if (typeof metadata.recoveryIssue === "string") lines.push(`checkpoint issue: ${metadata.recoveryIssue}`);
	}
	if (typeof metadata.deltaCompactionEntryId === "string") {
		const scope = metadata.scope as HistoryScope;
		lines.push(`delta: ${metadata.active ? "current" : "earlier version"}; base checkpoint ${metadata.baseCheckpointEntryId ?? "none"}; covers entries after ${scope.afterEntryId ?? "branch start"} through ${scope.throughEntryId ?? "branch start"}`);
	}
	if (Array.isArray(metadata.toolCalls)) {
		const calls = (metadata.toolCalls as Array<{ id?: string; name?: string; contentIndex?: number }>).map((call) => `${call.name} (call ${call.id}, contentIndex ${call.contentIndex})`);
		const omitted = typeof metadata.omittedToolCalls === "number" && metadata.omittedToolCalls > 0 ? `; ${metadata.omittedToolCalls} more in the entry` : "";
		lines.push(`tool calls: ${calls.join(", ")}${omitted}`);
	}
	if (typeof metadata.toolName === "string") lines.push(`tool result: ${metadata.toolName} (call ${metadata.toolCallId})`);
	return lines;
}

export function payloadSummary(payloads: HistoryPayloadReference[]): string {
	return payloads.map((payload) => `image: ${payload.reference} (${payload.mimeType}, ${payload.bytes} bytes; load with history_read view=image)`).join("\n");
}

export function historyResultTokens(content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>): number {
	const joinedText = content.filter((block): block is { type: "text"; text: string } => block.type === "text").map((block) => block.text).join("\n");
	return Math.max(
		content.reduce((sum, block) => sum + (block.type === "text" ? ledgerTokenEstimate(block.text) : 0), 0),
		ledgerTokenEstimate(joinedText),
		estimateTokens({ role: "toolResult", toolCallId: "history", toolName: "history_read", content, isError: false, timestamp: 0 }),
	);
}

export function estimatedOutputTokens(text: string): number {
	return ledgerTokenEstimate(text);
}

export function historyObject(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw historyValidationError(`${label} must be an object`);
	const unknown = Object.keys(value).find((key) => !keys.includes(key));
	if (unknown) throw historyValidationError(`unknown ${label} field: ${unknown}`);
}

export function normalizedHistoryFilter(value: unknown): HistoryFilter {
	if (value === undefined) return { includeMaintenance: false };
	historyObject(value, ["kinds", "excludeKinds", "toolNames", "statuses", "windowIds", "afterEntryId", "beforeEntryId", "hasImage", "includeMaintenance"], "filter");
	const result: Record<string, unknown> = { includeMaintenance: false };
	for (const key of ["kinds", "excludeKinds", "toolNames", "statuses", "windowIds"] as const) {
		const values = value[key];
		if (values === undefined) continue;
		const allowed = key === "kinds" || key === "excludeKinds" ? [...HISTORY_KINDS] : key === "statuses" ? ["received", "requested", "completed", "failed", "saved", "committed", "metadata"] : undefined;
		if (!Array.isArray(values) || values.length === 0 || values.length > (allowed?.length ?? 32) || values.some((item) => typeof item !== "string" || item.length === 0 || item.length > MAX_HISTORY_IDENTIFIER_LENGTH || (allowed && !allowed.includes(item)))) {
			throw historyValidationError(`filter.${key} must contain bounded supported values`);
		}
		result[key] = [...new Set(values)].sort();
	}
	for (const key of ["afterEntryId", "beforeEntryId"] as const) {
		if (value[key] === undefined) continue;
		if (typeof value[key] !== "string" || value[key].length === 0 || value[key].length > MAX_HISTORY_IDENTIFIER_LENGTH) throw historyValidationError(`filter.${key} must be a bounded entry ID`);
		result[key] = value[key];
	}
	for (const key of ["hasImage", "includeMaintenance"] as const) {
		if (value[key] === undefined) continue;
		if (typeof value[key] !== "boolean") throw historyValidationError(`filter.${key} must be a boolean`);
		result[key] = value[key];
	}
	return result as HistoryFilter;
}

export function historyProjection(value: unknown): HistoryProjection {
	if (value === undefined) return "all";
	if (value !== "references" && value !== "text" && value !== "images" && value !== "all") throw historyValidationError("projection must be references, text, images, or all");
	return value;
}

export function historyFilterBounds(entries: SessionEntry[], filter: HistoryFilter, ctx: ExtensionContext): { after: number; before: number } {
	const starts = historyWindowStarts(entries, ctx);
	if (filter.windowIds?.some((id) => !starts.has(id))) throw historyValidationError("filter.windowIds includes a window outside the branch snapshot");
	const position = (id: string | undefined, fallback: number) => {
		if (id === undefined) return fallback;
		const index = entries.findIndex((entry) => entry.id === id);
		if (index < 0) throw historyValidationError(`range entry ${id} is outside the branch snapshot`);
		return index;
	};
	const after = position(filter.afterEntryId, -1);
	const before = position(filter.beforeEntryId, entries.length);
	if (after >= before) throw historyValidationError("afterEntryId must precede beforeEntryId");
	return { after, before };
}

export function displayedHistoryQuery(query: string): string {
	return query.length <= MAX_HISTORY_QUERY_DISPLAY_LENGTH ? query : `${query.slice(0, MAX_HISTORY_QUERY_DISPLAY_LENGTH)}…`;
}

export function historyFilterKey(value: unknown): string {
	return createHash("sha256").update(safeJson(value), "utf8").digest("hex");
}

export function encodeHistoryCursor(
	after: string,
	through: string | null,
	filterKey: string,
): string {
	return JSON.stringify({ version: 4, after, through, filterKey });
}

export function decodeHistoryCursor(value: string, tool: HistoryPageTool = "history_search"): HistoryCursor {
	try {
		const parsed = JSON.parse(value) as Record<string, unknown>;
		if (
			parsed.version !== 4 ||
			typeof parsed.after !== "string" ||
			parsed.after.length === 0 ||
			typeof parsed.filterKey !== "string" ||
			!/^[0-9a-f]{64}$/.test(parsed.filterKey)
		) {
			throw new Error("invalid cursor shape");
		}
		if (parsed.through !== null && typeof parsed.through !== "string") throw new Error("invalid cursor snapshot");
		return {
			version: 4,
			after: parsed.after,
			through: parsed.through as string | null,
			filterKey: parsed.filterKey,
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw historyCursorError(`cursor is invalid: ${reason}`, tool);
	}
}

export function historySnapshot(entries: SessionEntry[], toolCallId?: string): { through: string | null; endIndex: number } {
	if (toolCallId) {
		let invocationIndex = -1;
		for (let index = entries.length - 1; index >= 0; index--) {
			if (entries[index].type === "message" && messageToolCallIds(entries[index]).includes(toolCallId)) {
				invocationIndex = index;
				break;
			}
		}
		if (invocationIndex >= 0) {
			return { through: entries[invocationIndex - 1]?.id ?? null, endIndex: invocationIndex - 1 };
		}
	}
	return { through: entries.at(-1)?.id ?? null, endIndex: entries.length - 1 };
}

export function historyRelatedEntries(entries: SessionEntry[], params: HistoryReadParameters) {
	const anchor = entries.findIndex((entry) => entry.id === params.entryId);
	if (anchor < 0) throw historyValidationError("entry is not on the current branch snapshot");
	const entryIds = new Set<string>();
	const callIds = new Set<string>();
	let callEntryId: string | undefined;
	if (params.view === "neighbors") {
		const beforeLimit = params.before ?? 2;
		const afterLimit = params.after ?? 2;
		const beforeEntries: SessionEntry[] = [];
		for (let index = anchor - 1; index >= 0 && beforeEntries.length < beforeLimit; index--) {
			if (!isForeignCustomEntry(entries[index])) beforeEntries.push(entries[index]);
		}
		const afterEntries: SessionEntry[] = [];
		for (let index = anchor + 1; index < entries.length && afterEntries.length < afterLimit; index++) {
			if (!isForeignCustomEntry(entries[index])) afterEntries.push(entries[index]);
		}
		const collected = [...beforeEntries.reverse(), entries[anchor], ...afterEntries];
		for (const entry of collected) entryIds.add(entry.id);
		return { entryIds, callIds, callEntryId, summary: { view: "neighbors", anchorEntryId: params.entryId, entryCount: collected.length } };
	}
	let callIndex = anchor;
	const resultId = messageToolResultId(entries[anchor]);
	if (resultId !== undefined) {
		if (params.contentIndex !== undefined) throw historyValidationError("contentIndex selects a tool call, not a result block, in exchange view");
		callIds.add(resultId);
		callIndex--;
		while (callIndex >= 0 && !messageToolCallIds(entries[callIndex]).includes(resultId)) callIndex--;
	} else {
		const message = entryMessage(entries[anchor]);
		if (message?.role !== "assistant" || !Array.isArray(message.content)) throw historyValidationError("exchange view requires a tool invocation or result entry");
		for (const [index, block] of message.content.entries()) {
			if (block?.type === "toolCall" && typeof block.id === "string" && (params.contentIndex === undefined || params.contentIndex === index)) callIds.add(block.id);
		}
		if (callIds.size === 0) throw historyValidationError("exchange selection contains no tool calls");
	}
	if (callIndex < 0) {
		entryIds.add(entries[anchor].id);
		return { entryIds, callIds, callEntryId, summary: { view: "exchange", anchorEntryId: params.entryId, missingCall: true, resultCount: 1 } };
	}
	callEntryId = entries[callIndex].id;
	entryIds.add(callEntryId);
	const open = new Set(callIds);
	const answered = new Set<string>();
	for (let index = callIndex + 1; index < entries.length && open.size > 0; index++) {
		const entry = entries[index];
		for (const reused of messageToolCallIds(entry)) open.delete(reused);
		const id = messageToolResultId(entry);
		if (id !== undefined && open.has(id)) { entryIds.add(entry.id); answered.add(id); }
	}
	return { entryIds, callIds, callEntryId, summary: { view: "exchange", anchorEntryId: params.entryId, callEntryId, callCount: callIds.size,
		resultCount: entryIds.size - 1, missingCall: false, missingResultCount: callIds.size - answered.size } };
}

export function projectedHistoryEntry(entry: SessionEntry, projection: HistoryProjection, contentIndex?: number): string {
	const content = originalContentArray(entry);
	if (contentIndex !== undefined) {
		if (!content || contentIndex >= content.length) throw historyValidationError("contentIndex is outside the original content array");
		return projection === "references" || projection === "images" ? "" : historyBlockText(content[contentIndex], entry.id, contentIndex, projection);
	}
	if (projection === "references" || projection === "images") return "";
	if (projection === "all" || !content) return renderEntry(entry);
	const textContent = content.filter((block: any) => block?.type !== "image");
	if (entry.type === "message") return renderEntry({ ...entry, message: { ...entry.message, content: textContent } } as SessionEntry);
	if (entry.type === "custom_message") return renderEntry({ ...entry, content: textContent } as SessionEntry);
	if (entry.type === "context_edit") return renderEntry({ ...entry, replacement: { content: textContent } } as SessionEntry);
	return renderEntry(entry);
}

export function historyPageSnapshot(
	params: HistoryListWindowsParameters,
	entries: SessionEntry[],
	toolCallId: string | undefined,
	filterKey: string,
	tool: HistoryPageTool,
): { through: string | null; endIndex: number; after?: string } {
	if (!params || typeof params !== "object") throw historyValidationError("parameters must be an object");
	if (params.order !== undefined && params.order !== "newest" && params.order !== "oldest") throw historyValidationError("order must be newest or oldest");
	if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > MAX_HISTORY_PAGE_SIZE)) {
		throw historyValidationError(`limit must be an integer between 1 and ${MAX_HISTORY_PAGE_SIZE}`);
	}
	const snapshot = historySnapshot(entries, toolCallId);
	if (params.cursor === undefined) return snapshot;
	if (typeof params.cursor !== "string" || params.cursor.length === 0 || params.cursor.length > MAX_HISTORY_IDENTIFIER_LENGTH) {
		throw historyValidationError("cursor must be a bounded non-empty snapshot cursor");
	}
	const cursor = decodeHistoryCursor(params.cursor, tool);
	if (cursor.filterKey !== filterKey) throw historyCursorError("cursor tool or filters do not match the original request", tool);
	const endIndex = cursor.through === null ? -1 : entries.findIndex((entry) => entry.id === cursor.through);
	if (cursor.through !== null && (endIndex < 0 || endIndex > snapshot.endIndex)) {
		throw historyCursorError("cursor snapshot is not on the current branch snapshot", tool);
	}
	return { through: cursor.through, endIndex, after: cursor.after };
}

export function historyWindowStarts(entries: SessionEntry[], ctx: ExtensionContext): Map<string, string | null> {
	const starts = new Map<string, string | null>([[initialWindowId(ctx), null]]);
	for (const entry of entries) {
		if (entry.type === "compaction" && isLedgerCompactionDetails(entry.details)) starts.set(entry.details.windowId, entry.id);
	}
	return starts;
}

export function checkpointHistoryDetails(entries: SessionEntry[]): Map<string, CheckpointHistoryDetails> {
	const versions = new Map<string, CheckpointHistoryDetails>();
	const tokenLimit = positiveIntegerEnv("LEDGER_CONTEXT_LEDGER_TOKENS", DEFAULT_LEDGER_TOKEN_LIMIT);
	let previous: string | null = null;
	let active: string | null = null;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY_TYPE) continue;
		const data = parseAgentCheckpoint(entry.data);
		const issue = data ? ledgerCapacityError(data.ledger, tokenLimit) ?? null : "invalid checkpoint schema";
		versions.set(entry.id, {
			checkpointEntryId: entry.id,
			previousCheckpointEntryId: previous,
			active: false,
			sourceWindowId: data?.sourceWindowId ?? null,
			requestHistoryPosition: data?.requestHistoryPosition ?? null,
			fitsCurrentLedgerBudget: issue === null,
			recoveryIssue: issue,
			inputRecord: inputRecordSummary(data?.inputCoverage),
		});
		if (data) {
			previous = entry.id;
			active = entry.id;
		}
	}
	if (active) versions.get(active)!.active = true;
	return versions;
}

export function deltaHistoryDetails(entries: SessionEntry[]): Map<string, Record<string, unknown>> {
	const checkpointId = [...entries].reverse().find((entry) => entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE && parseAgentCheckpoint(entry.data) !== undefined)?.id ?? null;
	const latest = latestLedgerCompaction(entries);
	const active = latest && isLedgerCompactionDetails(latest.details) && latest.details.checkpointEntryId === checkpointId ? deltaForCompaction(latest, entries)?.entryId : undefined;
	const records = new Map<string, Record<string, unknown>>();
	for (const entry of entries) {
		if (entry.type !== "compaction" || !isLedgerCompactionDetails(entry.details) || entry.details.delta.status !== "generated") continue;
		const delta = entry.details.delta.record;
		records.set(entry.id, { deltaCompactionEntryId: entry.id, active: entry.id === active, baseCheckpointEntryId: delta.baseCheckpointEntryId, scope: delta.scope, inputRecord: inputRecordSummary(delta.inputCoverage) });
	}
	return records;
}

export function historyItemMetadata(entry: SessionEntry, checkpoints: Map<string, CheckpointHistoryDetails>, parts: HistoryPart[]): Record<string, unknown> {
	const message = entryMessage(entry);
	const calls = parts.filter((part) => part.kind === "tool_call").map((part) => ({ id: part.toolCallId, name: part.toolName, contentIndex: part.contentIndex }));
	return {
		...(checkpoints.get(entry.id) ?? {}),
		...(calls.length > 0 ? { toolCalls: calls } : {}),
		...(message?.role === "toolResult" ? { toolName: message.toolName, toolCallId: message.toolCallId } : {}),
	};
}
