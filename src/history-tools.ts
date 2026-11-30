import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_ENTRY_TYPE, HISTORY_TRUNCATION_MARKER, LEDGER_SCHEMA_VERSION,
	MAX_HISTORY_IDENTIFIER_LENGTH, MAX_HISTORY_PAGE_SIZE, MAX_HISTORY_READ_LENGTH,
	MAX_HISTORY_SEARCH_QUERIES, MAX_HISTORY_SEARCH_QUERY_LENGTH, MAX_HISTORY_SEARCH_SNIPPET_LENGTH,
} from "./constants.ts";
import type {
	CheckpointHistoryDetails, DeltaSlot, HistoryEntryView, HistoryKind, HistoryPageTool,
	HistoryPart, HistoryReadOutput, InputRecordSummary, MessageLike,
} from "./types.ts";
import type { HistoryListItemsParameters, HistoryListWindowsParameters, HistoryReadParameters } from "./schema.ts";
import {
	decodedBase64Payload, historyCapacityError, historyCursorError, historyEntryReference,
	historyValidationError, payloadReference, safeJson, utf8Bytes,
} from "./primitives.ts";
import { historyReadTokenLimit } from "./config.ts";
import { historyExecutionStatus } from "./projection.ts";
import {
	deltaForCompaction, initialWindowId, inputRecordSummary, isLedgerCompactionDetails,
	latestLedgerCompaction, parseAgentCheckpoint,
} from "./state-validation.ts";
import {
	branchWindowIds, checkpointHistoryDetails, deltaHistoryDetails, displayedHistoryQuery,
	encodeHistoryCursor, estimatedOutputTokens, historyContinueLine, historyEntryLine,
	historyFilterBounds, historyFilterKey, historyItemMetadata, historyMetadataLines,
	historyObject, historyPageSnapshot, historyPartText, historyProjection, historyRelatedEntries,
	historyResultTokens, historyRole, historySnapshot, historyViewAt, historyWindowStarts,
	normalizedHistoryFilter, originalContentArray, payloadSummary, selectedHistoryEntry,
} from "./history-core.ts";

export async function historyReadImageResult(
	entry: SessionEntry, view: HistoryEntryView, contentIndex: number, ctx: ExtensionContext, signal: AbortSignal | undefined, tokenLimit: number,
): Promise<HistoryReadOutput> {
	const reference = payloadReference(entry.id, contentIndex);
	signal?.throwIfAborted();
	if (!ctx.model?.input.includes("image")) throw historyValidationError("image source " + reference + " requires a model with image input support");
	const block = originalContentArray(entry)?.[contentIndex] as { type?: string; mimeType?: string; data?: string } | undefined;
	if (!block || block.type !== "image") throw historyValidationError("image source " + reference + " is not an image block at the original content index");
	const decoded = decodedBase64Payload(block.data);
	if (!decoded || typeof block.mimeType !== "string" || !block.mimeType) throw historyValidationError("image source " + reference + " has invalid image data");
	const content: HistoryReadOutput["content"] = [
		{ type: "text", text: `Image ${reference} (${block.mimeType}, ${decoded.length} bytes).` },
		{ type: "image", mimeType: block.mimeType, data: block.data! },
	];
	const tokens = historyResultTokens(content);
	if (tokens > tokenLimit) throw new Error(`${historyCapacityError("history_read", tokenLimit, tokens).message}; source: ${reference}`);
	return { content, details: { schemaVersion: LEDGER_SCHEMA_VERSION, entryId: entry.id, reference, contentIndex,
		role: view.role, windowId: view.windowId, executionStatus: view.executionStatus, sourceMimeType: block.mimeType,
		sourceDecodedBytes: decoded.length, sourceEncodedBytes: utf8Bytes(block.data!), readTokenLimit: Number.isFinite(tokenLimit) ? tokenLimit : null } };
}

export async function historyReadResult(params: HistoryReadParameters, ctx: ExtensionContext, signal: AbortSignal | undefined, toolCallId?: string, snapshot?: SessionEntry[], budget?: number): Promise<HistoryReadOutput> {
	historyObject(params, ["entryId", "view", "contentIndex", "projection", "offset", "length", "before", "after", "cursor", "limit", "order", "truncate", "items", "snapshotThrough"], "history_read");
	const tokenLimit = budget ?? historyReadTokenLimit(params.truncate);
	if (params.view === "many") return historyReadMany(params, ctx, signal, toolCallId, tokenLimit);
	if (params.items !== undefined || params.snapshotThrough !== undefined) throw historyValidationError("items and snapshotThrough require many view");
	if (!params || typeof params.entryId !== "string" || params.entryId.length === 0) {
		throw historyValidationError("entryId must be a non-empty current-branch entry ID");
	}
	if (params.entryId.length > MAX_HISTORY_IDENTIFIER_LENGTH) throw historyValidationError("entryId is too long");
	const viewMode = params.view ?? "entry";
	if (!["entry", "image", "exchange", "neighbors"].includes(viewMode)) throw historyValidationError("unsupported history_read view");
	const projection = historyProjection(params.projection);
	if (params.contentIndex !== undefined && (!Number.isSafeInteger(params.contentIndex) || params.contentIndex < 0)) throw historyValidationError(`image or content source ${historyEntryReference(params.entryId)} requires a non-negative original content index`);
	const relatedView = viewMode === "exchange" || viewMode === "neighbors";
	const textPageFields = (["offset", "length"] as const).filter((field) => params[field] !== undefined);
	if (relatedView && textPageFields.length) throw historyValidationError(`${textPageFields.join(", ")} unsupported for view=${viewMode}. Remove these fields; use limit for entry counts and cursor to continue, or view=entry for offset/length text paging.`);
	const paginationFields = (["before", "after", "cursor", "limit", "order"] as const).filter((field) => params[field] !== undefined);
	if (!relatedView && paginationFields.length) throw historyValidationError(`${paginationFields.join(", ")} unsupported for view=${viewMode}. Remove these fields. Entry text uses offset/length (UTF-16 units); limit/cursor/order require exchange or neighbors.`);
	if (viewMode !== "neighbors" && (params.before !== undefined || params.after !== undefined)) throw historyValidationError("before and after require neighbors view");
	if (viewMode === "neighbors" && params.contentIndex !== undefined) throw historyValidationError("contentIndex requires entry, image, or exchange view");
	for (const value of [params.before, params.after]) if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 20)) throw historyValidationError("before and after must be integers from 0 to 20");
	if (viewMode === "image" && (params.contentIndex === undefined || params.projection !== undefined)) throw historyValidationError(`image source ${historyEntryReference(params.entryId)} requires contentIndex and has no projection option`);
	const requestedImageReference = viewMode === "image"
		? payloadReference(params.entryId, params.contentIndex ?? 0)
		: undefined;
	if (requestedImageReference && (params.offset !== undefined || params.length !== undefined)) {
		throw historyValidationError("image source " + requestedImageReference + " cannot be combined with offset or length");
	}
	if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0)) {
		throw historyValidationError("offset must be a non-negative safe integer");
	}
	if (params.length !== undefined && (!Number.isSafeInteger(params.length) || params.length < 1 || params.length > Number.MAX_SAFE_INTEGER)) {
		throw historyValidationError("length must be a positive safe integer");
	}

	if (relatedView) return historyItemsResult({ filter: { includeMaintenance: true, ...(viewMode === "exchange" ? { kinds: ["tool_call", "tool_result"] as HistoryKind[] } : {}) }, projection,
		cursor: params.cursor, limit: params.limit, order: params.order ?? "oldest", truncate: params.truncate }, ctx, toolCallId, "history_read", params);
	const branchEntries = snapshot ?? ctx.sessionManager.getBranch();
	const entryIndex = branchEntries.findIndex((entry) => entry.id === params.entryId);
	if (entryIndex < 0) {
		if (requestedImageReference) throw historyValidationError("image source " + requestedImageReference + " is not on the current branch");
		throw historyValidationError("entry is not on the current branch");
	}
	if (viewMode === "image") {
		const entry = branchEntries[entryIndex];
		const windowIds = branchWindowIds(branchEntries, ctx);
		return historyReadImageResult(
			entry,
			{
				entry,
				text: "",
				role: historyRole(entry),
				windowId: windowIds[entryIndex],
				executionStatus: historyExecutionStatus(entry),
				payloads: [],
			},
			params.contentIndex!,
			ctx,
			signal,
			tokenLimit,
		);
	}

	const view = historyViewAt(branchEntries, ctx, entryIndex, projection, params.contentIndex);
	const offset = params.offset ?? 0;
	if (offset > view.text.length) throw historyValidationError("offset is beyond the rendered entry");
	const payloadText = payloadSummary(view.payloads);
	const checkpoint = view.entry.type === "custom" && view.entry.customType === CHECKPOINT_ENTRY_TYPE
		? checkpointHistoryDetails(branchEntries).get(view.entry.id)
		: deltaHistoryDetails(branchEntries).get(view.entry.id);
	const requestedLength = params.length ?? (params.truncate === false ? Math.max(1, view.text.length - offset) : MAX_HISTORY_READ_LENGTH);
	const nextReadFor = (nextOffset: number | null) => nextOffset === null ? null : { entryId: params.entryId, view: "entry", projection, ...(params.contentIndex === undefined ? {} : { contentIndex: params.contentIndex }), offset: nextOffset, length: requestedLength, ...(params.truncate === undefined ? {} : { truncate: params.truncate }) };
	const pageEndFor = (length: number, nextOffset: number | null) => nextOffset === null ? "complete" : length < requestedLength ? "output_budget" : "length";
	const pageFields = (length: number) => `text (characters ${offset}-${offset + length} of ${view.text.length}):`;
	const continuation = (nextOffset: number | null) => nextOffset === null ? "" : `More text: call history_read with ${safeJson(nextReadFor(nextOffset))}`;
	const header = [
		historyEntryLine(view.entry.id, view.role, view.executionStatus),
		...(params.contentIndex !== undefined ? [`contentIndex: ${params.contentIndex}`] : []),
		...(projection === "all" ? [] : [`projection: ${projection}`]),
		...historyMetadataLines((checkpoint ?? {}) as Record<string, unknown>),
	].join("\n");
	const metadataOutput = [header, payloadText, pageFields(0), "(empty)"].filter(Boolean).join("\n");
	const metadataTokens = estimatedOutputTokens(metadataOutput);
	if (metadataTokens > tokenLimit) throw historyCapacityError("history_read", tokenLimit, metadataTokens);

	const maxPageLength = Math.min(requestedLength, view.text.length - offset);
	let pageLength = maxPageLength;
	let selected: { output: string; body: string; nextOffset: number | null; truncated: boolean } | undefined;
	while (pageLength > 0) {
		const body = view.text.slice(offset, offset + pageLength);
		const endOffset = offset + body.length;
		const truncated = endOffset < view.text.length;
		const visibleBody = truncated ? `${body}\n${HISTORY_TRUNCATION_MARKER}` : body || "(empty)";
		const nextOffset = truncated ? endOffset : null;
		const output = [header, payloadText, pageFields(body.length), visibleBody, continuation(nextOffset)].filter(Boolean).join("\n");
		if (estimatedOutputTokens(output) <= tokenLimit) {
			selected = { output, body, nextOffset, truncated };
			break;
		}
		pageLength = Math.floor(pageLength / 2);
	}
	if (!selected && maxPageLength === 0) {
		const output = [header, payloadText, pageFields(0), "(empty)"].filter(Boolean).join("\n");
		if (estimatedOutputTokens(output) <= tokenLimit) selected = { output, body: "", nextOffset: null, truncated: false };
	}
	if (!selected && maxPageLength > 0) {
		const body = view.text.slice(offset, offset + 1);
		const nextOffset = offset + body.length < view.text.length ? offset + body.length : null;
		const output = [header, payloadText, pageFields(body.length), body, continuation(nextOffset)].filter(Boolean).join("\n");
		if (estimatedOutputTokens(output) <= tokenLimit) selected = { output, body, nextOffset, truncated: nextOffset !== null };
	}
	if (!selected) throw historyCapacityError("history_read", tokenLimit, metadataTokens);
	const { output, body, nextOffset, truncated } = selected;
	return {
		content: [{ type: "text", text: output }],
		details: {
			schemaVersion: LEDGER_SCHEMA_VERSION, ...checkpoint,
			entryId: view.entry.id, reference: historyEntryReference(view.entry.id),
			projection, contentIndex: params.contentIndex, role: view.role, windowId: view.windowId, executionStatus: view.executionStatus,
			isError: view.entry.type === "message" && (view.entry.message as MessageLike).isError === true,
			offset, length: body.length, requestedLength, pageEnd: pageEndFor(body.length, nextOffset), nextRead: nextReadFor(nextOffset),
			totalLength: view.text.length, nextOffset, text: body, truncated, payloads: view.payloads,
			readTokenLimit: Number.isFinite(tokenLimit) ? tokenLimit : null,
		},
	};
}

export async function historyReadMany(params: HistoryReadParameters, ctx: ExtensionContext, signal: AbortSignal | undefined, toolCallId: string | undefined, tokenLimit: number): Promise<HistoryReadOutput> {
	if (Object.keys(params).some(key => !["view", "items", "truncate", "snapshotThrough"].includes(key))) throw historyValidationError("many accepts items, truncate and snapshotThrough only");
	if (!Array.isArray(params.items) || params.items.length < 1 || params.items.length > MAX_HISTORY_PAGE_SIZE) throw historyValidationError(`many requires 1..${MAX_HISTORY_PAGE_SIZE} items`);
	for (const item of params.items) {
		historyObject(item, ["entryId", "view", "contentIndex", "projection", "offset", "length"], "many item");
		if (item.view !== undefined && item.view !== "entry" && item.view !== "image") throw historyValidationError("many items support entry or image view");
	}
	const branch = ctx.sessionManager.getBranch();
	const through = params.snapshotThrough ?? historySnapshot(branch, toolCallId).through;
	const end = through === null ? -1 : branch.findIndex(entry => entry.id === through);
	if (through !== null && end < 0) throw historyValidationError("many snapshot is not on the current branch");
	const snapshot = branch.slice(0, end + 1);
	const nextRead = (rest: typeof params.items) => rest.length ? { view: "many", items: rest, ...(params.truncate === undefined ? {} : { truncate: params.truncate }), ...(through === null ? {} : { snapshotThrough: through }) } : null;
	const header = (rest: typeof params.items) => ({ type: "text" as const, text: rest.length ? `history_read many: partial (output budget reached). More: call history_read with ${safeJson(nextRead(rest))}` : "history_read many: complete." });
	const runItem = async (item: typeof params.items[number], budget: number) => {
		try {
			return await historyReadResult({ ...item, truncate: params.truncate }, ctx, signal, toolCallId, snapshot, budget);
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof Error && error.message.startsWith("history_output_capacity:")) return undefined;
			const message = error instanceof Error ? error.message : String(error);
			return { content: [{ type: "text" as const, text: `entry: ${item.entryId}\nerror: ${message}` }], details: { entryId: item.entryId, error: message } };
		}
	};
	const accepted: Array<{ content: HistoryReadOutput["content"]; details: Record<string, unknown> }> = [];
	const content = () => accepted.flatMap(entry => entry.content);
	let remaining = params.items;
	for (let index = 0; index < params.items.length; index++) {
		signal?.throwIfAborted();
		const item = params.items[index];
		// Joined-text token estimates are non-additive across blocks, so probe against tokenLimit and validate the combined result.
		const result = await runItem(item, tokenLimit);
		if (!result) break;
		const continuation = result.details.nextRead as HistoryReadParameters | null | undefined;
		const returnedLength = typeof result.details.length === "number" ? result.details.length : 0;
		const continueItem = continuation && (item.length === undefined || returnedLength < item.length);
		if (continueItem || historyResultTokens([header([]), ...content(), ...result.content]) > tokenLimit) break;
		accepted.push({ content: result.content, details: { ...result.details, status: result.details.error ? "error" : "ok" } });
		remaining = params.items.slice(index + 1);
	}
	if (remaining.length > 0) {
		while (accepted.length > 0 && historyResultTokens([header(params.items.slice(accepted.length)), ...content()]) > tokenLimit) accepted.pop();
		const nextIndex = accepted.length;
		const item = params.items[nextIndex];
		const restAfter = params.items.slice(nextIndex + 1);
		let budget = tokenLimit - [header(restAfter), ...content()].reduce(
			(sum, block) => sum + (block.type === "text" ? Math.floor(block.text.length / 4) : historyResultTokens([block])),
			0,
		);
		let partial: { result: HistoryReadOutput; rest: typeof params.items } | undefined;
		for (let attempt = 0; attempt < 5 && budget > 0; attempt++) {
			const result = await runItem(item, budget);
			if (!result) break;
			const continuation = result.details.nextRead as HistoryReadParameters | null | undefined;
			const returnedLength = typeof result.details.length === "number" ? result.details.length : 0;
			const continueItem = continuation && (item.length === undefined || returnedLength < item.length);
			const rest = continueItem ? [{ ...item, offset: continuation.offset, ...(item.length === undefined ? {} : { length: item.length - returnedLength }) }, ...restAfter] : restAfter;
			const total = historyResultTokens([header(rest), ...content(), ...result.content]);
			if (total <= tokenLimit) {
				partial = { result, rest };
				break;
			}
			budget -= total - tokenLimit;
		}
		if (partial) {
			accepted.push({ content: partial.result.content, details: { ...partial.result.details, status: partial.result.details.error ? "error" : "ok" } });
			remaining = partial.rest;
		} else {
			remaining = params.items.slice(accepted.length);
			if (accepted.length === 0) {
				const probe = await runItem(item, tokenLimit);
				const needed = historyResultTokens([header(remaining), ...(probe?.content ?? [])]);
				throw historyCapacityError("history_read", tokenLimit, Math.max(needed, historyResultTokens([header(remaining)])));
			}
		}
	}
	return { content: [header(remaining), ...content()], details: { schemaVersion: LEDGER_SCHEMA_VERSION, view: "many", items: accepted.map(entry => entry.details),
		snapshotThrough: through, nextRead: nextRead(remaining), pageEnd: remaining.length ? "output_budget" : "complete", readTokenLimit: Number.isFinite(tokenLimit) ? tokenLimit : null } };
}

export function historyItemsResult(
	params: HistoryListItemsParameters & { query?: string; queries?: string[]; caseSensitive?: boolean },
	ctx: ExtensionContext,
	toolCallId?: string,
	tool: HistoryPageTool = "history_search",
	selection?: HistoryReadParameters,
): {
	content: [{ type: "text"; text: string }];
	details: Record<string, unknown>;
} {
	const listing = tool !== "history_search";
	historyObject(params, ["filter", "projection", "maxChars", "cursor", "limit", "order", "truncate", ...(!listing ? ["query", "queries", "caseSensitive"] : [])], tool);
	if (!listing && (params.query === undefined) === (params.queries === undefined)) {
		throw historyValidationError("provide exactly one of query or queries");
	}
	if (params.query !== undefined && typeof params.query !== "string") throw historyValidationError("query must be a literal string");
	if (params.queries !== undefined && (!Array.isArray(params.queries) || params.queries.length === 0 || params.queries.length > MAX_HISTORY_SEARCH_QUERIES)) {
		throw historyValidationError(`queries must contain 1..${MAX_HISTORY_SEARCH_QUERIES} literal strings`);
	}
	const query = listing ? null : params.query ?? params.queries!;
	const queries = query === null ? [] : Array.isArray(query) ? query : [query];
	if (queries.some(term => typeof term !== "string" || term.length === 0)) throw historyValidationError("query strings must be non-empty");
	if (queries.some(term => term.length > MAX_HISTORY_SEARCH_QUERY_LENGTH) || queries.reduce((bytes, term) => bytes + utf8Bytes(term), 0) > MAX_HISTORY_SEARCH_QUERY_LENGTH) {
		throw historyValidationError(`query text exceeds ${MAX_HISTORY_SEARCH_QUERY_LENGTH} UTF-8 bytes in total`);
	}
	const filter = normalizedHistoryFilter(params.filter);
	const projection = historyProjection(params.projection);
	const order = params.order ?? "newest";
	const maxChars = params.maxChars ?? (params.truncate === false ? Number.MAX_SAFE_INTEGER : MAX_HISTORY_SEARCH_SNIPPET_LENGTH);
	if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > Number.MAX_SAFE_INTEGER) throw historyValidationError("maxChars must be a positive safe integer");
	if (params.caseSensitive !== undefined && typeof params.caseSensitive !== "boolean") {
		throw historyValidationError("caseSensitive must be a boolean");
	}
	const caseSensitive = params.caseSensitive ?? false;
	const insensitiveQueries = queries.map(term => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
	const displayedQueries = queries.map(term => params.truncate === false ? term : displayedHistoryQuery(term));
	const searchHeading = listing ? tool : `history_search ${safeJson(Array.isArray(query) ? displayedQueries : displayedQueries[0])} (${caseSensitive ? "case-sensitive" : "case-insensitive"}${Array.isArray(query) ? ", any query" : ""})`;
	const branchEntries = ctx.sessionManager.getBranch();
	const filterKey = historyFilterKey({ tool, query, filter, order, caseSensitive, selection: selection ? { entryId: selection.entryId, view: selection.view, contentIndex: selection.contentIndex, before: selection.before ?? 2, after: selection.after ?? 2 } : undefined });
	const snapshot = historyPageSnapshot(params, branchEntries, toolCallId, filterKey, tool);
	const snapshotThrough = snapshot.through;
	const snapshotEndIndex = snapshot.endIndex;
	let afterIndex: number | undefined;
	if (snapshot.after !== undefined) {
		const cursorIndex = branchEntries.findIndex((entry) => entry.id === snapshot.after);
		if (cursorIndex < 0) throw historyCursorError("cursor entry is not on the current branch", tool);
		if (cursorIndex > snapshotEndIndex) throw historyCursorError("cursor is outside its history snapshot", tool);
		afterIndex = cursorIndex;
	}
	const windowIds = branchWindowIds(branchEntries, ctx, snapshotEndIndex);
	const snapshotEntries = branchEntries.slice(0, snapshotEndIndex + 1);
	const checkpoints = !filter.kinds || filter.kinds.includes("checkpoint") ? checkpointHistoryDetails(snapshotEntries) : new Map<string, CheckpointHistoryDetails>();
	const deltas = deltaHistoryDetails(snapshotEntries);
	const bounds = historyFilterBounds(snapshotEntries, filter, ctx);
	const related = selection ? historyRelatedEntries(snapshotEntries, selection) : undefined;

	const tokenLimit = historyReadTokenLimit(params.truncate);
	const limit = params.limit ?? 20;
	const candidates: Array<{ view: HistoryEntryView; index: number; parts: HistoryPart[]; text: string; matchedQueryIndexes: number[]; matchOffset: number; match?: { kind: HistoryKind; contentIndex?: number; offset?: number; spansBlocks?: boolean } }> = [];
	let totalMatches = 0;
	for (let index = Math.min(snapshotEndIndex, branchEntries.length - 1); index >= 0; index--) {
		const entry = branchEntries[index];
		if (related && !related.entryIds.has(entry.id)) continue;
		const selected = selectedHistoryEntry(entry, index, windowIds[index], filter, bounds);
		if (!selected) continue;
		const role = historyRole(entry);
		let { parts } = selected;
		const { payloads } = selected;
		if (related?.callEntryId === entry.id) parts = parts.filter((part) => part.kind === "tool_call" && related.callIds.has(part.toolCallId ?? ""));
		if (parts.length === 0) continue;
		const text = listing && (projection === "references" || projection === "images") ? "" : historyPartText(parts, "all");
		const offsets = queries.map((term, index) => caseSensitive ? text.indexOf(term) : text.search(insensitiveQueries[index]));
		const matchedQueryIndexes = offsets.flatMap((offset, index) => offset >= 0 ? [index] : []);
		const matchOffset = listing ? 0 : offsets[matchedQueryIndexes[0]] ?? -1;
		if (matchOffset < 0) continue;
		totalMatches++;
		if (afterIndex !== undefined && (order === "newest" ? index >= afterIndex : index <= afterIndex)) continue;
		let offset = matchOffset;
		let match: { kind: HistoryKind; contentIndex?: number; offset?: number; spansBlocks?: boolean } | undefined;
		if (!listing) for (const part of parts) {
			const size = part.text("all").length;
			if (offset <= size) {
				const spansBlocks = offset + queries[matchedQueryIndexes[0]].length > size;
				match = part.exactOffset === false
					? { kind: part.kind, ...(spansBlocks ? { spansBlocks: true } : {}) }
					: { kind: part.kind, contentIndex: part.contentIndex, offset: offset + (part.readOffset ?? 0), ...(spansBlocks ? { spansBlocks: true } : {}) };
				break;
			}
			offset -= size + 1;
		}
		candidates.push({
			view: { entry, text, role, windowId: windowIds[index], executionStatus: historyExecutionStatus(entry), payloads },
			index,
			parts,
			text,
			matchedQueryIndexes,
			matchOffset,
			match,
		});
	}
	if (order === "oldest") candidates.reverse();
	const relation = related?.summary as { view: string; anchorEntryId?: string; callEntryId?: string; resultCount?: number; missingCall?: boolean; missingResultCount?: number } | undefined;
	const relationLine = !relation ? [] : relation.view === "neighbors"
		? [`Entries around ${relation.anchorEntryId}.`]
		: [`Tool exchange for ${relation.anchorEntryId}: ${relation.missingCall ? "the call is missing from this branch" : `call in entry ${relation.callEntryId}, ${relation.resultCount} result(s)${relation.missingResultCount ? `, ${relation.missingResultCount} missing` : ""}`}.`];
	const header = [`${searchHeading}: ${totalMatches} ${listing ? "entries" : "matching entries"}, ${order} first.`, ...relationLine];
	const pageEnd = (count: number) => count >= candidates.length ? "complete" : count >= limit ? "limit" : "output_budget";
	const hits: Array<Record<string, unknown>> = [];
	const blocks: string[] = [];
	const metadataOutput = header.join("\n\n");
	const metadataTokens = estimatedOutputTokens(metadataOutput);
	if (metadataTokens > tokenLimit) throw historyCapacityError(tool, tokenLimit, metadataTokens);
	for (let candidateIndex = 0; candidateIndex < Math.min(candidates.length, limit); candidateIndex++) {
		const { view, text, matchedQueryIndexes, matchOffset, match, parts } = candidates[candidateIndex];
		if (text === undefined) continue;
		const potentialNextCursor = candidateIndex + 1 < candidates.length
			? encodeHistoryCursor(view.entry.id, snapshotThrough, filterKey)
			: null;
		const metadata = { ...historyItemMetadata(view.entry, checkpoints, parts), ...deltas.get(view.entry.id) };
		const kinds = [...new Set(parts.map((part) => part.kind))];
		const includeText = projection === "text" || projection === "all";
		const payloads = projection === "images" || projection === "all" ? view.payloads : [];
		const toolCallCount = Array.isArray(metadata.toolCalls) ? metadata.toolCalls.length : 0;
		const displayText = (projection === "text" ? historyPartText(parts, "text") : text) || "(no text)";
		const displayOffset = listing ? 0 : Math.max(0, caseSensitive ? displayText.indexOf(queries[matchedQueryIndexes[0]]) : displayText.search(insensitiveQueries[matchedQueryIndexes[0]]));
		let snippetLength = Math.min(displayText.length, maxChars);
		let selectedSnippet: string | undefined;
		let candidateTokens = metadataTokens;
		while (snippetLength > 0) {
			const hitPrefix = [
				historyEntryLine(view.entry.id, view.role, view.executionStatus),
				...(match ? [`match: ${match.kind}${match.contentIndex === undefined ? "" : `, contentIndex ${match.contentIndex}`}${match.offset === undefined ? " (read the whole entry)" : `, offset ${match.offset}`}${match.spansBlocks ? " (spans blocks; read the whole entry)" : ""}`] : []),
				...(Array.isArray(query) ? [`matched query indexes: ${matchedQueryIndexes.join(", ")}`] : []),
				...historyMetadataLines(metadata),
				payloadSummary(payloads),
			].filter(Boolean).join("\n");
			const snippetStart = Math.max(0, Math.min(displayOffset - Math.floor(snippetLength / 2), displayText.length - snippetLength));
			const rawSnippet = displayText.slice(snippetStart, snippetStart + snippetLength);
			const snippet = !includeText ? "" : `text:\n${snippetLength < displayText.length ? `${rawSnippet}\n[excerpt; history_read shows the full entry]` : rawSnippet}`;
			const block = snippet ? `${hitPrefix}\n${snippet}` : hitPrefix;
			const proposedHits = hits.length + 1;
			const proposedBlocks = [...blocks, block];
			const proposedOutput = [
				...header,
				...proposedBlocks,
				...historyContinueLine(tool, potentialNextCursor, pageEnd(proposedHits) === "output_budget"),
			].join("\n\n");
			candidateTokens = estimatedOutputTokens(proposedOutput);
			if (candidateTokens <= tokenLimit) {
				selectedSnippet = rawSnippet;
				blocks.push(block);
				break;
			}
			if (Array.isArray(metadata.toolCalls) && metadata.toolCalls.length > 0) {
				const retainedCalls = metadata.toolCalls.slice(0, Math.floor(metadata.toolCalls.length / 2));
				metadata.toolCalls = retainedCalls;
				metadata.omittedToolCalls = toolCallCount - retainedCalls.length;
				continue;
			}
			if (snippetLength === 1) break;
			snippetLength = Math.max(1, Math.floor(snippetLength / 2));
		}
		if (selectedSnippet === undefined) {
			if (hits.length === 0) throw historyCapacityError(tool, tokenLimit, candidateTokens);
			break;
		}
		hits.push({
			...metadata,
			entryId: view.entry.id,
			reference: historyEntryReference(view.entry.id),
			role: view.role,
			kinds,
			hasImage: view.payloads.length > 0,
			windowId: view.windowId,
			executionStatus: view.executionStatus,
			...(listing ? {} : { matchOffset, match }),
			...(Array.isArray(query) ? { matchedQueryIndexes } : {}),
			...(includeText ? { snippet: selectedSnippet, truncated: selectedSnippet.length < displayText.length } : {}),
			payloads,
		});
	}

	const lastHit = hits.at(-1);
	const hasMore = hits.length > 0 && hits.length < candidates.length;
	const nextCursor = hasMore && typeof lastHit?.entryId === "string"
		? encodeHistoryCursor(lastHit.entryId, snapshotThrough, filterKey)
		: null;
	const output = [
		...header,
		...blocks,
		...historyContinueLine(tool, nextCursor, pageEnd(hits.length) === "output_budget"),
	].join("\n\n");
	if (estimatedOutputTokens(output) > tokenLimit) throw historyCapacityError(tool, tokenLimit, metadataTokens);
	return {
		content: [{ type: "text", text: output }],
		details: {
			schemaVersion: LEDGER_SCHEMA_VERSION, ...(listing ? {} : Array.isArray(query) ? { queries } : { query }),
			filter, projection, order, totalMatches, returnedCount: hits.length, pageEnd: pageEnd(hits.length),
			maxChars, relation: related?.summary, caseSensitive, limit, snapshotThrough, items: hits, nextCursor,
			readTokenLimit: Number.isFinite(tokenLimit) ? tokenLimit : null,
		},
	};
}

export function historyWindowsResult(params: HistoryListWindowsParameters, ctx: ExtensionContext, toolCallId?: string) {
	const tool = "history_list_windows";
	historyObject(params, ["filter", "cursor", "limit", "order", "truncate"], tool);
	const previewLength = params.truncate === false ? Number.MAX_SAFE_INTEGER : MAX_HISTORY_SEARCH_SNIPPET_LENGTH;
	const filter = normalizedHistoryFilter(params.filter);
	const order = params.order ?? "newest";
	const filterKey = historyFilterKey({ tool, filter, order });
	const branch = ctx.sessionManager.getBranch();
	const snapshot = historyPageSnapshot(params, branch, toolCallId, filterKey, tool);
	const entries = branch.slice(0, snapshot.endIndex + 1);
	const starts = historyWindowStarts(entries, ctx);
	const deltaVersions = deltaHistoryDetails(entries);
	const bounds = historyFilterBounds(entries, filter, ctx);
	const latestCompaction = latestLedgerCompaction(entries);
	const currentWindowId = latestCompaction && isLedgerCompactionDetails(latestCompaction.details)
		? latestCompaction.details.windowId
		: initialWindowId(ctx);
	const summaries = new Map([...starts].map(([windowId, compactionEntryId]) => [windowId, {
		windowId, active: windowId === currentWindowId, compactionEntryId,
		entryCount: 0, matchedEntryCount: 0, kindCounts: {} as Partial<Record<HistoryKind, number>>, failedToolResults: 0, imageCount: 0,
		firstEntryId: null as string | null, lastEntryId: null as string | null,
		latestUserEntryId: null as string | null, latestUserPreview: "", latestUserPreviewTruncated: false,
		checkpointCount: 0, latestCheckpointEntryId: null as string | null, checkpointPreview: "", checkpointPreviewTruncated: false, checkpointInputRecord: null as InputRecordSummary | null,
		deltaStatus: null as DeltaSlot["status"] | null, deltaActive: false, deltaCompactionEntryId: null as string | null, deltaBaseCheckpointEntryId: null as string | null, deltaPreview: "", deltaPreviewTruncated: false, deltaInputRecord: null as InputRecordSummary | null,
	}]));
	const windowIds = branchWindowIds(entries, ctx);
	for (const [index, entry] of entries.entries()) {
		const summary = summaries.get(windowIds[index])!;
		summary.entryCount++;
		summary.firstEntryId ??= entry.id;
		summary.lastEntryId = entry.id;
		const selected = selectedHistoryEntry(entry, index, windowIds[index], filter, bounds);
		if (selected) {
			summary.matchedEntryCount++;
			summary.imageCount += selected.payloads.length;
			for (const kind of new Set(selected.parts.map((part) => part.kind))) {
				summary.kindCounts[kind] = (summary.kindCounts[kind] ?? 0) + (kind === "tool_call" ? selected.parts.filter((part) => part.kind === kind).length : 1);
			}
			if (selected.parts.some((part) => part.kind === "tool_result") && historyExecutionStatus(entry) === "failed") summary.failedToolResults++;
			if (selected.parts.some((part) => part.kind === "user_input")) {
				summary.latestUserEntryId = entry.id;
				const text = historyPartText(selected.parts, "text");
				summary.latestUserPreview = text.slice(0, previewLength);
				summary.latestUserPreviewTruncated = text.length > summary.latestUserPreview.length;
			}
		}
		if (entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE) {
			const data = parseAgentCheckpoint(entry.data);
			const source = data ? summaries.get(data.sourceWindowId) : undefined;
			if (source && data) {
				source.checkpointCount++;
				source.latestCheckpointEntryId = entry.id;
				source.checkpointPreview = data.ledger.slice(0, previewLength);
				source.checkpointPreviewTruncated = data.ledger.length > source.checkpointPreview.length;
				source.checkpointInputRecord = inputRecordSummary(data.inputCoverage);
			}
		}
		if (entry.type === "compaction" && isLedgerCompactionDetails(entry.details)) {
			const window = summaries.get(entry.details.windowId)!;
			const delta = deltaForCompaction(entry, entries);
			window.deltaStatus = entry.details.delta.status;
			window.deltaActive = delta !== undefined && deltaVersions.get(delta.entryId)?.active === true;
			window.deltaCompactionEntryId = delta?.entryId ?? null;
			window.deltaBaseCheckpointEntryId = entry.details.checkpointEntryId;
			window.deltaPreview = delta?.data.ledger.slice(0, previewLength) ?? "";
			window.deltaPreviewTruncated = (delta?.data.ledger.length ?? 0) > window.deltaPreview.length;
			window.deltaInputRecord = delta ? inputRecordSummary(delta.data.inputCoverage) : null;
		}
	}
	const ordered = [...summaries.values()].filter((window) => !filter.windowIds || filter.windowIds.includes(window.windowId));
	if (order === "newest") ordered.reverse();
	const afterIndex = snapshot.after === undefined ? -1 : ordered.findIndex((window) => window.windowId === snapshot.after);
	if (snapshot.after !== undefined && afterIndex < 0) throw historyCursorError("cursor window is not on the current branch snapshot", tool);
	const remaining = ordered.slice(afterIndex + 1);
	const limit = params.limit ?? 20;
	const tokenLimit = historyReadTokenLimit(params.truncate);
	const windows: typeof ordered = [];
	let nextCursor: string | null = null;
	const pageEnd = () => windows.length >= remaining.length ? "complete" : windows.length >= limit ? "limit" : "output_budget";
	const preview = (text: string, truncated: boolean) => `${text}${truncated ? " [excerpt]" : ""}`;
	const renderWindow = (window: typeof ordered[number]) => [
		`window: ${window.windowId}${window.active ? " (current)" : ""}${window.compactionEntryId ? `; starts at compaction ${window.compactionEntryId}` : ""}`,
		window.entryCount === 0 ? "entries: none" : `entries: ${window.entryCount} (${window.firstEntryId} to ${window.lastEntryId})${window.matchedEntryCount === window.entryCount ? "" : `; ${window.matchedEntryCount} match the filter`}`,
		...(Object.keys(window.kindCounts).length ? [`kinds: ${Object.entries(window.kindCounts).map(([kind, count]) => `${kind} ${count}`).join(", ")}`] : []),
		...(window.failedToolResults ? [`failed tool results: ${window.failedToolResults}`] : []),
		...(window.imageCount ? [`images: ${window.imageCount}`] : []),
		...(window.latestUserEntryId ? [`latest user input (${window.latestUserEntryId}): ${preview(window.latestUserPreview, window.latestUserPreviewTruncated)}`] : []),
		...(window.checkpointCount ? [`checkpoints saved: ${window.checkpointCount}; latest ${window.latestCheckpointEntryId}: ${preview(window.checkpointPreview, window.checkpointPreviewTruncated)}`] : []),
		...(window.deltaStatus ? [`delta: ${window.deltaStatus}${window.deltaActive ? ", current" : ""}${window.deltaCompactionEntryId ? ` (compaction ${window.deltaCompactionEntryId}): ${preview(window.deltaPreview, window.deltaPreviewTruncated)}` : ""}`] : []),
	].join("\n");
	const render = () => [
		`${tool}: ${ordered.length} window(s), ${order} first.`,
		...windows.map(renderWindow),
		...historyContinueLine(tool, nextCursor, pageEnd() === "output_budget"),
	].join("\n\n");
	for (const window of remaining.slice(0, limit)) {
		const previousCursor = nextCursor;
		windows.push(window);
		nextCursor = windows.length < remaining.length ? encodeHistoryCursor(window.windowId, snapshot.through, filterKey) : null;
		let candidateTokens = estimatedOutputTokens(render());
		while (candidateTokens > tokenLimit && (window.checkpointPreview.length > 0 || window.latestUserPreview.length > 0 || window.deltaPreview.length > 0)) {
			window.checkpointPreviewTruncated ||= window.checkpointPreview.length > 0;
			window.latestUserPreviewTruncated ||= window.latestUserPreview.length > 0;
			window.deltaPreviewTruncated ||= window.deltaPreview.length > 0;
			window.checkpointPreview = window.checkpointPreview.slice(0, Math.floor(window.checkpointPreview.length / 2));
			window.latestUserPreview = window.latestUserPreview.slice(0, Math.floor(window.latestUserPreview.length / 2));
			window.deltaPreview = window.deltaPreview.slice(0, Math.floor(window.deltaPreview.length / 2));
			candidateTokens = estimatedOutputTokens(render());
		}
		if (candidateTokens <= tokenLimit) continue;
		windows.pop();
		nextCursor = previousCursor;
		if (windows.length === 0) throw historyCapacityError(tool, tokenLimit, candidateTokens);
		break;
	}
	const output = render();
	if (estimatedOutputTokens(output) > tokenLimit) throw historyCapacityError(tool, tokenLimit, estimatedOutputTokens(output));
	return {
		content: [{ type: "text" as const, text: output }],
		details: { schemaVersion: LEDGER_SCHEMA_VERSION, filter, order, limit, returnedCount: windows.length, pageEnd: pageEnd(), windows, nextCursor, snapshotThrough: snapshot.through, readTokenLimit: Number.isFinite(tokenLimit) ? tokenLimit : null },
	};
}
