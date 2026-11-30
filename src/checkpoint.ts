import { randomUUID } from "node:crypto";
import {
	DEFAULT_COMPACTION_SETTINGS,
	buildSessionProjection,
	type AgentBeforeSettleEvent,
	type CustomMessageEntryDraft,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBoundaryDraft,
	type SessionEntry,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { CHECKPOINT_ENTRY_TYPE, COMPACTION_NOTE_TYPE } from "./constants.ts";
import type {
	AgentCheckpoint,
	CheckpointReceiptDetails,
	CompactMode,
	LedgerContextSettingsReader,
	SessionState,
} from "./types.ts";
import { notify, sameRequestPosition, stopOnRecoveryError } from "./primitives.ts";
import {
	contentBudgets,
	estimateMessageTokens,
	knownLimit,
	ledgerTokenEstimate,
	limitsModel,
	nativeCompactionSettings,
	requestFixedTokens,
} from "./config.ts";
import { messageToolCallIds, messageToolResultId } from "./projection.ts";
import {
	buildCompactionDetails,
	hydrateState,
	parseAgentCheckpoint,
	requestPositionForContext,
} from "./state-validation.ts";
import { renderBootstrap } from "./bootstrap.ts";

export function matchesCheckpointEntry(entry: SessionEntry, data: AgentCheckpoint): boolean {
	if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY_TYPE) return false;
	const parsed = parseAgentCheckpoint(entry.data);
	return (
		parsed !== undefined &&
		parsed.ledger === data.ledger &&
		parsed.sourceWindowId === data.sourceWindowId &&
		JSON.stringify(parsed.sourceReferences) === JSON.stringify(data.sourceReferences) &&
		sameRequestPosition(parsed.requestHistoryPosition, data.requestHistoryPosition) &&
		JSON.stringify(parsed.inputCoverage) === JSON.stringify(data.inputCoverage)
	);
}

export function appendCheckpoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	data: AgentCheckpoint,
): { entryId: string; saveScope: CheckpointReceiptDetails["saveScope"] } {
	const previousLeafId = ctx.sessionManager.getLeafId();
	try {
		pi.appendEntry(CHECKPOINT_ENTRY_TYPE, data);
		const entry = ctx.sessionManager.getLeafEntry();
		if (!entry || entry.id === previousLeafId || !matchesCheckpointEntry(entry, data)) {
			throw new Error("pi did not expose the newly appended checkpoint entry");
		}
		const saveScope = ctx.sessionManager.getSessionFile() ? "persistent" : "process-memory";
		return { entryId: entry.id, saveScope };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		try {
			ctx.abort();
		} catch {
			// The host may already be finishing the failed tool operation.
		}
		const message = `checkpoint not saved after a session log error: ${reason}. The previous checkpoint stays in effect.`;
		notify(ctx, message, "error");
		throw new Error(message);
	}
}

export function saveAgentCheckpoint(pi: ExtensionAPI, ctx: ExtensionContext, state: SessionState, data: AgentCheckpoint) {
	const saved = appendCheckpoint(pi, ctx, data);
	state.checkpoint = { entryId: saved.entryId, data };
	state.delta = undefined;
	return saved;
}

/** The assistant entry holding a checkpoint call: a checkpoint's own compaction keeps the branch from there. */
export function toolCallEntryIndex(entries: SessionEntry[], toolCallId: string): number {
	for (let index = entries.length - 1; index >= 0; index--) if (messageToolCallIds(entries[index]).includes(toolCallId)) return index;
	return -1;
}

/** Like Pi's "session too small": the conversation before the cut, without the system prompt and latest summary, fits what Pi keeps verbatim anyway. */
export function compactionTooSmall(entries: SessionEntry[], cut: number, keepRecentTokens: number): boolean {
	if (cut < 0) return true;
	const positions = new Map(entries.map((entry, index) => [entry.id, index]));
	const removable = buildSessionProjection(entries).entries
		.filter((entry) => entry.sourceEntry.type !== "compaction" && (positions.get(entry.sourceEntry.id) ?? entries.length) < cut)
		.flatMap((entry) => entry.messages)
		.filter((message) => message.role !== "system");
	return estimateMessageTokens(removable) <= keepRecentTokens;
}

/** Why the compaction checkpoint call `toolCallId` asked for did not happen. */
export function compactionNote(toolCallId: string, reason: string): CustomMessageEntryDraft {
	return {
		type: "custom_message",
		customType: COMPACTION_NOTE_TYPE,
		content: `Ledger Context did not compact onto your checkpoint: ${reason}.`,
		display: true,
		details: { toolCallId },
	};
}

/**
 * The compaction a checkpoint call asked for, as a boundary entry: the run goes on without an abort. The checkpoint covers
 * everything before its call, so no delta is generated, while keeping up to keepRecentTokens of preceding context when room
 * permits. When no pre-cut entries are kept, a call alone in its message is dropped with its result, keeping the ledger out
 * of the new window twice; a call beside others keeps the branch from its message on, for their results. The compaction goes
 * first among the boundary's entries, so those that earlier handlers proposed join the new window.
 */
export function buildCheckpointCompaction(
	state: SessionState,
	pi: ExtensionAPI,
	event: TurnEndEvent | AgentBeforeSettleEvent,
	ctx: ExtensionContext,
	mode: CompactMode,
	settingsReader?: LedgerContextSettingsReader,
): { entries: SessionBoundaryDraft[]; proposed?: { windowId: string } | "note" } | undefined {
	const pending = state.pendingCompaction;
	if (!pending || pending.proposed || pending.mode !== mode) return undefined;
	if (event.type === "turn_end" && !event.toolResults.some((result) => result.toolCallId === pending.toolCallId)) return undefined;
	stopOnRecoveryError(state, ctx);
	const skip = (reason: string): { entries: SessionBoundaryDraft[]; proposed: "note" } => ({
		proposed: "note",
		entries: [...event.entries, compactionNote(pending.toolCallId, reason)],
	});
	if (event.outcome !== "completed") return skip(event.outcome === "aborted" ? "the run was aborted" : "the model request failed");
	// Set at a turn boundary when an earlier handler stopped the run.
	if (ctx.signal?.aborted) return skip("the run was stopped at this boundary");
	const entries = ctx.sessionManager.getBranch();
	hydrateState(state, entries, ctx, false);
	if (state.recoveryError) return skip(state.recoveryError);
	const cut = toolCallEntryIndex(entries, pending.toolCallId);
	const checkpointIndex = state.checkpoint ? entries.findIndex((entry) => entry.id === state.checkpoint!.entryId) : -1;
	if (cut < 0 || checkpointIndex <= cut) return skip("its checkpoint is no longer the latest one on this branch");
	// A later compaction already removed history; cutting at the checkpoint call again would bring it back.
	if ([...entries.slice(cut), ...event.entries].some((entry) => entry.type === "compaction")) return skip("Already compacted");
	const compacted = new Set(entries.slice(0, cut).map((entry) => entry.id));
	if ([...entries.slice(cut), ...event.entries].some((entry) => entry.type === "context_edit" && compacted.has(entry.targetId))) {
		return skip("a context edit after the checkpoint call changes history the checkpoint covers; save a checkpoint that includes it");
	}
	try {
		const limits = limitsModel(ctx);
		const budgets = contentBudgets(limits.model?.contextWindow ?? 0);
		const keepRecentTokens = nativeCompactionSettings(ctx, settingsReader).compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
		const positions = new Map(entries.map((entry, index) => [entry.id, index]));
		// Drop any prior compaction entry (whose raw index follows its kept pre-compaction tail); boundary drafts default to entries.length.
		const preview = event.context.contextEntries.filter((entry) => entry.sourceEntry.type !== "compaction");
		const entryPosition = (entry: (typeof preview)[number]) => positions.get(entry.sourceEntry.id) ?? entries.length;
		const nonSystemMessages = (entry: (typeof preview)[number]) => entry.messages.filter((message) => message.role !== "system");
		const alone = messageToolCallIds(entries[cut]).length === 1;
		const result = alone ? entries.findIndex((entry, index) => index > cut && messageToolResultId(entry) === pending.toolCallId) : -1;
		const noPreCutFirstKeptId = result < 0 ? entries[cut].id : (entries[result + 1]?.id ?? null);
		const windowId = `window:${ctx.sessionManager.getSessionId()}:${randomUUID()}`;
		const snapshotPosition = requestPositionForContext(entries);
		const availableTokens = knownLimit(limits.model?.contextWindow) - requestFixedTokens(pi, ctx) - budgets.outputReserveTokens;

		let firstKeptEntryId = noPreCutFirstKeptId;
		let details = buildCompactionDetails(state, entries, firstKeptEntryId, windowId, { status: "empty" }, snapshotPosition);
		let summary = renderBootstrap(entries, state, details, budgets, undefined, pending.mode);
		const summaryTokens = ledgerTokenEstimate(summary);
		const postCutTokens = estimateMessageTokens(preview.filter((entry) => entryPosition(entry) >= cut).flatMap(nonSystemMessages));
		const preCutCap = Math.min(keepRecentTokens, availableTokens - summaryTokens - postCutTokens);
		const preCut = preview.filter((entry) => entryPosition(entry) < cut);
		const isValidCutPoint = (entry: (typeof preview)[number]) => {
			const messages = nonSystemMessages(entry);
			return messages.length > 0 && messages.some((message) => message.role !== "toolResult");
		};
		if (preCutCap > 0 && preCut.length > 0) {
			let accumulated = 0;
			let sliceStart = 0;
			for (let index = preCut.length - 1; index >= 0; index--) {
				const messageTokens = estimateMessageTokens(nonSystemMessages(preCut[index]));
				if (messageTokens === 0) continue;
				if (accumulated + messageTokens > preCutCap) {
					sliceStart = index + 1;
					break;
				}
				accumulated += messageTokens;
				if (accumulated === preCutCap) {
					sliceStart = index;
					break;
				}
			}
			const chosen = preCut.slice(sliceStart).find(isValidCutPoint);
			if (chosen) firstKeptEntryId = chosen.sourceEntry.id;
		}
		if (firstKeptEntryId !== noPreCutFirstKeptId) {
			details = buildCompactionDetails(state, entries, firstKeptEntryId, windowId, { status: "empty" }, snapshotPosition);
			summary = renderBootstrap(entries, state, details, budgets, undefined, pending.mode);
		}
		const keptTokensFor = (keptId: string | null) => {
			const keptIndex = keptId === null ? entries.length : (positions.get(keptId) as number);
			return estimateMessageTokens(preview.filter((entry) => entryPosition(entry) >= keptIndex).flatMap(nonSystemMessages));
		};
		let keptTokens = keptTokensFor(firstKeptEntryId);
		let requiredTokens = ledgerTokenEstimate(summary) + keptTokens;
		if (firstKeptEntryId !== noPreCutFirstKeptId && requiredTokens > availableTokens) {
			firstKeptEntryId = noPreCutFirstKeptId;
			details = buildCompactionDetails(state, entries, firstKeptEntryId, windowId, { status: "empty" }, snapshotPosition);
			summary = renderBootstrap(entries, state, details, budgets, undefined, pending.mode);
			keptTokens = keptTokensFor(firstKeptEntryId);
			requiredTokens = ledgerTokenEstimate(summary) + keptTokens;
		}
		if (requiredTokens > availableTokens) return skip(`the recovery summary and the kept messages need ${requiredTokens} tokens, above the ${availableTokens}-token budget`);
		return {
			proposed: { windowId: details.windowId },
			entries: [{ type: "compaction" as const, summary, firstKeptEntryId, details }, ...event.entries],
		};
	} catch (error) {
		return skip(error instanceof Error ? error.message : String(error));
	}
}
