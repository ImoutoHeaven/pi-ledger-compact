import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_ENTRY_TYPE,
	COMPACTION_DETAILS_KIND,
	HISTORY_EXCLUSIONS,
	LEDGER_BYTE_LIMIT,
	LEDGER_SCHEMA_VERSION,
	MAX_HISTORY_IDENTIFIER_LENGTH,
} from "./constants.ts";
import type {
	AgentCheckpoint,
	ContextMessage,
	CoverageRange,
	DeltaInputCoverage,
	DeltaSlot,
	HistoryExclusion,
	InputCoverage,
	InputProjection,
	InputRecordSummary,
	LedgerCompactionDetails,
	PendingHistoryRange,
	RecoveryBasis,
	RequestHistoryPosition,
	SessionState,
	SourceReference,
	StoredCheckpoint,
	StoredDelta,
} from "./types.ts";
import {
	isLedgerNotice,
	positionStartIndex,
	utf8Bytes,
	validSourceReferences,
	validationError,
} from "./primitives.ts";
import {
	latestAssistantAnswerId,
	latestUserEntry,
	renderEntry,
} from "./projection.ts";

export function parseRequestPosition(value: unknown): RequestHistoryPosition | undefined {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	if ((input.entryId !== null && typeof input.entryId !== "string") || !Number.isSafeInteger(input.branchDepth)) {
		return undefined;
	}
	if (typeof input.entryId === "string" && input.entryId.length === 0) return undefined;
	if ((input.branchDepth as number) < 0) return undefined;
	return { entryId: input.entryId as string | null, branchDepth: input.branchDepth as number };
}

export function coverageRanges(entries: SessionEntry[], ids: Set<string>): CoverageRange[] {
	const ranges: CoverageRange[] = [];
	let previous = -2;
	for (const [index, entry] of entries.entries()) {
		if (!ids.has(entry.id)) continue;
		if (index === previous + 1) {
			ranges[ranges.length - 1].toEntryId = entry.id;
			ranges[ranges.length - 1].entryCount++;
		} else ranges.push({ fromEntryId: entry.id, toEntryId: entry.id, entryCount: 1 });
		previous = index;
	}
	return ranges;
}

export function buildInputCoverage(entries: SessionEntry[], position: RequestHistoryPosition, base: StoredCheckpoint | undefined, previous: StoredDelta | undefined, supplied: Map<string, number>, projections: Map<string, InputProjection>, excluded: Map<string, HistoryExclusion>): DeltaInputCoverage {
	const snapshot = entries.slice(0, positionStartIndex(entries, position));
	const positions = new Map(snapshot.map((entry, index) => [entry.id, index]));
	const afterEntryId = previous?.data.scope.throughEntryId ?? base?.data.requestHistoryPosition.entryId ?? null;
	const scopeStart = positionStartIndex(snapshot, { entryId: afterEntryId, branchDepth: 0 });
	const omitted = new Set(snapshot.slice(scopeStart).filter((entry) => !supplied.has(entry.id) && !projections.has(entry.id) && !excluded.has(entry.id)).map((entry) => entry.id));
	const full = new Set<string>();
	for (const [entryId, providedChars] of supplied) {
		const index = positions.get(entryId);
		if (index === undefined) throw validationError("supplied coverage entry is outside the request snapshot");
		const totalChars = renderEntry(snapshot[index]).length;
		if (providedChars === totalChars) full.add(entryId);
		else throw validationError("delta source text must be supplied completely");
	}
	for (const id of projections.keys()) if (!positions.has(id)) throw validationError("projected coverage entry is outside the request snapshot");
	return {
		measurement: "measured", source: "compaction-delta",
		representation: "rendered-text-with-image-references",
		baseCheckpointEntryId: base?.entryId ?? null,
		baseDeltaCompactionEntryId: previous?.entryId ?? null,
		snapshotThrough: position.entryId,
		historyScope: { afterEntryId, throughEntryId: position.entryId },
		fullRanges: coverageRanges(snapshot, full),
		projections: [...projections.values()], omittedRanges: coverageRanges(snapshot, omitted),
		excludedRanges: HISTORY_EXCLUSIONS.flatMap((reason) => coverageRanges(snapshot.slice(scopeStart), new Set([...excluded].filter(([id, value]) => value === reason && !supplied.has(id) && !projections.has(id)).map(([id]) => id))).map((range) => ({ ...range, reason }))),
	};
}

export function inputRecordSummary(coverage?: InputCoverage): InputRecordSummary {
	if (!coverage) return { measurement: "unavailable" };
	if (coverage.measurement === "measured") {
		return {
			measurement: "measured",
			source: coverage.source,
			baseCheckpointEntryId: coverage.baseCheckpointEntryId,
			baseDeltaCompactionEntryId: coverage.baseDeltaCompactionEntryId,
			historyScope: coverage.historyScope,
		};
	}
	return {
		measurement: "unmeasured",
		source: coverage.source,
		recoveryBasis: coverage.recoveryBasis,
	};
}

export function parseInputCoverage(value: unknown): InputCoverage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	const id = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= MAX_HISTORY_IDENTIFIER_LENGTH;
	const nullableId = (value: unknown) => value === null || id(value);
	if (!nullableId(input.snapshotThrough)) return undefined;
	if (input.measurement === "unmeasured") {
		const basis = input.recoveryBasis;
		if (basis !== null && (!basis || typeof basis !== "object" || Array.isArray(basis) || Object.keys(basis).some((key) => !["checkpointEntryId", "deltaCompactionEntryId"].includes(key)) || !nullableId((basis as RecoveryBasis).checkpointEntryId) || !nullableId((basis as RecoveryBasis).deltaCompactionEntryId))) return undefined;
		if (input.source !== "agent-context" || Object.keys(input).some((key) => !["measurement", "source", "snapshotThrough", "recoveryBasis"].includes(key))) return undefined;
		return input as Extract<InputCoverage, { measurement: "unmeasured" }>;
	}
	if (input.measurement !== "measured" || Object.keys(input).some((key) => !["measurement", "source", "snapshotThrough", "representation", "baseCheckpointEntryId", "baseDeltaCompactionEntryId", "historyScope", "fullRanges", "projections", "omittedRanges", "excludedRanges"].includes(key))) return undefined;
	const data = input as Extract<InputCoverage, { measurement: "measured" }>;
	const range = (value: CoverageRange) => value && id(value.fromEntryId) && id(value.toEntryId) && Number.isSafeInteger(value.entryCount) && value.entryCount > 0;
	const lengths = (part: { providedChars: number; totalChars: number }) => Number.isSafeInteger(part.providedChars) && Number.isSafeInteger(part.totalChars) && part.providedChars > 0 && part.providedChars <= part.totalChars;
	if (data.source !== "compaction-delta" || data.representation !== "rendered-text-with-image-references" || !nullableId(data.baseCheckpointEntryId) || !nullableId(data.baseDeltaCompactionEntryId) ||
		!data.historyScope || !nullableId(data.historyScope.afterEntryId) || data.historyScope.throughEntryId !== data.snapshotThrough ||
		!Array.isArray(data.fullRanges) || !data.fullRanges.every(range) || !Array.isArray(data.omittedRanges) || !data.omittedRanges.every(range) ||
		!Array.isArray(data.excludedRanges) || !data.excludedRanges.every((part) => range(part) && HISTORY_EXCLUSIONS.includes(part.reason)) ||
		!Array.isArray(data.projections) || !data.projections.every((part) => part && id(part.entryId) && lengths(part) &&
			["checkpoint-ledger", "delta-ledger", "filtered-entry", "truncated-entry", "context-edit"].includes(part.kind) &&
			(part.kind === "context-edit" ? id(part.editEntryId) : part.editEntryId === undefined))) return undefined;
	return data;
}

export function parseAgentCheckpoint(value: unknown): AgentCheckpoint | undefined {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	if (input.schemaVersion !== LEDGER_SCHEMA_VERSION || input.kind !== "agent-checkpoint" || typeof input.ledger !== "string" || input.ledger.trim().length === 0 || utf8Bytes(input.ledger) > LEDGER_BYTE_LIMIT) return undefined;
	if (!validSourceReferences(input.sourceReferences)) return undefined;
	if (typeof input.sourceWindowId !== "string" || input.sourceWindowId.length === 0) return undefined;
	const requestHistoryPosition = parseRequestPosition(input.requestHistoryPosition);
	if (!requestHistoryPosition) return undefined;
	const inputCoverage = parseInputCoverage(input.inputCoverage);
	if (!inputCoverage || inputCoverage.measurement !== "unmeasured" || inputCoverage.snapshotThrough !== requestHistoryPosition.entryId) return undefined;
	return {
		schemaVersion: LEDGER_SCHEMA_VERSION,
		kind: "agent-checkpoint",
		ledger: input.ledger,
		sourceReferences: input.sourceReferences,
		requestHistoryPosition,
		sourceWindowId: input.sourceWindowId,
		inputCoverage,
	};
}

export function validCheckpointEntry(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE && parseAgentCheckpoint(entry.data) !== undefined;
}

export function previousValidCheckpointEntryId(entries: SessionEntry[], activeCheckpointEntryId: string | null): string | null {
	if (activeCheckpointEntryId === null) return null;
	const activeIndex = entries.findIndex((entry) => entry.id === activeCheckpointEntryId);
	if (activeIndex < 0) return null;
	for (let index = activeIndex - 1; index >= 0; index--) {
		if (validCheckpointEntry(entries[index])) return entries[index].id;
	}
	return null;
}

export function isLedgerCompactionDetails(value: unknown): value is LedgerCompactionDetails {
	if (!value || typeof value !== "object") return false;
	const input = value as Record<string, unknown>;
	if (input.schemaVersion !== LEDGER_SCHEMA_VERSION || input.kind !== COMPACTION_DETAILS_KIND) return false;
	const id = (value: unknown) => typeof value === "string" && value.length > 0;
	if (!id(input.windowId) || !id(input.sourceWindowId) || (input.firstKeptEntryId !== null && !id(input.firstKeptEntryId))) return false;
	if (input.checkpointEntryId !== null && !id(input.checkpointEntryId)) return false;
	if (input.sourceBranchTip !== null && !id(input.sourceBranchTip)) return false;
	if (!parseRequestPosition(input.snapshotPosition)) return false;
	const slot = input.delta as DeltaSlot | undefined;
	if (!slot || typeof slot !== "object") return false;
	if (slot.status === "generated") {
		const record = slot.record;
		const coverage = record && parseInputCoverage(record.inputCoverage);
		if (!record || record.kind !== "compaction-delta" || !validSourceReferences(record.sourceReferences) || typeof record.ledger !== "string" || !record.ledger.trim() || utf8Bytes(record.ledger) > LEDGER_BYTE_LIMIT ||
			!coverage || coverage.measurement !== "measured" || record.baseCheckpointEntryId !== input.checkpointEntryId || record.baseCheckpointEntryId !== coverage.baseCheckpointEntryId ||
			!record.scope || (record.scope.afterEntryId !== null && !id(record.scope.afterEntryId)) || record.scope.throughEntryId !== coverage.snapshotThrough) return false;
	} else if (slot.status === "reused" || slot.status === "stale") {
		if (!id(slot.sourceCompactionEntryId)) return false;
	} else if (slot.status === "unavailable") {
		if (!["generation-failed", "input-capacity", "no-model"].includes(slot.reason)) return false;
	} else if (slot.status !== "empty") return false;
	for (const key of ["previousCheckpointEntryId", "lastUserEntryId", "lastAssistantEntryId"] as const) {
		const value = input[key];
		if (value !== undefined && value !== null && typeof value !== "string") return false;
	}
	return true;
}

export function deltaForCompaction(entry: Extract<SessionEntry, { type: "compaction" }>, entries: SessionEntry[]): StoredDelta | undefined {
	if (!isLedgerCompactionDetails(entry.details)) return undefined;
	const slot = entry.details.delta;
	if (slot.status === "generated") return { entryId: entry.id, data: slot.record };
	if (slot.status !== "reused" && slot.status !== "stale") return undefined;
	const ownerIndex = entries.findIndex((candidate) => candidate.id === slot.sourceCompactionEntryId);
	const owner = entries[ownerIndex];
	if (ownerIndex < 0 || ownerIndex >= entries.findIndex((candidate) => candidate.id === entry.id) || owner.type !== "compaction" || !isLedgerCompactionDetails(owner.details) || owner.details.delta.status !== "generated" || owner.details.checkpointEntryId !== entry.details.checkpointEntryId) {
		throw new Error(`invalid delta owner for compaction ${entry.id}`);
	}
	return { entryId: owner.id, data: owner.details.delta.record };
}

export function initialWindowId(ctx: ExtensionContext): string {
	return `window:${ctx.sessionManager.getSessionId()}:initial`;
}

export function createState(ctx: ExtensionContext): SessionState {
	return {
		activeWindowId: initialWindowId(ctx),
	};
}

export function latestBranchCompaction(entries: SessionEntry[]): Extract<SessionEntry, { type: "compaction" }> | undefined {
	return [...entries].reverse().find((entry): entry is Extract<SessionEntry, { type: "compaction" }> => entry.type === "compaction");
}

export function latestLedgerCompaction(entries: SessionEntry[]): Extract<SessionEntry, { type: "compaction" }> | undefined {
	const compaction = latestBranchCompaction(entries);
	return compaction && isLedgerCompactionDetails(compaction.details) ? compaction : undefined;
}

export function hydrateState(state: SessionState, entries: SessionEntry[], ctx: ExtensionContext, resetRequest = true): void {
	state.checkpoint = undefined;
	state.delta = undefined;
	state.recoveryError = undefined;
	if (resetRequest) state.currentAgentRequest = undefined;
	try {
		const indexes = new Map(entries.map((entry, index) => [entry.id, index]));
		const ancestor = (id: string | null, before: number): number => {
			if (id === null) return -1;
			const index = indexes.get(id);
			if (index === undefined || index >= before) throw new Error(`recovery source ${id} is not an ancestor on this branch`);
			return index;
		};
		const validateReferenceSources = (references: SourceReference[], through: number) => {
			for (const reference of references) for (const match of reference.matches) {
				const source = entries[ancestor(match.entryId, through)];
				if (source.type !== "message" && (source.type !== "custom_message" || isLedgerNotice(source.customType))) throw new Error("invalid source reference entry");
				if (match.editEntryId !== undefined) {
					const edit = entries[ancestor(match.editEntryId, through)];
					if (edit.type !== "context_edit" || edit.targetId !== match.entryId || edit.replacement === null) throw new Error("invalid source reference edit");
				}
			}
		};
		const position = (value: RequestHistoryPosition, before: number) => {
			if (ancestor(value.entryId, before) + 1 !== value.branchDepth) throw new Error("recovery position does not match branch depth");
		};
		for (const [index, entry] of entries.entries()) {
			if (entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE) {
				const data = parseAgentCheckpoint(entry.data);
				if (!data) throw new Error(`checkpoint ${entry.id} has incompatible or invalid schema; schema ${LEDGER_SCHEMA_VERSION} requires a new session for older extension records`);
				position(data.requestHistoryPosition, index);
				validateReferenceSources(data.sourceReferences, data.requestHistoryPosition.branchDepth);
				const basis = data.inputCoverage.recoveryBasis;
				if (basis) {
					const through = data.requestHistoryPosition.branchDepth;
					if (basis.checkpointEntryId !== null) {
						const source = entries[ancestor(basis.checkpointEntryId, through)];
						if (source.type !== "custom" || source.customType !== CHECKPOINT_ENTRY_TYPE || !parseAgentCheckpoint(source.data)) throw new Error("invalid checkpoint recovery basis");
					}
					if (basis.deltaCompactionEntryId !== null) {
						const source = entries[ancestor(basis.deltaCompactionEntryId, through)];
						if (source.type !== "compaction" || !isLedgerCompactionDetails(source.details) || source.details.delta.status !== "generated" || source.details.checkpointEntryId !== basis.checkpointEntryId) throw new Error("invalid delta recovery basis");
					}
				}
				state.checkpoint = { entryId: entry.id, data };
				state.delta = undefined;
			}
			if (entry.type !== "compaction" || !entry.details || typeof entry.details !== "object" || (entry.details as { kind?: unknown }).kind !== COMPACTION_DETAILS_KIND) continue;
			if (!isLedgerCompactionDetails(entry.details)) throw new Error(`compaction ${entry.id} has incompatible or invalid schema; expected schema ${LEDGER_SCHEMA_VERSION}`);
			const details = entry.details;
			position(details.snapshotPosition, index);
			// Boundary entries that Pi commits before the compaction, such as other extensions' drafts, sit between the source tip and the compaction inside the retained range.
			const keptFrom = details.firstKeptEntryId ?? entry.id;
			const tip = ancestor(details.sourceBranchTip, index);
			if (keptFrom !== entry.firstKeptEntryId || (details.firstKeptEntryId !== null && tip < ancestor(details.firstKeptEntryId, index))) throw new Error(`compaction ${entry.id} provenance disagrees with its native retained boundary or source tip`);
			if (details.checkpointEntryId !== (state.checkpoint?.entryId ?? null)) throw new Error("compaction checkpoint does not match its branch baseline");
			const delta = deltaForCompaction(entry, entries);
			if (delta) {
				const record = delta.data;
				const origin = state.checkpoint?.data.requestHistoryPosition.entryId ?? null;
				if (record.scope.afterEntryId !== origin || record.baseCheckpointEntryId !== (state.checkpoint?.entryId ?? null)) throw new Error("delta origin does not match its checkpoint");
				const coverage = record.inputCoverage;
				const ownerIndex = indexes.get(delta.entryId)!;
				const through = ancestor(record.scope.throughEntryId, ownerIndex) + 1;
				validateReferenceSources(record.sourceReferences, through);
				let expectedAfter = origin;
				if (coverage.baseDeltaCompactionEntryId !== null) {
					const previous = entries[ancestor(coverage.baseDeltaCompactionEntryId, through)];
					if (previous.type !== "compaction" || !isLedgerCompactionDetails(previous.details) || previous.details.delta.status !== "generated" || previous.details.checkpointEntryId !== record.baseCheckpointEntryId) throw new Error("invalid previous delta source");
					expectedAfter = previous.details.delta.record.scope.throughEntryId;
				}
				if (coverage.historyScope.afterEntryId !== expectedAfter) throw new Error("delta input scope does not follow its actual base");
				ancestor(expectedAfter, through);
				for (const part of coverage.projections) ancestor(part.entryId, through);
				for (const part of coverage.projections) if (part.kind === "context-edit") {
					const editIndex = ancestor(part.editEntryId!, through);
					const edit = entries[editIndex];
					ancestor(part.entryId, editIndex);
					if (edit.type !== "context_edit" || edit.targetId !== part.entryId || edit.replacement === null) throw new Error("invalid context edit projection source");
				}
				for (const range of [...coverage.fullRanges, ...coverage.omittedRanges, ...coverage.excludedRanges]) {
					const from = ancestor(range.fromEntryId, through);
					const to = ancestor(range.toEntryId, through);
					if (to - from + 1 !== range.entryCount) throw new Error("invalid delta input range");
				}
				state.delta = delta;
			}
		}
		const latestWindow = latestLedgerCompaction(entries);
		state.activeWindowId = latestWindow && isLedgerCompactionDetails(latestWindow.details) ? latestWindow.details.windowId : initialWindowId(ctx);
	} catch (error) {
		state.recoveryError = error instanceof Error ? error.message : String(error);
		state.currentAgentRequest = undefined;
	}
}

export function requestPositionForContext(entries: SessionEntry[]): RequestHistoryPosition {
	return { entryId: entries.at(-1)?.id ?? null, branchDepth: entries.length };
}

/** The saved recovery summary this request carries, or null when the request lacks it. */
export function requestRecoveryBasis(messages: ContextMessage[], entries: SessionEntry[]): RecoveryBasis | null {
	const compaction = latestLedgerCompaction(entries);
	if (!compaction || !isLedgerCompactionDetails(compaction.details)) return null;
	if (!messages.some((message) => message.role === "compactionSummary" && message.summary === compaction.summary)) return null;
	return { checkpointEntryId: compaction.details.checkpointEntryId, deltaCompactionEntryId: deltaForCompaction(compaction, entries)?.entryId ?? null };
}

export function pendingHistoryRange(entries: SessionEntry[], position: RequestHistoryPosition | null): PendingHistoryRange {
	if (!position?.entryId) return { fromEntryId: entries[0]?.id ?? null, toEntryId: entries.at(-1)?.id ?? null };
	const index = entries.findIndex((entry) => entry.id === position.entryId);
	return index >= 0 && index + 1 < entries.length
		? { fromEntryId: entries[index + 1].id, toEntryId: entries.at(-1)?.id ?? null }
		: { fromEntryId: null, toEntryId: null };
}

export function buildCompactionDetails(
	state: SessionState,
	entries: SessionEntry[],
	firstKeptEntryId: string | null,
	windowId: string,
	delta: DeltaSlot,
	snapshotPosition: RequestHistoryPosition,
): LedgerCompactionDetails {
	const checkpointEntryId = state.checkpoint?.entryId ?? null;
	const sourceBranchTip = entries.at(-1)?.id ?? null;
	return {
		schemaVersion: LEDGER_SCHEMA_VERSION,
		kind: COMPACTION_DETAILS_KIND,
		windowId,
		sourceWindowId: state.activeWindowId,
		checkpointEntryId,
		sourceBranchTip,
		firstKeptEntryId,
		snapshotPosition,
		delta,
		previousCheckpointEntryId: previousValidCheckpointEntryId(entries, checkpointEntryId),
		lastUserEntryId: latestUserEntry(entries)?.id ?? null,
		lastAssistantEntryId: latestAssistantAnswerId(entries),
	};
}
