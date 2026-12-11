import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	MAX_HISTORY_IDENTIFIER_LENGTH,
	MAX_SOURCE_MATCHES,
	MAX_SOURCE_QUOTE_LENGTH,
	MAX_SOURCE_REFERENCES,
	RECOVERY_NUDGE_MESSAGE_TYPE,
	REMINDER_MESSAGE_TYPE,
	USAGE_MESSAGE_TYPE,
} from "./constants.ts";
import type {
	HistoryPageTool,
	RequestHistoryPosition,
	SessionState,
	SourceMatch,
	SourceReference,
	SourceSelector,
} from "./types.ts";

export function utf8Bytes(value: string): number {
	return new TextEncoder().encode(value).length;
}

export function safeJson(value: unknown): string {
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return String(value);
	}
}

export function decodedBase64Payload(value: unknown): Buffer | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	try {
		const decoded = Buffer.from(value, "base64");
		return decoded.length > 0 && decoded.toString("base64") === value ? decoded : undefined;
	} catch {
		return undefined;
	}
}

export function encodedPayloadBytes(data: unknown): number {
	if (typeof data !== "string") return 0;
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function payloadReference(entryId: string, contentIndex: number): string {
	return `pi://entry/${entryId}/content/${contentIndex}`;
}

export function validationError(message: string): Error {
	return new Error(`checkpoint validation failed: ${message}`);
}

export function historyValidationError(message: string): Error {
	return new Error(`history validation failed: ${message}`);
}

export function historyCursorError(message: string, tool: HistoryPageTool = "history_search"): Error {
	return new Error(`history_cursor_invalid: ${message}. Pass nextCursor with the same query arguments as the first page, or call ${tool} without cursor to start over.`);
}

export function historyCapacityError(tool: "history_read" | HistoryPageTool, tokenLimit: number, metadataTokens: number): Error {
	return new Error(`history_output_capacity: ${tool} needs about ${metadataTokens} tokens for one result, above the ${tokenLimit}-token output budget. Request less (limit, maxChars, length or projection=references) or pass truncate=false.`);
}

export function validSourceSelector(value: unknown): value is SourceSelector {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const selector = value as SourceSelector;
	return Object.keys(value).every((key) => key === "entryId" || key === "quote") &&
		(selector.entryId !== undefined || selector.quote !== undefined) &&
		(selector.entryId === undefined || (typeof selector.entryId === "string" && selector.entryId.length > 0 && selector.entryId.length <= MAX_HISTORY_IDENTIFIER_LENGTH)) &&
		(selector.quote === undefined || (typeof selector.quote === "string" && selector.quote.trim().length > 0 && selector.quote.length <= MAX_SOURCE_QUOTE_LENGTH));
}

export function validSourceReferences(value: unknown): value is SourceReference[] {
	return Array.isArray(value) && value.length <= MAX_SOURCE_REFERENCES && value.every((reference) => {
		if (!reference || typeof reference !== "object") return false;
		const { matches, matchCount, ...selector } = reference;
		return validSourceSelector(selector) && Number.isSafeInteger(matchCount) && matchCount >= 0 &&
			Array.isArray(matches) && matches.length === Math.min(matchCount, MAX_SOURCE_MATCHES) &&
			new Set(matches.map((match: SourceMatch) => match?.entryId)).size === matches.length &&
			matches.every((match: SourceMatch) => match && typeof match.entryId === "string" && match.entryId.length > 0 && match.entryId.length <= MAX_HISTORY_IDENTIFIER_LENGTH &&
				(match.editEntryId === undefined || (typeof match.editEntryId === "string" && match.editEntryId.length > 0 && match.editEntryId.length <= MAX_HISTORY_IDENTIFIER_LENGTH)) &&
				Number.isSafeInteger(match.offset) && match.offset >= 0 && Object.keys(match).every((key) => ["entryId", "editEntryId", "offset"].includes(key)));
	});
}

export function historyEntryReference(entryId: string): string {
	return `pi://entry/${entryId}`;
}

export function positionStartIndex(entries: SessionEntry[], position: RequestHistoryPosition | null): number {
	if (position?.entryId) {
		const index = entries.findIndex((entry) => entry.id === position.entryId);
		if (index >= 0) return index + 1;
		throw new Error(`history position ${position.entryId} is outside the current branch`);
	}
	return 0;
}

export function sameRequestPosition(a: RequestHistoryPosition, b: RequestHistoryPosition): boolean {
	return a.entryId === b.entryId && a.branchDepth === b.branchDepth;
}

/** Ledger notices: checkpoint reminders, usage notices, and recovery nudges, which stay out of ledgers, deltas, source quotes and new work. */
export function isLedgerNotice(customType: string): boolean {
	return customType === REMINDER_MESSAGE_TYPE || customType === USAGE_MESSAGE_TYPE || customType === RECOVERY_NUDGE_MESSAGE_TYPE;
}

export function isHistoryToolName(name: string | undefined): boolean {
	return name === "history_read" || name === "history_search" ||
		name === "history_list_items" || name === "history_list_windows";
}

export function isMaintenanceToolName(name: string | undefined): boolean {
	return name === "checkpoint" || name === "get_context_remaining" || isHistoryToolName(name);
}

export function isMaintenanceToolCall(block: any): boolean {
	return block?.type === "toolCall" && isMaintenanceToolName(typeof block.name === "string" ? block.name : undefined);
}

export function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
	try {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	} catch {
		// Reporting must never turn a handled checkpoint/compaction failure into a host fallback.
	}
}

/** Stops the operation when the branch's ledger records cannot be read back. */
export function stopOnRecoveryError(state: SessionState, ctx: ExtensionContext): void {
	if (!state.recoveryError) return;
	notify(ctx, `Ledger Context stopped: ${state.recoveryError}`, "error");
	ctx.abort();
	throw new Error(`Ledger Context stopped: ${state.recoveryError}`);
}
