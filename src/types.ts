import type { ModelsSimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	SessionEntry,
	SettingsManager,
	convertToLlm,
} from "@earendil-works/pi-coding-agent";
import type {
	COMPACTION_DETAILS_KIND,
	HISTORY_EXCLUSIONS,
	HISTORY_KINDS,
	LEDGER_SCHEMA_VERSION,
} from "./constants.ts";

export type WithoutNulls<T> = T extends null ? never : T extends readonly (infer U)[] ? WithoutNulls<U>[] : T extends object ? { [K in keyof T]: WithoutNulls<T[K]> } : T;

export type ParameterSchema = { properties?: Record<string, ParameterSchema>; required?: string[]; items?: ParameterSchema };

export type CompactMode = "continue" | "stop";
export type HistoryKind = (typeof HISTORY_KINDS)[number];
export type HistoryPageTool = "history_search" | "history_list_items" | "history_list_windows" | "history_read";
export type HistoryProjection = "references" | "text" | "images" | "all";
export type HistoryExecutionStatus = "received" | "requested" | "completed" | "failed" | "saved" | "committed" | "metadata";
export type HistoryExclusion = (typeof HISTORY_EXCLUSIONS)[number];

export interface HistoryFilter {
	kinds?: HistoryKind[];
	excludeKinds?: HistoryKind[];
	toolNames?: string[];
	statuses?: HistoryExecutionStatus[];
	windowIds?: string[];
	afterEntryId?: string;
	beforeEntryId?: string;
	hasImage?: boolean;
	includeMaintenance?: boolean;
}

export type InputRecordSummary =
	| { measurement: "unavailable" }
	| { measurement: "unmeasured"; source: "agent-context"; recoveryBasis: RecoveryBasis | null }
	| {
			measurement: "measured";
			source: "compaction-delta";
			baseCheckpointEntryId: string | null;
			baseDeltaCompactionEntryId: string | null;
			historyScope: HistoryScope;
	  };

export type ContextMessage = Parameters<typeof convertToLlm>[0][number];
export type MessageLike = {
	role?: string;
	content?: unknown;
	customType?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	stopReason?: string;
	errorMessage?: string;
	details?: unknown;
	command?: string;
	output?: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
	fullOutputError?: string;
	excludeFromContext?: boolean;
	timestamp?: number;
};

export type LedgerContextCompactionSnapshot = ReturnType<SettingsManager["getCompactionSettings"]>;

export interface LedgerContextSettingsSnapshot {
	compaction?: LedgerContextCompactionSnapshot;
	source?: string;
	error?: string;
}

export type LedgerContextSettingsReader = (ctx: ExtensionContext) => LedgerContextSettingsSnapshot | undefined;

export interface LedgerContextOptions {
	settingsReader?: LedgerContextSettingsReader;
	/** SDK hosts supply their main streamSimple request's complete effective options instead of reading settings from disk. */
	requestOptionsReader?: (ctx: ExtensionContext) => ModelsSimpleStreamOptions;
}

export interface NativeCompactionSettings {
	compaction?: LedgerContextCompactionSnapshot;
	source: string;
	error?: "settings-read-failed" | "settings-reader-failed" | "settings-missing" | "settings-invalid";
}

export interface ContentBudgets {
	ledgerTokens: number;
	deltaTokens: number;
	outputReserveTokens: number;
}

/** Context pressure relative to the reminder lead times before the effective boundary. */
export type ReminderPressure = "none" | "filling" | "urgent";

/** A checkpoint request. Its origin is the history position and checkpoint baseline from which new work is counted. */
export interface ReminderDetails {
	schemaVersion: typeof LEDGER_SCHEMA_VERSION;
	windowId: string;
	/** The latest compaction or checkpoint request position; null at the branch beginning. */
	originEntryId: string | null;
	checkpointEntryId: string | null;
	/** 0 for the first request of an origin; later requests repeat an unanswered one. */
	sequence: number;
	pressure: ReminderPressure;
	newWorkTokens: number;
	intervalTokens: number;
	fromEntryId: string;
	toEntryId: string;
	contextWindow: number;
	usedTokens: number;
	usageKind: "pi-context-usage" | "projected-content-estimate";
	effectiveBoundaryTokens: number;
	nativeBoundaryMode: "native" | "disabled" | "unknown";
	configSource: string;
}

export interface HistoryPayloadReference {
	kind: "image";
	mimeType: string;
	bytes: number;
	reference: string;
}

export interface HistoryEntryView {
	entry: SessionEntry;
	text: string;
	role: string;
	windowId: string;
	executionStatus: HistoryExecutionStatus;
	payloads: HistoryPayloadReference[];
}

export interface RequestHistoryPosition {
	/** The current branch log position when the checkpoint model request began. */
	entryId: string | null;
	/** Branch depth at the same point, useful when the leaf is later unavailable. */
	branchDepth: number;
}

export interface AgentCheckpoint {
	schemaVersion: typeof LEDGER_SCHEMA_VERSION;
	kind: "agent-checkpoint";
	ledger: string;
	sourceReferences: SourceReference[];
	requestHistoryPosition: RequestHistoryPosition;
	sourceWindowId: string;
	inputCoverage: AgentInputRecord;
}

export interface SourceSelector {
	entryId?: string;
	quote?: string;
}

export interface SourceMatch {
	entryId: string;
	editEntryId?: string;
	offset: number;
}

export interface SourceReference extends SourceSelector {
	matchCount: number;
	matches: SourceMatch[];
}

export interface CoverageRange {
	fromEntryId: string;
	toEntryId: string;
	entryCount: number;
}

export interface InputProjection {
	entryId: string;
	kind: "checkpoint-ledger" | "delta-ledger" | "filtered-entry" | "truncated-entry" | "context-edit";
	editEntryId?: string;
	providedChars: number;
	totalChars: number;
}

export interface RecoveryBasis {
	checkpointEntryId: string | null;
	deltaCompactionEntryId: string | null;
}

export type HistoryScope = { afterEntryId: string | null; throughEntryId: string | null };

export type AgentInputRecord = {
	measurement: "unmeasured";
	source: "agent-context";
	snapshotThrough: string | null;
	recoveryBasis: RecoveryBasis | null;
};

export type DeltaInputCoverage = {
	measurement: "measured";
	source: "compaction-delta";
	representation: "rendered-text-with-image-references";
	baseCheckpointEntryId: string | null;
	baseDeltaCompactionEntryId: string | null;
	snapshotThrough: string | null;
	historyScope: { afterEntryId: string | null; throughEntryId: string | null };
	fullRanges: CoverageRange[];
	projections: InputProjection[];
	omittedRanges: CoverageRange[];
	excludedRanges: Array<CoverageRange & { reason: HistoryExclusion }>;
};

export type InputCoverage = AgentInputRecord | DeltaInputCoverage;

export interface CompactionDelta {
	kind: "compaction-delta";
	baseCheckpointEntryId: string | null;
	scope: HistoryScope;
	ledger: string;
	sourceReferences: SourceReference[];
	inputCoverage: DeltaInputCoverage;
}

export type DeltaSlot = { status: "generated"; record: CompactionDelta }
	| { status: "reused" | "stale"; sourceCompactionEntryId: string }
	| { status: "empty" }
	| { status: "unavailable"; reason: "generation-failed" | "input-capacity" | "no-model" };

export interface StoredDelta {
	entryId: string;
	data: CompactionDelta;
}

export interface CheckpointReceiptDetails extends AgentCheckpoint {
	checkpointEntryId: string;
	windowId: string;
	saveScope: "persistent" | "process-memory";
	estimatedLedgerTokens: number;
	ledgerBytes: number;
	ledgerTokenLimit: number;
	ledgerByteLimit: number;
	/** The compaction this save asked for: scheduled, or skipped because nothing before this call would be compacted. */
	compaction?: { mode: CompactMode; status: "scheduled" | "session-too-small" };
	handoff: "active-baseline";
	historyTools: "history_read known entryId first; history_search then history_read for unknown entries; continue with nextCursor/nextOffset on this branch";
}

export interface PendingHistoryRange {
	fromEntryId: string | null;
	toEntryId: string | null;
}

export interface LedgerCompactionDetails {
	schemaVersion: typeof LEDGER_SCHEMA_VERSION;
	kind: typeof COMPACTION_DETAILS_KIND;
	windowId: string;
	sourceWindowId: string;
	checkpointEntryId: string | null;
	sourceBranchTip: string | null;
	/** Null for a checkpoint compaction that keeps no earlier entry; Pi then stores the compaction's own ID. */
	firstKeptEntryId: string | null;
	snapshotPosition: RequestHistoryPosition;
	delta: DeltaSlot;
	previousCheckpointEntryId?: string | null;
	lastUserEntryId?: string | null;
	lastAssistantEntryId?: string | null;
	/** Operator diagnostics, excluded from recovery text and model-facing history tools. */
	generationFailures?: DeltaGenerationFailure[];
}

export interface DeltaGenerationFailure {
	timestamp: string;
	attempt: number;
	stage: "request" | "provider" | "output";
	provider?: string;
	model?: string;
	api?: string;
	thinkingLevel?: string;
	stopReason?: string;
	status?: number;
	message: string;
}

export interface StoredCheckpoint {
	entryId: string;
	data: AgentCheckpoint;
}

export interface SessionState {
	activeWindowId: string;
	checkpoint?: StoredCheckpoint;
	delta?: StoredDelta;
	currentAgentRequest?: { position: RequestHistoryPosition; recoveryBasis: RecoveryBasis | null };
	/**
	 * The compaction the latest checkpoint call of this run asked for, at the boundary its mode names. `proposed` names the
	 * boundary draft that answered it: the compaction's window, or the note; the run's end checks that the branch holds it.
	 */
	pendingCompaction?: { toolCallId: string; mode: CompactMode; proposed?: { windowId: string } | "note" };
	recoveryError?: string;
}

export interface ReminderUsage {
	contextWindow: number;
	tokens: number;
	usageKind: "pi-context-usage" | "projected-content-estimate";
	modelRemaining: number;
	boundaryTokens: number;
	boundaryRemaining: number;
	configSource: string;
	nativeBoundaryMode: "native" | "disabled" | "unknown";
	/** Pi compacts before the next model request; a virtual selection checks the routed model's threshold instead. */
	nativeCompactionDue: boolean;
}

export interface VolumeMeasurement {
	tokens: number;
	fromEntryId: string | null;
	toEntryId: string | null;
}

export interface HistoryPart {
	kind: HistoryKind;
	contentIndex?: number;
	/** UTF-16 prefix length that history_read prepends to whole-entry reads; omitted when no linear target offset exists. */
	readOffset?: number;
	exactOffset?: boolean;
	toolName?: string;
	toolCallId?: string;
	text: (projection: HistoryProjection) => string;
}

export interface HistoryCursor {
	version: 4;
	after: string;
	through: string | null;
	filterKey: string;
}

export interface HistoryReadOutput {
	content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
	details: Record<string, unknown>;
}

export interface CheckpointHistoryDetails {
	checkpointEntryId: string;
	previousCheckpointEntryId: string | null;
	active: boolean;
	sourceWindowId: string | null;
	requestHistoryPosition: RequestHistoryPosition | null;
	fitsCurrentLedgerBudget: boolean;
	recoveryIssue: string | null;
	inputRecord: InputRecordSummary;
}

export interface UsageDetails {
	schemaVersion: typeof LEDGER_SCHEMA_VERSION;
	windowId: string;
	stepPercent: number;
	contextWindow: number;
	usedTokens: number;
	usageKind: ReminderUsage["usageKind"];
	effectiveBoundaryTokens: number;
	newWorkTokens: number;
}

export interface RecoveryNudgeDetails {
	schemaVersion: typeof LEDGER_SCHEMA_VERSION;
	windowId: string;
	compactionEntryId: string;
}
