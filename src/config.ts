import type { ModelsSimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import {
	SettingsManager,
	estimateTokens,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_DELTA_TOKEN_LIMIT,
	DEFAULT_HISTORY_READ_TOKEN_LIMIT,
	DEFAULT_LEDGER_TOKEN_LIMIT,
	DEFAULT_OUTPUT_RESERVE_TOKEN_LIMIT,
	DEFAULT_RECOVERY_NUDGE,
	DEFAULT_SOFT_REMINDER_TOKEN_LIMIT,
	DEFAULT_URGENT_REMINDER_TOKEN_LIMIT,
	DEFAULT_USAGE_NOTICE_PERCENT,
	LEDGER_BYTE_LIMIT,
	VIRTUAL_MODEL_API,
} from "./constants.ts";
import type {
	ContentBudgets,
	ContextMessage,
	LedgerContextSettingsReader,
	LedgerContextSettingsSnapshot,
	NativeCompactionSettings,
} from "./types.ts";
import { historyValidationError, safeJson, utf8Bytes } from "./primitives.ts";

export function positiveIntegerEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined) return fallback;
	if (!/^\d+$/.test(raw)) {
		throw new Error(`${name} must be a positive integer`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

export function reminderThresholds(contextWindow: number): { soft: number; urgent: number } {
	const defaultSoft = Math.max(2, Math.floor(Math.min(contextWindow * 0.2, DEFAULT_SOFT_REMINDER_TOKEN_LIMIT)));
	const defaultUrgent = Math.max(
		1,
		Math.min(defaultSoft - 1, Math.floor(Math.min(contextWindow * 0.1, DEFAULT_URGENT_REMINDER_TOKEN_LIMIT))),
	);
	const soft = positiveIntegerEnv("LEDGER_CONTEXT_REMINDER_TOKENS", defaultSoft);
	const urgent = positiveIntegerEnv("LEDGER_CONTEXT_URGENT_TOKENS", defaultUrgent);
	if (urgent >= soft) {
		throw new Error("LEDGER_CONTEXT_URGENT_TOKENS must be less than LEDGER_CONTEXT_REMINDER_TOKENS");
	}
	return { soft, urgent };
}

/**
 * New work between checkpoint requests. The space before the soft lead time, at least half the boundary, is split into
 * three to five intervals, more for larger windows, so each window asks for a similar number of checkpoints.
 */
export function reminderIntervalTokens(boundaryTokens: number, softLeadTokens: number): number {
	const span = Math.max(boundaryTokens - softLeadTokens, Math.floor(boundaryTokens / 2));
	return Math.max(1, Math.floor(span / (span > 400_000 ? 5 : span > 150_000 ? 4 : 3)));
}

export function contentBudgets(contextWindow: number): ContentBudgets {
	const defaultOutputReserve = Math.max(1, Math.floor(Math.min(contextWindow * 0.1, DEFAULT_OUTPUT_RESERVE_TOKEN_LIMIT)));
	return {
		ledgerTokens: positiveIntegerEnv("LEDGER_CONTEXT_LEDGER_TOKENS", DEFAULT_LEDGER_TOKEN_LIMIT),
		deltaTokens: positiveIntegerEnv("LEDGER_CONTEXT_DELTA_TOKENS", DEFAULT_DELTA_TOKEN_LIMIT),
		outputReserveTokens: positiveIntegerEnv("LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS", defaultOutputReserve),
	};
}

export function estimateMessageTokens(messages: ContextMessage[]): number {
	return messages.reduce((total, message) => total + estimateTokens(message), 0);
}

export function activeToolSchemaTokens(pi: ExtensionAPI): number {
	const activeTools = new Set(pi.getActiveTools());
	const schemas = pi
		.getAllTools()
		.filter((tool) => activeTools.has(tool.name))
		.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, promptGuidelines: tool.promptGuidelines }));
	return ledgerTokenEstimate(safeJson(schemas));
}

/**
 * The model whose limits apply, as in Pi's context usage: under a virtual selection, the physical
 * model and thinking level of the latest successful response in the effective context. Without a
 * registered physical model under that provider and ID, the selection and its own thinking level apply.
 */
export function limitsModel(ctx: ExtensionContext) {
	if (ctx.model?.api !== VIRTUAL_MODEL_API) return { model: ctx.model, thinkingLevel: undefined };
	const latest = [...ctx.sessionManager.buildSessionProjection().messages].reverse().find((message) => message.role === "assistant" &&
		message.stopReason !== "error" && message.stopReason !== "aborted");
	const physical = latest?.role === "assistant" ? ctx.modelRegistry.find(latest.provider, latest.model) : undefined;
	return physical && physical.api !== VIRTUAL_MODEL_API && latest?.role === "assistant" ? { model: physical, thinkingLevel: latest.thinkingLevel } : { model: ctx.model, thinkingLevel: undefined };
}

export function addUsage(first: Usage, second: Usage): Usage {
	const optional = (key: "cacheWrite1h" | "reasoning") =>
		first[key] === undefined && second[key] === undefined ? {} : { [key]: (first[key] ?? 0) + (second[key] ?? 0) };
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...optional("cacheWrite1h"),
		...optional("reasoning"),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

/** A model limit, or Infinity while it is unknown: Pi records unset virtual model limits as 0. */
export function knownLimit(tokens: number | undefined): number {
	return tokens !== undefined && Number.isFinite(tokens) && tokens > 0 ? tokens : Infinity;
}

export function modelMetadataTokens(ctx: ExtensionContext): number {
	const model = limitsModel(ctx).model;
	if (!model) return 0;
	return ledgerTokenEstimate(
		safeJson({
			provider: model.provider,
			id: model.id,
			api: model.api,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			reasoning: model.reasoning,
			input: model.input,
		}),
	);
}

export function requestFixedTokens(pi: ExtensionAPI, ctx: ExtensionContext): number {
	return ledgerTokenEstimate(ctx.getSystemPrompt()) + activeToolSchemaTokens(pi) + modelMetadataTokens(ctx);
}

export function boundedConfigSource(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback;
	const normalized = value.replace(/[\r\n\t]+/g, " ").trim();
	return normalized.length > 0 ? normalized.slice(0, 64) : fallback;
}

export function defaultSettingsSnapshot(ctx: ExtensionContext): LedgerContextSettingsSnapshot {
	try {
		const settingsManager = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
		const errors = settingsManager.drainErrors();
		if (errors.length > 0) return { source: "settings-manager", error: "settings-read-failed" };
		return { source: "settings-manager", compaction: settingsManager.getCompactionSettings(ctx.model ?? undefined) };
	} catch {
		return { source: "settings-manager", error: "settings-read-failed" };
	}
}

export function defaultRequestOptions(ctx: ExtensionContext): ModelsSimpleStreamOptions {
	const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
	if (settings.drainErrors().length > 0) throw new Error("Could not read main-agent request settings");
	const retry = settings.getProviderRetrySettings();
	const idleTimeout = settings.getHttpIdleTimeoutMs();
	return {
		transport: settings.getTransport(),
		thinkingBudgets: settings.getThinkingBudgets(),
		timeoutMs: retry.timeoutMs ?? (idleTimeout === 0 ? 2_147_483_647 : idleTimeout),
		websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
		maxRetryDelayMs: retry.maxRetryDelayMs,
	};
}

export function nativeCompactionSettings(ctx: ExtensionContext, settingsReader?: LedgerContextSettingsReader): NativeCompactionSettings {
	const source = settingsReader ? "settings-reader" : "settings-manager";
	let snapshot: LedgerContextSettingsSnapshot | undefined;
	try {
		snapshot = settingsReader ? settingsReader(ctx) : defaultSettingsSnapshot(ctx);
	} catch {
		return { source, error: settingsReader ? "settings-reader-failed" : "settings-read-failed" };
	}
	if (!snapshot) return { source, error: "settings-missing" };
	const snapshotSource = boundedConfigSource(snapshot.source, source);
	if (snapshot.error) {
		return { source: snapshotSource, error: snapshot.error === "settings-read-failed" ? snapshot.error : "settings-reader-failed" };
	}
	const compaction = snapshot.compaction;
	if (
		!compaction ||
		typeof compaction.enabled !== "boolean" ||
		!Number.isSafeInteger(compaction.reserveTokens) ||
		compaction.reserveTokens < 0 ||
		!Number.isSafeInteger(compaction.keepRecentTokens) ||
		compaction.keepRecentTokens < 0
	) {
		return { source: snapshotSource, error: "settings-invalid" };
	}
	return { source: snapshotSource, compaction };
}

export function ledgerTokenEstimate(value: string): number {
	return estimateTokens({ role: "user", content: [{ type: "text", text: value }], timestamp: 0 });
}

export function ledgerCapacityError(value: string, tokenLimit: number): string | undefined {
	const bytes = utf8Bytes(value);
	if (bytes > LEDGER_BYTE_LIMIT) return `ledger exceeds ${LEDGER_BYTE_LIMIT} UTF-8 bytes`;
	const tokens = ledgerTokenEstimate(value);
	if (tokens > tokenLimit) return `ledger exceeds ${tokenLimit} estimated tokens`;
	return undefined;
}

export function recoveryNudgeEnabled(): boolean {
	const name = "LEDGER_CONTEXT_RECOVERY_NUDGE";
	const raw = process.env[name];
	if (raw === undefined) return Boolean(DEFAULT_RECOVERY_NUDGE);
	if (raw === "0") return false;
	if (raw === "1") return true;
	throw new Error(`${name} must be 0 or 1`);
}

/** The step of usage notices in percent of the model window; 0 turns them off. */
export function usageNoticePercent(): number {
	const name = "LEDGER_CONTEXT_USAGE_NOTICE_PERCENT";
	const raw = process.env[name];
	if (raw === undefined) return DEFAULT_USAGE_NOTICE_PERCENT;
	if (!/^\d+$/.test(raw) || Number(raw) > 100) throw new Error(`${name} must be an integer from 0 to 100`);
	return Number(raw);
}

export function historyReadTokenLimit(truncate?: boolean): number {
	if (truncate !== undefined && typeof truncate !== "boolean") throw historyValidationError("truncate must be a boolean");
	if (truncate === false) return Number.POSITIVE_INFINITY;
	return positiveIntegerEnv("LEDGER_CONTEXT_READ_TOKENS", DEFAULT_HISTORY_READ_TOKEN_LIMIT);
}
