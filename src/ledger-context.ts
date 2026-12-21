import { randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	DEFAULT_COMPACTION_SETTINGS,
	buildSessionProjection,
	type AgentBeforeSettleEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_LEDGER_GUIDELINES,
	COMPACTION_NOTE_TYPE,
	FOLDED_CHANGES_HEADING,
	LEDGER_BYTE_LIMIT,
	RECOVERY_NUDGE_MESSAGE_TYPE,
	REMINDER_MESSAGE_TYPE,
	USAGE_MESSAGE_TYPE,
} from "./constants.ts";
import type {
	CheckpointReceiptDetails,
	CompactMode,
	DeltaGenerationFailure,
	LedgerContextOptions,
	SessionState,
} from "./types.ts";
import {
	historyEntryReference,
	historyValidationError,
	notify,
	stopOnRecoveryError,
	validationError,
} from "./primitives.ts";
import {
	checkpointParameters,
	historyListItemsParameters,
	historyListWindowsParameters,
	historyReadParameters,
	historySearchParameters,
	preparedArguments,
	preparedParameters,
} from "./schema.ts";
import {
	addUsage,
	contentBudgets,
	defaultRequestOptions,
	estimateMessageTokens,
	knownLimit,
	ledgerTokenEstimate,
	limitsModel,
	nativeCompactionSettings,
	requestFixedTokens,
} from "./config.ts";
import {
	buildCompactionDetails,
	createState,
	hydrateState,
	isLedgerCompactionDetails,
	latestBranchCompaction,
	requestPositionForContext,
	requestRecoveryBasis,
} from "./state-validation.ts";
import {
	contextRemainingResult,
	dueRecoveryNudge,
	dueReminder,
	dueUsageNotice,
} from "./volume.ts";
import {
	renderBootstrap,
	sourceReferenceReceipt,
	validateCheckpoint,
} from "./bootstrap.ts";
import {
	historyItemsResult,
	historyReadResult,
	historyWindowsResult,
} from "./history-tools.ts";
import {
	buildCheckpointCompaction,
	compactionNote,
	compactionTooSmall,
	saveAgentCheckpoint,
	toolCallEntryIndex,
} from "./checkpoint.ts";
import { generateCompactionDelta } from "./delta.ts";

export {
	CHECKPOINT_ENTRY_TYPE,
	COMPACTION_DETAILS_KIND,
	LEDGER_SCHEMA_VERSION,
	MAX_SOURCE_REFERENCES,
	MAX_SOURCE_QUOTE_LENGTH,
	MAX_SOURCE_MATCHES,
	LEDGER_BYTE_LIMIT,
	DEFAULT_LEDGER_TOKEN_LIMIT,
	DEFAULT_DELTA_TOKEN_LIMIT,
	DEFAULT_HISTORY_READ_TOKEN_LIMIT,
	DEFAULT_OUTPUT_RESERVE_TOKEN_LIMIT,
	REMINDER_MESSAGE_TYPE,
	USAGE_MESSAGE_TYPE,
	RECOVERY_NUDGE_MESSAGE_TYPE,
	DEFAULT_USAGE_NOTICE_PERCENT,
	DEFAULT_RECOVERY_NUDGE,
	COMPACTION_NOTE_TYPE,
	DEFAULT_SOFT_REMINDER_TOKEN_LIMIT,
	DEFAULT_URGENT_REMINDER_TOKEN_LIMIT,
	MAX_HISTORY_SEARCH_QUERY_LENGTH,
	MAX_HISTORY_SEARCH_QUERIES,
	MAX_HISTORY_IDENTIFIER_LENGTH,
	MAX_HISTORY_PAGE_SIZE,
	MAX_HISTORY_READ_LENGTH,
	MAX_HISTORY_SEARCH_SNIPPET_LENGTH,
	MAX_HISTORY_QUERY_DISPLAY_LENGTH,
} from "./constants.ts";

export type {
	LedgerContextCompactionSnapshot,
	LedgerContextSettingsSnapshot,
	LedgerContextSettingsReader,
	LedgerContextOptions,
	RequestHistoryPosition,
	AgentCheckpoint,
	CheckpointReceiptDetails,
	PendingHistoryRange,
	LedgerCompactionDetails,
} from "./types.ts";

function canonicalValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalValue);
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, entry]) => [key, canonicalValue(entry)] as const)
			.filter(([, entry]) => entry !== undefined);
		return entries.length > 0 ? Object.fromEntries(entries) : undefined;
	}
	return value;
}

function modelSnapshotKey(model: ExtensionContext["model"]): string {
	if (!model) return "none";
	return JSON.stringify({
		provider: model.provider,
		id: model.id,
		api: model.api,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		input: [...new Set(model.input)].sort(),
		thinkingLevelMap: canonicalValue(model.thinkingLevelMap),
		inputLimits: canonicalValue(model.inputLimits),
	});
}

function installLedgerContext(pi: ExtensionAPI, options: LedgerContextOptions): void {
	const settingsReader = options.settingsReader;
	const states = new Map<string, SessionState>();

	const getState = (ctx: ExtensionContext): SessionState => {
		const key = ctx.sessionManager.getSessionId();
		let state = states.get(key);
		if (!state) {
			state = createState(ctx);
			states.set(key, state);
		}
		return state;
	};

	pi.on("session_start", async (_event, ctx) => {
		const state = getState(ctx);
		stopOnRecoveryError(state, ctx);
		// Hosts may bind extensions while the first request is already running; its snapshot stays valid.
		const request = state.currentAgentRequest;
		state.pendingCompaction = undefined;
		hydrateState(state, ctx.sessionManager.getBranch(), ctx);
		if (!state.recoveryError) state.currentAgentRequest = request;
	});

	pi.on("context", async (event, ctx) => {
		const state = getState(ctx);
		const entries = ctx.sessionManager.getBranch();
		hydrateState(state, entries, ctx, false);
		state.currentAgentRequest = undefined;
		stopOnRecoveryError(state, ctx);
		state.currentAgentRequest = { position: requestPositionForContext(entries), recoveryBasis: requestRecoveryBasis(event.messages, entries) };
		return undefined;
	});

	const reminder = (ctx: ExtensionContext) => {
		try {
			const state = getState(ctx);
			stopOnRecoveryError(state, ctx);
			return dueReminder(state, pi, ctx, settingsReader);
		} catch (error) {
			notify(ctx, `Ledger Context reminders disabled: ${error instanceof Error ? error.message : String(error)}`, "error");
			return undefined;
		}
	};

	const usageNotice = (ctx: ExtensionContext) => {
		try {
			const state = getState(ctx);
			stopOnRecoveryError(state, ctx);
			return dueUsageNotice(state, pi, ctx, settingsReader);
		} catch (error) {
			notify(ctx, `Ledger Context usage notices disabled: ${error instanceof Error ? error.message : String(error)}`, "error");
			return undefined;
		}
	};

	const recoveryNudge = (ctx: ExtensionContext, event: TurnEndEvent) => {
		try {
			const state = getState(ctx);
			stopOnRecoveryError(state, ctx);
			return dueRecoveryNudge(ctx, event);
		} catch (error) {
			notify(ctx, `Ledger Context recovery nudge disabled: ${error instanceof Error ? error.message : String(error)}`, "error");
			return undefined;
		}
	};

	const checkpointCompaction = (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext, mode: CompactMode) => {
		const state = getState(ctx);
		const result = buildCheckpointCompaction(state, pi, event, ctx, mode, settingsReader);
		if (!result) return undefined;
		if (state.pendingCompaction) state.pendingCompaction.proposed = result.proposed;
		return result.entries;
	};

	// After a tool batch the run continues. For a physical model, steering joins the history after the compaction that
	// precedes the next model response, so the request stays out of the tail that compaction retains. A queued request
	// waits behind earlier steering and counts as delivered.
	pi.on("turn_end", async (event, ctx) => {
		const compaction = checkpointCompaction(event, ctx, "continue");
		if (compaction) return { entries: compaction };
		if (event.outcome !== "completed" || event.toolResults.length === 0) return;
		const queued = new Set(event.context.pendingMessages.flatMap((message) => message.role === "custom" ? [message.customType] : []));
		// A reminder carries the usage too, so a queued one also stands for a usage notice.
		if (queued.has(REMINDER_MESSAGE_TYPE)) return;
		const draft = reminder(ctx) ?? (queued.has(RECOVERY_NUDGE_MESSAGE_TYPE) ? undefined : recoveryNudge(ctx, event)) ?? (queued.has(USAGE_MESSAGE_TYPE) ? undefined : usageNotice(ctx));
		if (draft) pi.sendMessage<unknown>(draft, { deliverAs: "steer" });
	});

	// A run ending without a tool batch gets one more turn for a repeated or urgent request; a first request waits for the next tool batch.
	pi.on("agent_before_settle", async (event, ctx) => {
		const compaction = checkpointCompaction(event, ctx, "stop");
		if (compaction) return { entries: compaction };
		if (event.outcome !== "completed") return;
		const draft = reminder(ctx);
		if (!draft || (draft.details.sequence === 0 && draft.details.pressure !== "urgent")) return;
		return { entries: [...event.entries, draft], continue: true };
	});

	pi.on("input", async (_event, ctx) => {
		stopOnRecoveryError(getState(ctx), ctx);
		return undefined;
	});

	// A compaction a checkpoint asked for belongs to its run. One the run never reached, or whose draft a later handler
	// dropped, gets its note here, for the next request.
	pi.on("agent_settled", async (_event, ctx) => {
		const state = getState(ctx);
		const pending = state.pendingCompaction;
		state.pendingCompaction = undefined;
		if (!pending || state.recoveryError) return;
		const proposed = pending.proposed;
		const committed = proposed && ctx.sessionManager.getBranch().some((entry) => proposed === "note"
			? entry.type === "custom_message" && entry.customType === COMPACTION_NOTE_TYPE && (entry.details as { toolCallId?: unknown } | undefined)?.toolCallId === pending.toolCallId
			: entry.type === "compaction" && (entry.details as { windowId?: unknown } | undefined)?.windowId === proposed.windowId);
		if (committed) return;
		const { type: _type, ...note } = compactionNote(pending.toolCallId, proposed ? "the boundary entries that carried it were dropped" : "the run ended before its compaction point");
		pi.sendMessage(note, { triggerTurn: false });
	});

	pi.on("session_tree", async (_event, ctx) => {
		const state = getState(ctx);
		state.pendingCompaction = undefined;
		stopOnRecoveryError(state, ctx);
		hydrateState(state, ctx.sessionManager.getBranch(), ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		const state = getState(ctx);
		stopOnRecoveryError(state, ctx);
		hydrateState(state, ctx.sessionManager.getBranch(), ctx);
	});

	pi.registerTool({
		name: "checkpoint",
		label: "Checkpoint",
		description: "Save your complete working state, whole (ledger) or as exact edits to the saved state (edits). After context compaction, the recovery summary shows the latest checkpoint and a summary of later changes. Each save becomes the new checkpoint; older versions stay in history.",
		promptSnippet: "save your working state for recovery after compaction",
		promptGuidelines: [
			`checkpoint: ${CHECKPOINT_LEDGER_GUIDELINES}`,
			`checkpoint: edits after compaction append changes under "${FOLDED_CHANGES_HEADING}"; these are temporary. When a receipt reports several, make your next save a complete ledger that merges them and drops what they replaced.`,
			"checkpoint: save after important decisions, user corrections and finished milestones. Put every essential fact in the ledger; sourceQuotes only locate evidence.",
			"checkpoint: checkpoint, the history_* tools and get_context_remaining are direct calls only; codemode scripts cannot call them.",
		],
		parameters: checkpointParameters,
		prepareArguments: preparedArguments(checkpointParameters, validationError),
		executionMode: "sequential",
		// Maintenance detection reads model-issued calls; script calls would hide checkpoints and history output as ordinary work.
		exposure: "model-only",
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const state = getState(ctx);
			stopOnRecoveryError(state, ctx);
			const entries = ctx.sessionManager.getBranch();
			const input = preparedParameters(params, validationError);
			const validated = validateCheckpoint(input, state, entries);
			const saved = saveAgentCheckpoint(pi, ctx, state, validated.data);
			// The latest save decides: one without compact cancels the compaction an earlier save of this run asked for.
			state.pendingCompaction = undefined;
			let compaction: CheckpointReceiptDetails["compaction"];
			if (input.compact) {
				const keepRecentTokens = nativeCompactionSettings(ctx, settingsReader).compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
				const tooSmall = compactionTooSmall(entries, toolCallEntryIndex(entries, toolCallId), keepRecentTokens);
				compaction = { mode: input.compact, status: tooSmall ? "session-too-small" : "scheduled" };
				if (!tooSmall) state.pendingCompaction = { toolCallId, mode: input.compact };
			}
			const compactionText = !compaction ? ""
				: compaction.status === "session-too-small" ? "Compaction skipped: Nothing to compact (session too small)."
				: compaction.mode === "continue" ? "Compaction scheduled: your context is compacted onto this checkpoint right after this tool batch; after the compaction, rebuild the user\'s intent from history before you continue."
				: "Compaction scheduled: your context is compacted onto this checkpoint when you end your turn; give your final reply now. After the compaction, rebuild the user\'s intent from history before your next step.";
			const details: CheckpointReceiptDetails = {
				...validated.data,
				checkpointEntryId: saved.entryId,
				windowId: validated.data.sourceWindowId,
				saveScope: saved.saveScope,
				estimatedLedgerTokens: validated.estimatedLedgerTokens,
				ledgerBytes: validated.ledgerBytes,
				ledgerTokenLimit: validated.ledgerTokenLimit,
				ledgerByteLimit: LEDGER_BYTE_LIMIT,
				...(compaction ? { compaction } : {}),
				handoff: "active-baseline",
				historyTools: "history_read known entryId first; history_search then history_read for unknown entries; continue with nextCursor/nextOffset on this branch",
			};
			const foldedSections = validated.data.ledger.split(/\r?\n/).filter((line) => line === FOLDED_CHANGES_HEADING).length;
			const scopeText = saved.saveScope === "persistent" ? "the session file" : "process memory only (in-memory session)";
			return {
				content: [{
					type: "text",
					text: [
						`Checkpoint saved. It is now your recovery baseline (${historyEntryReference(saved.entryId)}); continue the task.`,
						`Ledger size: ${validated.estimatedLedgerTokens} of ${validated.ledgerTokenLimit} estimated tokens. Stored in: ${scopeText}.`,
						sourceReferenceReceipt(validated.data.sourceReferences),
						foldedSections > 1 ? `This checkpoint holds ${foldedSections} "${FOLDED_CHANGES_HEADING}" sections. Make your next save a complete ledger that merges them into the current state and drops what they replaced.` : "",
						compactionText,
					].filter(Boolean).join("\n"),
				}],
				details,
			};
		},
	});

	pi.registerTool({
		name: "history_read",
		label: "History Read",
		description: "Read session history by entry ID: an entry's text (paged), one image, a tool call with its results, the surrounding entries, or several reads at once. History keeps original content, including compacted entries.",
		promptSnippet: "read history entries, images or tool exchanges by ID",
		promptGuidelines: [
			"history_read: read a known entryId (from pi://entry, search, or list). Continue via nextRead or nextCursor.",
		],
		parameters: historyReadParameters,
		prepareArguments: preparedArguments(historyReadParameters, historyValidationError),
		executionMode: "sequential",
		// Maintenance detection reads model-issued calls; script calls would hide checkpoints and history output as ordinary work.
		exposure: "model-only",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				return await historyReadResult(preparedParameters(params, historyValidationError), ctx, _signal, _toolCallId);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw message.startsWith("history validation failed:") || message.startsWith("history_output_capacity:") || message.startsWith("history_cursor_invalid:")
					? error
					: historyValidationError(message);
			}
		},
	});

	pi.registerTool({
		name: "history_search",
		label: "History Search",
		description: "Find history entries containing literal text (case-insensitive by default). Returns one item per entry with its ID, a snippet and the match position.",
		promptSnippet: "find history entries by literal text",
		promptGuidelines: [
			"history_search: find evidence without an entryId, then read hits with history_read (using entryId, and match.contentIndex/offset when present).",
		],
		parameters: historySearchParameters,
		prepareArguments: preparedArguments(historySearchParameters, historyValidationError),
		executionMode: "sequential",
		// Maintenance detection reads model-issued calls; script calls would hide checkpoints and history output as ordinary work.
		exposure: "model-only",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				return historyItemsResult(preparedParameters(params, historyValidationError), ctx, _toolCallId);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw message.startsWith("history validation failed:") || message.startsWith("history_output_capacity:") || message.startsWith("history_cursor_invalid:")
					? error
					: historyValidationError(message);
			}
		},
	});

	pi.registerTool({
		name: "history_list_items",
		label: "History List Items",
		description: "List history entries with short previews, using the same filters as history_search. Use it to browse a range, a window, your saved checkpoints or the compaction deltas.",
		promptSnippet: "browse history entries, checkpoints and deltas",
		promptGuidelines: ['history_list_items: after every compaction, before your next step, rebuild the user\'s intent by listing filter.kinds=["user_input"] and reading the needed entries in full with history_read. filter.kinds=["checkpoint"] lists your saved checkpoints, ["compaction_delta"] the compaction deltas, ["user_input"] user requests.'],
		parameters: historyListItemsParameters,
		prepareArguments: preparedArguments(historyListItemsParameters, historyValidationError),
		executionMode: "sequential",
		// Maintenance detection reads model-issued calls; script calls would hide checkpoints and history output as ordinary work.
		exposure: "model-only",
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			return historyItemsResult(preparedParameters(params, historyValidationError), ctx, toolCallId, "history_list_items");
		},
	});

	pi.registerTool({
		name: "history_list_windows",
		label: "History List Windows",
		description: "List context windows (the stretches of conversation between compactions) with entry counts, the latest user message, and checkpoint and delta previews.",
		promptSnippet: "list context windows",
		promptGuidelines: ["history_list_windows: use it to orient in a long session, then pass a windowId in filter.windowIds to history_list_items or history_search."],
		parameters: historyListWindowsParameters,
		prepareArguments: preparedArguments(historyListWindowsParameters, historyValidationError),
		executionMode: "sequential",
		// Maintenance detection reads model-issued calls; script calls would hide checkpoints and history output as ordinary work.
		exposure: "model-only",
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			return historyWindowsResult(preparedParameters(params, historyValidationError), ctx, toolCallId);
		},
	});

	pi.registerTool({
		name: "get_context_remaining",
		label: "Context Remaining",
		description: "Report context usage, new work since the latest checkpoint or compaction, and the tokens left before the context safety boundary (tokensUntilBoundary): the earlier of Pi's automatic-compaction point and the reserved output space. Unknown values are null.",
		promptSnippet: "check remaining context before compaction",
		promptGuidelines: ["get_context_remaining: when tokensUntilBoundary runs low and there is new work since the latest checkpoint or compaction, save a checkpoint."],
		parameters: Type.Object({}),
		executionMode: "sequential",
		// Maintenance detection reads model-issued calls; script calls would hide checkpoints and history output as ordinary work.
		exposure: "model-only",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			return contextRemainingResult(pi, ctx, getState(ctx), settingsReader);
		},
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const state = getState(ctx);
		try {
			stopOnRecoveryError(state, ctx);
			if (event.signal.aborted) return { cancel: true };
			const branch = event.branchEntries;
			const limits = limitsModel(ctx);
			const budgets = contentBudgets(limits.model?.contextWindow ?? 0);
			hydrateState(state, branch, ctx, false);
			if (state.recoveryError) throw new Error(state.recoveryError);
			const firstKeptEntryId = event.preparation.firstKeptEntryId;
			const snapshotPosition = requestPositionForContext(branch);
			let details = buildCompactionDetails(state, branch, firstKeptEntryId,
				`window:${ctx.sessionManager.getSessionId()}:${randomUUID()}`,
				state.delta ? { status: "reused", sourceCompactionEntryId: state.delta.entryId } : { status: "empty" }, snapshotPosition);
			let summary = renderBootstrap(branch, state, details, budgets, event.customInstructions);
			// A virtual model without declared limits has an unknown window until its first response; the recovery
			// text then keeps only its own caps, and the routed delta request fails if the evidence does not fit.
			const window = knownLimit(limits.model?.contextWindow);
			const availableTokens = window - requestFixedTokens(pi, ctx) - budgets.outputReserveTokens;
			// The kept messages stay in context with the summary, which replaces the previous one; Pi's tail may start inside the previous tail.
			const positions = new Map(branch.map((entry, index) => [entry.id, index]));
			const keptIndex = positions.get(firstKeptEntryId) ?? branch.length;
			const kept = buildSessionProjection(branch).entries.filter((entry) => entry.sourceEntry.type !== "compaction" && (positions.get(entry.sourceEntry.id) ?? -1) >= keptIndex);
			const keptTokens = estimateMessageTokens(kept.flatMap((entry) => entry.messages));
			const generationLeaf = ctx.sessionManager.getLeafId();
			const generationModelKey = modelSnapshotKey(ctx.model);
			const generationLimitsKey = modelSnapshotKey(limits.model);
			const thinkingLevel = limits.thinkingLevel ?? ctx.thinkingLevel ?? pi.getThinkingLevel();
			const generationFailures: DeltaGenerationFailure[] = [];
			const generationUsages: Usage[] = [];
			const routingId = randomUUID();
			const delta = await generateCompactionDelta(ctx, state.checkpoint, state.delta, branch, firstKeptEntryId,
				Math.min(budgets.deltaTokens, availableTokens - keptTokens - ledgerTokenEstimate(summary) + ledgerTokenEstimate(state.delta?.data.ledger ?? "") - 256),
				event.signal, event.customInstructions, () => {
					const requestOptions = (options.requestOptionsReader ?? defaultRequestOptions)(ctx);
					const { apiKey: _apiKey, headers: _headers, env: _env, ...withoutAuth } = requestOptions;
					return {
						// As in Pi's virtual routing, credentials resolved for the selected provider stay with that provider.
						...(limits.model?.provider === ctx.model?.provider ? requestOptions : withoutAuth),
						reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
						// Standalone summaries avoid cache writes and persistent provider sessions, as in Pi's native compaction.
						cacheRetention: "none",
						sessionId: routingId,
					};
				}, generationFailures, generationUsages);
			event.signal.throwIfAborted();
			const modelChanged =
				modelSnapshotKey(ctx.model) !== generationModelKey ||
				modelSnapshotKey(limitsModel(ctx).model) !== generationLimitsKey;
			if (ctx.sessionManager.getLeafId() !== generationLeaf || modelChanged) {
				throw new Error("session branch or model changed during ledger generation");
			}
			details = buildCompactionDetails(state, branch, firstKeptEntryId, details.windowId, delta, snapshotPosition);
			if (generationFailures.length > 0) details.generationFailures = generationFailures;
			summary = renderBootstrap(branch, state, details, budgets, event.customInstructions);
			const requiredTokens = ledgerTokenEstimate(summary) + keptTokens;
			if (requiredTokens > availableTokens) {
				throw new Error(`the recovery bootstrap and the kept messages require ${requiredTokens} tokens, above the ${availableTokens}-token budget`);
			}
			return {
				compaction: {
					summary,
					firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details,
					// Every delta attempt, including failed ones, counts toward the session's usage totals.
					...(generationUsages.length > 0 ? { usage: generationUsages.reduce(addUsage) } : {}),
				},
			};
		} catch (error) {
			// ponytail: a cancelled compaction drops its delta usage; extensions have no usage entry to record it in.
			const message = error instanceof Error ? error.message : String(error);
			if (!event.signal.aborted) notify(ctx, `Ledger Context compaction cancelled: ${message}`, "error");
			return { cancel: true };
		}
	});

	pi.on("session_compact", async (event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		const latestCompaction = latestBranchCompaction(branch);
		if (!latestCompaction || !event.fromExtension) return;
		const details = latestCompaction.details;
		if (!isLedgerCompactionDetails(details)) return;
		const state = getState(ctx);
		stopOnRecoveryError(state, ctx);
		hydrateState(state, branch, ctx, false);
		state.currentAgentRequest = undefined;
	});
}

export function createLedgerContext(options: LedgerContextOptions = {}): (pi: ExtensionAPI) => void {
	return (pi) => installLedgerContext(pi, options);
}

export default function ledgerContext(pi: ExtensionAPI): void {
	installLedgerContext(pi, {});
}
