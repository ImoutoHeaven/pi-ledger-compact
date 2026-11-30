import {
	sessionEntryToContextMessages,
	type CustomMessageEntryDraft,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_LEDGER_GUIDELINES,
	LEDGER_SCHEMA_VERSION,
	RECOVERY_NUDGE_MESSAGE_TYPE,
	REMINDER_MESSAGE_TYPE,
	USAGE_MESSAGE_TYPE,
	VIRTUAL_MODEL_API,
} from "./constants.ts";
import type {
	ContextMessage,
	LedgerContextSettingsReader,
	MessageLike,
	RecoveryNudgeDetails,
	ReminderDetails,
	ReminderPressure,
	ReminderUsage,
	RequestHistoryPosition,
	SessionState,
	UsageDetails,
	VolumeMeasurement,
} from "./types.ts";
import {
	historyEntryReference,
	isHistoryToolName,
	isLedgerNotice,
	isMaintenanceToolCall,
	isMaintenanceToolName,
	positionStartIndex,
} from "./primitives.ts";
import {
	contentBudgets,
	estimateMessageTokens,
	limitsModel,
	nativeCompactionSettings,
	recoveryNudgeEnabled,
	reminderIntervalTokens,
	reminderThresholds,
	requestFixedTokens,
	usageNoticePercent,
} from "./config.ts";
import {
	contextEdits,
	editedHistoryEntry,
	entryMessage,
	providerMessageTokens,
} from "./projection.ts";
import {
	isLedgerCompactionDetails,
	latestBranchCompaction,
	latestLedgerCompaction,
} from "./state-validation.ts";

export function reminderUsage(pi: ExtensionAPI, ctx: ExtensionContext, settingsReader?: LedgerContextSettingsReader): ReminderUsage | undefined {
	const usage = ctx.getContextUsage();
	const contextWindow = usage?.contextWindow ?? limitsModel(ctx).model?.contextWindow ?? 0;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
	const usageKnown = usage?.tokens !== null && usage?.tokens !== undefined && Number.isFinite(usage.tokens) && usage.tokens >= 0;
	let tokens: number;
	if (usageKnown) {
		tokens = Math.floor(usage.tokens as number);
	} else {
		const visibleMessages = ctx.sessionManager.buildSessionProjection().messages.filter((message) => message.role !== "system");
		tokens = providerMessageTokens(visibleMessages) + requestFixedTokens(pi, ctx);
	}
	let outputReserve: number;
	try {
		outputReserve = contentBudgets(contextWindow).outputReserveTokens;
	} catch {
		return undefined;
	}
	const native = nativeCompactionSettings(ctx, settingsReader);
	const windowBoundary = Math.max(0, contextWindow - outputReserve);
	const nativeBoundaryKnown = native.compaction?.enabled === true && native.error === undefined;
	const nativeBoundaryMode: ReminderUsage["nativeBoundaryMode"] = native.error
		? "unknown"
		: native.compaction?.enabled === true
			? "native"
			: "disabled";
	const boundaryTokens = nativeBoundaryKnown
		? Math.max(0, Math.min(windowBoundary, contextWindow - native.compaction!.reserveTokens))
		: windowBoundary;
	return {
		contextWindow,
		tokens,
		usageKind: usageKnown ? "pi-context-usage" : "projected-content-estimate",
		modelRemaining: Math.max(0, contextWindow - tokens),
		boundaryTokens,
		boundaryRemaining: boundaryTokens - tokens,
		configSource: native.error ? `${native.source} (unknown: ${native.error})` : native.source,
		nativeBoundaryMode,
		nativeCompactionDue: ctx.model?.api !== VIRTUAL_MODEL_API && nativeBoundaryKnown && tokens > contextWindow - native.compaction!.reserveTokens,
	};
}

/** What a model reads about its context use: tokens in context against the model window, and the room left before the boundary. */
export function usageText(usage: { usedTokens: number; contextWindow: number; effectiveBoundaryTokens: number; usageKind: ReminderUsage["usageKind"] }): string {
	const percent = Math.round((100 * usage.usedTokens) / usage.contextWindow);
	const estimated = usage.usageKind === "pi-context-usage" ? "" : ", estimated";
	return `${usage.usedTokens} of ${usage.contextWindow} tokens (${percent}%${estimated}); ${Math.max(0, usage.effectiveBoundaryTokens - usage.usedTokens)} until the compaction boundary`;
}

export function reminderText(details: ReminderDetails, previousReminderEntryId: string | undefined): string {
	const pressure = details.pressure === "urgent" ? ", and the context is nearly full" : details.pressure === "filling" ? ", and the context is filling up" : "";
	const work = `${details.newWorkTokens} tokens of new work since your last checkpoint${pressure}`;
	return [
		previousReminderEntryId
			? `Ledger Context reminder (repeating ${historyEntryReference(previousReminderEntryId)}): ${work}.`
			: `Ledger Context reminder: ${work}.`,
		`Context: ${usageText(details)}.`,
		"Call the checkpoint tool once now, then continue the task.",
		CHECKPOINT_LEDGER_GUIDELINES,
		`This notice is for window ${details.windowId} with checkpoint ${details.checkpointEntryId ?? "none"}; any later checkpoint or compaction fulfils it. Leave the notice itself out of the ledger and sourceQuotes.`,
	].join("\n");
}

export function volumeMessagesForEntry(entry: SessionEntry): ContextMessage[] {
	if (entry.type === "custom_message") return isLedgerNotice(entry.customType) ? [] : sessionEntryToContextMessages(entry) as ContextMessage[];
	if (entry.type !== "message") return [];
	// Pi's convertToLlm drops bash executions excluded from context.
	if (entry.message.role === "bashExecution") return entry.message.excludeFromContext ? [] : sessionEntryToContextMessages(entry) as ContextMessage[];
	const message = entry.message as MessageLike;
	if (message.role === "user") return sessionEntryToContextMessages(entry) as ContextMessage[];
	if (message.role === "toolResult") {
		return isMaintenanceToolName(message.toolName) ? [] : sessionEntryToContextMessages(entry) as ContextMessage[];
	}
	if (message.role !== "assistant") return [];
	if (!Array.isArray(message.content)) return [];
	const toolCalls = message.content.filter((block: any) => block?.type === "toolCall");
	if (toolCalls.length > 0 && toolCalls.every(isMaintenanceToolCall)) return [];
	const content = message.content.filter((block: any) =>
		block?.type === "text" || block?.type === "thinking" || block?.type === "reasoning" ||
		(block?.type === "toolCall" && !isMaintenanceToolCall(block)),
	);
	return content.length > 0 ? [{ ...message, content } as ContextMessage] : [];
}

export function volumeMeasurement(entries: SessionEntry[], startIndex: number): VolumeMeasurement {
	let tokens = 0;
	let fromEntryId: string | null = null;
	let toEntryId: string | null = null;
	const edits = contextEdits(entries);
	for (let index = Math.max(0, startIndex); index < entries.length; index++) {
		const effective = editedHistoryEntry(entries[index], edits.get(entries[index].id));
		const messages = effective ? volumeMessagesForEntry(effective) : [];
		if (messages.length === 0) continue;
		tokens += estimateMessageTokens(messages);
		fromEntryId ??= entries[index].id;
		toEntryId = entries[index].id;
	}
	return { tokens, fromEntryId, toEntryId };
}

export function volumeOrigin(state: SessionState, entries: SessionEntry[]): { position: RequestHistoryPosition; checkpointEntryId: string | null; windowId: string } {
	const checkpointPosition = state.checkpoint?.data.requestHistoryPosition ?? { entryId: null, branchDepth: 0 };
	const compaction = latestBranchCompaction(entries);
	const compactionIndex = compaction ? entries.findIndex((entry) => entry.id === compaction.id) : -1;
	return {
		position: compactionIndex >= positionStartIndex(entries, checkpointPosition)
			? { entryId: compaction!.id, branchDepth: compactionIndex + 1 }
			: checkpointPosition,
		checkpointEntryId: state.checkpoint?.entryId ?? null,
		windowId: compaction ? (isLedgerCompactionDetails(compaction.details) ? compaction.details.windowId : `compaction:${compaction.id}`) : state.activeWindowId,
	};
}

export function isReminderDetails(value: unknown): value is ReminderDetails {
	if (!value || typeof value !== "object") return false;
	const input = value as Record<string, unknown>;
	const count = (field: unknown) => Number.isSafeInteger(field) && (field as number) >= 0;
	return input.schemaVersion === LEDGER_SCHEMA_VERSION &&
		typeof input.windowId === "string" && input.windowId.length > 0 &&
		(input.originEntryId === null || typeof input.originEntryId === "string") &&
		(input.checkpointEntryId === null || typeof input.checkpointEntryId === "string") &&
		count(input.sequence) &&
		(input.pressure === "none" || input.pressure === "filling" || input.pressure === "urgent") &&
		count(input.newWorkTokens);
}

/**
 * The checkpoint request due now, if any. New work is counted from the latest checkpoint or compaction (the origin).
 * The first request of an origin follows one interval of new work, or half an interval once the context reaches the
 * soft lead time. An unanswered request is repeated once after a quarter interval more work, and once more when the
 * context first reaches the urgent lead time.
 */
export function dueReminder(
	state: SessionState,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settingsReader: LedgerContextSettingsReader | undefined,
): CustomMessageEntryDraft & { details: ReminderDetails } | undefined {
	const usage = reminderUsage(pi, ctx, settingsReader);
	// The compaction that Pi runs before the next model request fulfils any request.
	if (!usage || usage.nativeCompactionDue) return undefined;
	const entries = ctx.sessionManager.getBranch();
	const origin = volumeOrigin(state, entries);
	const work = volumeMeasurement(entries, positionStartIndex(entries, origin.position));
	if (work.fromEntryId === null || work.toEntryId === null) return undefined;
	const thresholds = reminderThresholds(usage.contextWindow);
	const interval = reminderIntervalTokens(usage.boundaryTokens, thresholds.soft);
	const pressure: ReminderPressure = usage.boundaryRemaining <= thresholds.urgent ? "urgent" : usage.boundaryRemaining <= thresholds.soft ? "filling" : "none";
	// Entry IDs, unlike the initial window ID, stay the same in a forked session.
	const earlier = entries.flatMap((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE && isReminderDetails(entry.details) &&
		entry.details.originEntryId === origin.position.entryId && entry.details.checkpointEntryId === origin.checkpointEntryId
		? [{ id: entry.id, details: entry.details }] : []);
	const last = earlier.at(-1);
	const due = !last
		? work.tokens >= interval || (pressure !== "none" && work.tokens >= interval / 2)
		: (earlier.length === 1 && work.tokens >= last.details.newWorkTokens + interval / 4) ||
			(pressure === "urgent" && earlier.every((reminder) => reminder.details.pressure !== "urgent"));
	if (!due) return undefined;
	const details: ReminderDetails = {
		schemaVersion: LEDGER_SCHEMA_VERSION,
		windowId: origin.windowId,
		originEntryId: origin.position.entryId,
		checkpointEntryId: origin.checkpointEntryId,
		sequence: earlier.length,
		pressure,
		newWorkTokens: work.tokens,
		intervalTokens: interval,
		fromEntryId: work.fromEntryId,
		toEntryId: work.toEntryId,
		contextWindow: usage.contextWindow,
		usedTokens: usage.tokens,
		usageKind: usage.usageKind,
		effectiveBoundaryTokens: usage.boundaryTokens,
		nativeBoundaryMode: usage.nativeBoundaryMode,
		configSource: usage.configSource,
	};
	return { type: "custom_message", customType: REMINDER_MESSAGE_TYPE, content: reminderText(details, last?.id), display: false, details };
}

/** The context use, as used and window tokens, that the current window already showed: in notices, reminders and get_context_remaining results. */
export function shownUsage(entries: SessionEntry[]): Array<[number, number]> {
	const shown: Array<[number, number]> = [];
	const add = (used: unknown, window: unknown) => {
		if (Number.isFinite(used) && Number.isFinite(window) && (window as number) > 0) shown.push([used as number, window as number]);
	};
	const compaction = latestBranchCompaction(entries);
	for (const entry of compaction ? entries.slice(entries.indexOf(compaction) + 1) : entries) {
		const details = (entry.type === "custom_message" && isLedgerNotice(entry.customType) ? entry.details
			: entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "get_context_remaining" ? entry.message.details : undefined) as
			Record<string, unknown> | undefined;
		if (details) add(details.usedTokens, details.contextWindow ?? details.contextWindowTokens);
	}
	return shown;
}

/**
 * The usage notice due now, if any: once the context reaches a new step of the model window that the current window has not
 * shown yet. A jump over several steps gives one notice.
 */
export function dueUsageNotice(
	state: SessionState,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settingsReader: LedgerContextSettingsReader | undefined,
): CustomMessageEntryDraft & { details: UsageDetails } | undefined {
	const step = usageNoticePercent();
	if (step === 0) return undefined;
	const usage = reminderUsage(pi, ctx, settingsReader);
	// The compaction that Pi runs before the next model request changes the usage anyway.
	if (!usage || usage.nativeCompactionDue) return undefined;
	const level = (used: number, window: number) => Math.floor((100 * used) / window / step);
	const current = level(usage.tokens, usage.contextWindow);
	const entries = ctx.sessionManager.getBranch();
	if (current < 1 || shownUsage(entries).some(([used, window]) => level(used, window) >= current)) return undefined;
	const origin = volumeOrigin(state, entries);
	const details: UsageDetails = {
		schemaVersion: LEDGER_SCHEMA_VERSION,
		windowId: origin.windowId,
		stepPercent: step,
		contextWindow: usage.contextWindow,
		usedTokens: usage.tokens,
		usageKind: usage.usageKind,
		effectiveBoundaryTokens: usage.boundaryTokens,
		newWorkTokens: volumeMeasurement(entries, positionStartIndex(entries, origin.position)).tokens,
	};
	const content = `Ledger Context usage: ${usageText(details)}; ${details.newWorkTokens} tokens of new work since your last checkpoint or compaction.`;
	return { type: "custom_message", customType: USAGE_MESSAGE_TYPE, content, display: false, details };
}

/** At most once per compacted window, nudges the agent after ordinary work if no history tool ran in that window yet. */
export function dueRecoveryNudge(
	ctx: ExtensionContext,
	event: TurnEndEvent,
): (CustomMessageEntryDraft & { details: RecoveryNudgeDetails }) | undefined {
	if (!recoveryNudgeEnabled()) return undefined;
	const entries = ctx.sessionManager.getBranch();
	const compaction = latestLedgerCompaction(entries);
	if (!compaction || !isLedgerCompactionDetails(compaction.details)) return undefined;
	const afterCompaction = entries.slice(entries.indexOf(compaction) + 1);
	if (afterCompaction.some((entry) => {
		const message = entryMessage(entry);
		return message?.role === "assistant" && Array.isArray(message.content) &&
			message.content.some((block: any) => block?.type === "toolCall" && isHistoryToolName(block.name));
	})) return undefined;
	if (!event.toolResults.some((result) => !isMaintenanceToolName(result.toolName))) return undefined;
	if (afterCompaction.some((entry) =>
		entry.type === "custom_message" &&
		entry.customType === RECOVERY_NUDGE_MESSAGE_TYPE &&
		Boolean(entry.details && typeof entry.details === "object") &&
		(entry.details as { compactionEntryId?: unknown }).compactionEntryId === compaction.id
	)) return undefined;
	const details: RecoveryNudgeDetails = {
		schemaVersion: LEDGER_SCHEMA_VERSION,
		windowId: compaction.details.windowId,
		compactionEntryId: compaction.id,
	};
	const content = `Ledger Context notice: your context was compacted (${historyEntryReference(compaction.id)}) and you have not rebuilt the user's intent from history in this window. Call history_list_items with filter.kinds=["user_input"], then read the needed messages in full with history_read and compare them with your checkpoint before your next step. Leave this notice out of the ledger and sourceQuotes.`;
	return { type: "custom_message", customType: RECOVERY_NUDGE_MESSAGE_TYPE, content, display: false, details };
}

export function contextRemainingResult(pi: ExtensionAPI, ctx: ExtensionContext, state: SessionState, settingsReader?: LedgerContextSettingsReader) {
	const usage = reminderUsage(pi, ctx, settingsReader);
	const entries = ctx.sessionManager.getBranch();
	const newWorkTokens = volumeMeasurement(entries, positionStartIndex(entries, volumeOrigin(state, entries).position)).tokens;
	const details = {
		windowId: state.activeWindowId,
		newWorkTokens,
		contextWindowTokens: usage?.contextWindow ?? limitsModel(ctx).model?.contextWindow ?? null,
		usedTokens: usage?.tokens ?? null,
		modelRemainingTokens: usage?.modelRemaining ?? null,
		effectiveBoundaryTokens: usage?.boundaryTokens ?? null,
		tokensUntilBoundary: usage ? Math.max(0, usage.boundaryRemaining) : null,
		outputReserveTokens: usage ? contentBudgets(usage.contextWindow).outputReserveTokens : null,
		usageKind: usage?.usageKind ?? "unavailable",
		nativeCompactionMode: usage?.nativeBoundaryMode ?? "unknown",
		configSource: usage?.configSource ?? null,
	};
	const text = usage ? [
		`tokensUntilBoundary: ${details.tokensUntilBoundary} (safety boundary at ${details.effectiveBoundaryTokens} of ${details.contextWindowTokens} tokens; Pi automatic compaction: ${details.nativeCompactionMode === "native" ? "on" : details.nativeCompactionMode === "disabled" ? "off" : "unknown"})`,
		`used: ${details.usedTokens} tokens, ${Math.round((100 * usage.tokens) / usage.contextWindow)}% of the model window (${details.usageKind === "pi-context-usage" ? "reported by Pi" : "estimated"}); model headroom: ${details.modelRemainingTokens} tokens`,
		`new work since the latest checkpoint or compaction: ${newWorkTokens} tokens`,
	].join("\n") : "Context usage is unavailable for the current model.";
	return { content: [{ type: "text" as const, text }], details };
}
