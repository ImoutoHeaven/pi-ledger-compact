import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_LEDGER_TOKEN_LIMIT,
	FOLDED_CHANGES_HEADING,
	LEDGER_SCHEMA_VERSION,
	MAX_SOURCE_MATCHES,
	MAX_SOURCE_QUOTE_LENGTH,
	MAX_SOURCE_REFERENCES,
} from "./constants.ts";
import type {
	AgentCheckpoint,
	CompactMode,
	ContentBudgets,
	LedgerCompactionDetails,
	MessageLike,
	SessionState,
	SourceReference,
	SourceSelector,
} from "./types.ts";
import type { CheckpointParameters } from "./schema.ts";
import {
	historyEntryReference,
	isLedgerNotice,
	isMaintenanceToolName,
	positionStartIndex,
	utf8Bytes,
	validSourceSelector,
	validationError,
} from "./primitives.ts";
import {
	ledgerCapacityError,
	ledgerTokenEstimate,
	positiveIntegerEnv,
} from "./config.ts";
import {
	bashExecutionText,
	contentText,
	contextEdits,
	editedHistoryEntry,
} from "./projection.ts";
import { pendingHistoryRange } from "./state-validation.ts";

/** Source quotes search original message content, with branch edits and maintenance traffic removed. */
export function sourceMaterial(entry: SessionEntry, edit?: ContextEditEntry): { entry: SessionEntry; text: string } | undefined {
	const effective = editedHistoryEntry(entry, edit);
	if (effective?.type === "custom_message" && !isLedgerNotice(effective.customType)) {
		const text = contentText(effective.content, edit?.id ?? entry.id);
		return text.trim() ? { entry: effective, text } : undefined;
	}
	if (!effective || effective.type !== "message") return undefined;
	let message = effective.message;
	if (message.role === "bashExecution") {
		if (message.excludeFromContext && !edit?.replacement) return undefined;
		const raw = message as MessageLike;
		const text = raw.content !== undefined ? contentText(raw.content, edit?.id ?? entry.id) : bashExecutionText(raw);
		return text.trim() ? { entry: effective, text } : undefined;
	}
	if (message.role === "toolResult" && isMaintenanceToolName(message.toolName)) return undefined;
	if (message.role === "assistant" && Array.isArray(message.content)) {
		const calls = message.content.filter((block) => block.type === "toolCall");
		const maintenanceOnly = calls.length > 0 && calls.every((block) => isMaintenanceToolName(block.name));
		message = { ...message, content: message.content.filter((block) =>
			!(block.type === "toolCall" && isMaintenanceToolName(block.name)) && !(maintenanceOnly && block.type === "thinking")) };
	}
	if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return undefined;
	const text = contentText(message.content, edit?.id ?? entry.id);
	return text.trim() ? { entry: { ...effective, message } as SessionEntry, text } : undefined;
}

export function sourceQuotePattern(quote: string): RegExp {
	return new RegExp(quote.trim().split(/\s+/u).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "u");
}

export function resolveSourceReferences(selectors: SourceSelector[], snapshot: SessionEntry[], allowedIds?: Set<string>): SourceReference[] {
	if (selectors.length === 0) return [];
	const edits = contextEdits(snapshot);
	const references: SourceReference[] = selectors.map((selector) => ({ ...selector, matches: [], matchCount: 0 }));
	const patterns = selectors.map((selector) => selector.quote === undefined ? undefined : sourceQuotePattern(selector.quote));
	// ponytail: one scan per save, O(history × at most 8 selectors); index only if saves become measurably slow.
	for (const entry of snapshot) {
		const edit = edits.get(entry.id);
		if (allowedIds && !allowedIds.has(entry.id) && !(edit && allowedIds.has(edit.id))) continue;
		const material = sourceMaterial(entry, edit);
		if (!material) continue;
		for (const [index, reference] of references.entries()) {
			if (reference.entryId !== undefined && (reference.entryId !== entry.id && reference.entryId !== edit?.id || allowedIds && !allowedIds.has(reference.entryId))) continue;
			const offset = reference.quote === undefined ? 0 : patterns[index]!.exec(material.text)?.index ?? -1;
			if (offset < 0) continue;
			reference.matchCount++;
			if (reference.matches.length < MAX_SOURCE_MATCHES) reference.matches.push({ entryId: entry.id, ...(edit ? { editEntryId: edit.id } : {}), offset });
		}
	}
	return references;
}

export function sourceReferenceStatus(reference: SourceReference): string {
	return reference.matchCount === 0 ? "unmatched" : reference.matchCount === 1 ? "matched" : "ambiguous";
}

export function sourceReferenceReceipt(references: SourceReference[]): string {
	return references.length === 0 ? "" : "Source quotes: " + references.map((reference, index) =>
		`#${index + 1} ${sourceReferenceStatus(reference)}${reference.matchCount > 1 ? ` (${reference.matchCount} entries)` : ""}`).join(", ") + ".";
}

/** The text checkpoint edits change: the checkpoint ledger plus the compaction changes shown after it in recovery. */
export function savedStateText(state: SessionState): string | undefined {
	const parts = [state.checkpoint?.data.ledger, state.delta && `${FOLDED_CHANGES_HEADING}\n${state.delta.data.ledger}`].filter((part) => part !== undefined);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function applyLedgerEdits(base: string, input: unknown): string {
	// Array.from turns sparse holes into undefined so every position is validated.
	const edits = Array.isArray(input) ? Array.from(input) : [];
	if (edits.length === 0 || !edits.every((edit) => edit && typeof edit === "object" && Object.keys(edit).every((key) => key === "oldText" || key === "newText") &&
		typeof edit.oldText === "string" && edit.oldText.length > 0 && typeof edit.newText === "string")) {
		throw validationError("edits must be a non-empty list of { oldText, newText } with non-empty oldText");
	}
	const failure = (message: string) => validationError(`${message}. The saved state these edits change:\n${base}`);
	const ranges = edits.map(({ oldText, newText }: { oldText: string; newText: string }, index) => {
		const start = base.indexOf(oldText);
		if (start < 0) throw failure(`edits[${index}].oldText was not found`);
		if (base.indexOf(oldText, start + 1) >= 0) throw failure(`edits[${index}].oldText occurs more than once; include more surrounding text`);
		return { start, end: start + oldText.length, newText, index };
	}).sort((a, b) => a.start - b.start);
	for (let i = 1; i < ranges.length; i++) {
		if (ranges[i].start < ranges[i - 1].end) throw failure(`edits[${ranges[i - 1].index}] and edits[${ranges[i].index}] overlap; merge them into one edit`);
	}
	return ranges.reduceRight((text, range) => text.slice(0, range.start) + range.newText + text.slice(range.end), base);
}

export function validateCheckpoint(
	params: CheckpointParameters,
	state: SessionState,
	entries: SessionEntry[],
): { data: AgentCheckpoint; estimatedLedgerTokens: number; ledgerBytes: number; ledgerTokenLimit: number } {
	if (!params || typeof params !== "object") throw validationError("parameters must be an object");
	if (Object.keys(params).some((key) => key !== "ledger" && key !== "edits" && key !== "sourceQuotes" && key !== "compact")) throw validationError("unsupported checkpoint parameter");
	// Callers that must fill every parameter send an empty ledger, or edits that change nothing, for the unused mode.
	if (typeof params.ledger === "string" && params.ledger.trim() === "") params = { ...params, ledger: undefined };
	const gaveEdits = Array.isArray(params.edits) && params.edits.length > 0;
	if (Array.isArray(params.edits) && Array.from(params.edits).every((edit) => edit && typeof edit === "object" && edit.oldText === edit.newText)) params = { ...params, edits: undefined };
	// Non-empty quotes alone keep the saved state; an empty list is a strict caller's placeholder.
	const quotesOnly = params.ledger === undefined && params.edits === undefined && Array.isArray(params.sourceQuotes) && params.sourceQuotes.length > 0;
	const editMode = params.edits !== undefined || quotesOnly;
	if (quotesOnly && params.compact !== undefined) throw validationError("compact needs a ledger or edits that update the saved state; sourceQuotes alone keep it unchanged");
	if (params.edits !== undefined && params.ledger !== undefined) throw validationError("provide either ledger (the complete state) or edits (changes to the saved state), not both");
	if (!editMode && params.ledger === undefined) {
		throw validationError(gaveEdits
			? "edits change nothing: each oldText equals its newText; give edits that change the saved state, a complete ledger, or sourceQuotes alone to keep the saved state and replace its quotes"
			: "provide ledger (the complete state), edits (changes to the saved state), or sourceQuotes alone (keeps the saved state and replaces its quotes)");
	}
	let ledger: string;
	if (editMode) {
		const base = savedStateText(state);
		if (base === undefined) throw validationError(`${quotesOnly ? "sourceQuotes alone" : "edits"} need a saved checkpoint or compaction changes; save a complete ledger first`);
		ledger = quotesOnly ? base : applyLedgerEdits(base, params.edits);
	} else {
		if (typeof params.ledger !== "string") throw validationError("ledger must be a non-empty string");
		ledger = params.ledger;
	}
	if (ledger.trim().length === 0) throw validationError("ledger must be a non-empty string");
	const ledgerTokenLimit = positiveIntegerEnv("LEDGER_CONTEXT_LEDGER_TOKENS", DEFAULT_LEDGER_TOKEN_LIMIT);
	const ledgerBytes = utf8Bytes(ledger);
	const estimatedLedgerTokens = ledgerTokenEstimate(ledger);
	const capacityError = ledgerCapacityError(ledger, ledgerTokenLimit);
	if (capacityError) {
		throw validationError(editMode ? `${capacityError} ${quotesOnly ? "in the saved state" : "after the edits"} (${estimatedLedgerTokens} estimated tokens); shorten it with more edits or save a complete ledger` : capacityError);
	}
	const sourceQuotes = params.sourceQuotes ?? [];
	if (!Array.isArray(sourceQuotes) || sourceQuotes.length > MAX_SOURCE_REFERENCES || sourceQuotes.some((quote) => !validSourceSelector({ quote }))) {
		throw validationError(`sourceQuotes must contain at most ${MAX_SOURCE_REFERENCES} non-empty source phrases of at most ${MAX_SOURCE_QUOTE_LENGTH} characters`);
	}
	const branchIds = new Set(entries.map((entry) => entry.id));
	if (!state.currentAgentRequest) throw validationError("checkpoint requires an active main-agent request snapshot");
	const requestHistoryPosition = state.currentAgentRequest.position;
	if (requestHistoryPosition.entryId !== null && !branchIds.has(requestHistoryPosition.entryId)) {
		throw validationError("the request history position is not on the current branch");
	}
	return {
		data: {
			schemaVersion: LEDGER_SCHEMA_VERSION,
			kind: "agent-checkpoint",
			ledger,
			sourceReferences: params.sourceQuotes === undefined
				? [...(state.checkpoint?.data.sourceReferences ?? []), ...(state.delta?.data.sourceReferences ?? [])].slice(0, MAX_SOURCE_REFERENCES)
				: resolveSourceReferences(sourceQuotes.map((quote) => ({ quote })), entries.slice(0, positionStartIndex(entries, requestHistoryPosition))),
			requestHistoryPosition,
			sourceWindowId: state.activeWindowId,
			inputCoverage: { measurement: "unmeasured", source: "agent-context", snapshotThrough: requestHistoryPosition.entryId, recoveryBasis: state.currentAgentRequest.recoveryBasis },
		},
		estimatedLedgerTokens,
		ledgerBytes,
		ledgerTokenLimit,
	};
}

/** Model-facing lines for saved source references. */
export function sourceReferenceLines(references: SourceReference[]): string[] {
	return references.map((reference) => {
		const label = reference.quote !== undefined ? JSON.stringify(reference.quote) : `entry ${reference.entryId}`;
		if (reference.matchCount === 0) return `- ${label}: unmatched`;
		const more = reference.matchCount > reference.matches.length ? ` and ${reference.matchCount - reference.matches.length} more` : "";
		return `- ${label}: ${sourceReferenceStatus(reference)} in ${reference.matches.map((match) => `${historyEntryReference(match.entryId)}${match.editEntryId ? ` (edited by ${historyEntryReference(match.editEntryId)})` : ""}`).join(", ")}${more}`;
	});
}

export function renderBootstrap(
	entries: SessionEntry[],
	state: Pick<SessionState, "checkpoint" | "delta">,
	details: LedgerCompactionDetails,
	budgets: ContentBudgets,
	customInstructions?: string,
	/** The mode of the checkpoint call that asked for this compaction. */
	requested?: CompactMode,
): string {
	const checkpoint = state.checkpoint;
	const slot = details.checkpointEntryId === (checkpoint?.entryId ?? null) ? details.delta : { status: "empty" } as const;
	const delta = slot.status === "generated" ? slot.record : (slot.status === "reused" || slot.status === "stale") ? state.delta?.data : undefined;
	for (const [kind, ledger, limit] of [["checkpoint", checkpoint?.data.ledger, budgets.ledgerTokens], ["delta", delta?.ledger, budgets.deltaTokens]] as const) {
		if (ledger !== undefined) {
			const error = ledgerCapacityError(ledger, limit);
			if (error) throw new Error(`stored ${kind} cannot fit the current budget: ${error}; select a model/budget that can hold the saved state`);
		}
	}
	const deltaEntryId = slot.status === "reused" || slot.status === "stale" ? slot.sourceCompactionEntryId : null;
	const after = delta?.scope.throughEntryId ?? checkpoint?.data.requestHistoryPosition.entryId ?? null;
	const references = [...(checkpoint?.data.sourceReferences ?? []), ...(delta?.sourceReferences ?? [])];
	const later = pendingHistoryRange(entries.slice(0, positionStartIndex(entries, details.snapshotPosition)), { entryId: after, branchDepth: 0 });
	const failed = slot.status === "stale" || slot.status === "unavailable";
	const deltaBody = delta?.ledger ?? (slot.status === "unavailable" ? "(none)" : "No changes after the checkpoint needed a summary.");
	return [
		"# Ledger Context Recovery",
		'The earlier conversation was compacted, and you are taking over from the agent that wrote the checkpoint below. A checkpoint can omit or misstate what the user asked, so you MUST rebuild the user\'s intent from history before your next step (see "Before you continue"). The messages after this summary are kept verbatim.',
		"",
		`## Checkpoint${checkpoint ? ` (${historyEntryReference(checkpoint.entryId)})` : ""}`,
		checkpoint?.data.ledger ?? "No agent checkpoint was saved yet. Rebuild the working state from the changes below and the kept messages.",
		"",
		`## Changes after the checkpoint${deltaEntryId ? ` (from ${historyEntryReference(deltaEntryId)})` : ""}`,
		...(failed ? ["Delta update failed for this compaction; the checkpoint and the earlier changes shown here still hold. Rebuild newer events from the kept messages and history."] : []),
		deltaBody,
		...(references.length ? ["", "## Evidence references", ...sourceReferenceLines(references)] : []),
		...(customInstructions?.trim() ? ["", "## Compaction focus", customInstructions.trim()] : []),
		"",
		"## Before you continue",
		...(requested === "continue" ? ["- Your checkpoint call asked for this compaction right after its tool batch."]
			: requested === "stop" ? ["- Your checkpoint call asked for this compaction when you ended your turn."] : []),
		'- You MUST rebuild the user\'s intent from history before your next step: call history_list_items with filter.kinds=["user_input"] (newest first; follow nextCursor as needed), then read the needed messages in full with history_read (use view="many" for several entries).',
		"- Compare those original user requests with the checkpoint and changes above; update the checkpoint (with edits or ledger) only if the saved state missed or misstated something, then continue the task.",
		"- The checkpoint is your saved state and the changes update it; later user corrections and actual tool results override saved state. Verify before repeating any action with side effects.",
		`- Events after the saved state: ${later.fromEntryId && later.toEntryId ? `entries ${later.fromEntryId} to ${later.toEntryId}` : "none"}.`,
		"- Find other evidence with history_search, read entries or tool exchanges with history_read, and inspect window summaries with history_list_windows.",
	].join("\n");
}
