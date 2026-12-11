import {
	buildSessionProjection,
	convertToLlm,
	type ContextEditEntry,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { CHECKPOINT_ENTRY_TYPE } from "./constants.ts";
import type {
	ContextMessage,
	HistoryExclusion,
	HistoryExecutionStatus,
	InputProjection,
	MessageLike,
} from "./types.ts";
import {
	encodedPayloadBytes,
	historyEntryReference,
	isLedgerNotice,
	payloadReference,
	safeJson,
} from "./primitives.ts";
import { estimateMessageTokens } from "./config.ts";

export function contextEdits(entries: SessionEntry[]): Map<string, ContextEditEntry> {
	return new Map(entries.flatMap((entry) => entry.type === "context_edit" ? [[entry.targetId, entry] as const] : []));
}

/** Apply a branch edit when rendering explicitly selected historical sources. */
export function editedHistoryEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): SessionEntry | undefined {
	if (edit?.replacement === null) return undefined;
	if (!edit?.replacement) return entry;
	const content = edit.replacement.content;
	if (entry.type === "custom_message") return { ...entry, content } as SessionEntry;
	if (entry.type !== "message") return entry;
	const normalized = (entry.message.role === "assistant" || entry.message.role === "toolResult") && typeof content === "string"
		? [{ type: "text" as const, text: content }] : content;
	return { ...entry, message: { ...entry.message, content: normalized } } as SessionEntry;
}

export function isForeignCustomEntry(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType !== CHECKPOINT_ENTRY_TYPE;
}

export function deltaHistoryMaterial(entry: SessionEntry, contentEntryId = entry.id): { text?: string; filtered?: boolean; excluded?: HistoryExclusion } {
	if (entry.type === "compaction" || entry.type === "model_change" || entry.type === "thinking_level_change" || entry.type === "label" || entry.type === "session_info" || entry.type === "context_edit" || entry.type === "usage" || (entry.type === "message" && entry.message.role === "system") || isForeignCustomEntry(entry)) return { excluded: "structural-metadata" };
	if ((entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE) || (entry.type === "custom_message" && isLedgerNotice(entry.customType))) return { excluded: "maintenance" };
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "bashExecution" && message.excludeFromContext) return { excluded: "context-omitted" };
		if (message.role === "toolResult" && ["checkpoint", "get_context_remaining"].includes(message.toolName)) return { excluded: "maintenance" };
		if (message.role === "assistant" && Array.isArray(message.content)) {
			const calls = message.content.filter((block) => block.type === "toolCall");
			const maintenanceOnly = calls.length > 0 && calls.every((block) => ["checkpoint", "get_context_remaining"].includes(block.name));
			const content = message.content.filter((block) => !(block.type === "toolCall" && ["checkpoint", "get_context_remaining"].includes(block.name)) && !(maintenanceOnly && block.type === "thinking"));
			if (content.length === 0 && message.content.length > 0) return { excluded: "maintenance" };
			if (content.length !== message.content.length) return { text: renderEntry({ ...entry, message: { ...message, content } }, contentEntryId), filtered: true };
		}
	}
	return { text: renderEntry(entry, contentEntryId) };
}

/** Automatic recovery uses Pi's effective content; the raw branch remains the history source. */
export function recoveryHistory(entries: SessionEntry[]) {
	const projection = buildSessionProjection(entries);
	const edits = contextEdits(entries);
	const effective = new Map<string, SessionEntry>();
	for (const { sourceEntry, messages } of projection.entries) {
		const message = messages.find((message) => message.role !== "system");
		if (sourceEntry.type === "message") {
			if (message) effective.set(sourceEntry.id, { ...sourceEntry, message });
		} else if (sourceEntry.type === "custom_message") {
			if (message?.role === "custom") effective.set(sourceEntry.id, { ...sourceEntry, content: message.content });
		} else if (sourceEntry.type === "branch_summary") {
			if (message) effective.set(sourceEntry.id, sourceEntry);
		} else if (sourceEntry.type !== "compaction" || message) {
			effective.set(sourceEntry.id, sourceEntry);
		}
	}
	const excluded = new Map<string, HistoryExclusion>();
	for (const entry of entries) {
		// Maintenance a checkpoint compaction dropped, such as its own call and receipt, is no missing evidence.
		if (!effective.has(entry.id)) {
			excluded.set(entry.id, edits.get(entry.id)?.replacement === null ? "context-omitted" : (deltaHistoryMaterial(entry).excluded ?? "inactive-context"));
		}
	}
	return { entries: entries.flatMap((entry) => effective.get(entry.id) ?? []), edits, excluded };
}

export function recordContextEditProjection(entry: SessionEntry, edit: ContextEditEntry | undefined, supplied: Map<string, number>, projections: Map<string, InputProjection>): void {
	const existing = projections.get(entry.id);
	const providedChars = supplied.get(entry.id) ?? (existing?.kind === "filtered-entry" || existing?.kind === "truncated-entry" ? existing.providedChars : undefined);
	if (!edit?.replacement || providedChars === undefined) return;
	supplied.delete(entry.id);
	projections.set(entry.id, { entryId: entry.id, kind: "context-edit", editEntryId: edit.id, providedChars, totalChars: renderEntry(entry, edit.id).length });
}

export function contentText(content: unknown, entryId?: string): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return content === undefined ? "" : safeJson(content);

	return content
		.map((block: any, index: number) => {
			if (!block || typeof block !== "object") return String(block);
			switch (block.type) {
				case "text":
					return block.text ?? "";
				case "thinking":
					return `[thinking] ${block.thinking ?? ""}`;
				case "toolCall":
					return `[tool call ${block.name ?? "unknown"} id=${block.id ?? "unknown"}] ${safeJson(block.arguments ?? {})}`;
				case "image": {
					const reference = entryId ? ` ref=${payloadReference(entryId, index)}` : "";
					return `[image mimeType=${block.mimeType ?? "unknown"} bytes=${encodedPayloadBytes(block.data)}${reference}]`;
				}
				default:
					return safeJson(block);
			}
		})
		.join("\n");
}

export function textOnlyContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block: any) => block?.type === "text")
		.map((block: any) => String(block.text ?? ""))
		.join("\n");
}

export function entryMessage(entry: SessionEntry): MessageLike | undefined {
	return entry.type === "message" ? (entry.message as MessageLike) : undefined;
}

export function messageRole(entry: SessionEntry): string | undefined {
	return entryMessage(entry)?.role;
}

export function latestAssistantAnswerId(entries: SessionEntry[]): string | null {
	for (let index = entries.length - 1; index >= 0; index--) {
		const message = entryMessage(entries[index]);
		if (message?.role === "assistant" && historyExecutionStatus(entries[index]) === "completed" && textOnlyContent(message.content).length > 0) return entries[index].id;
	}
	return null;
}

export function isUserEntry(entry: SessionEntry): boolean {
	return messageRole(entry) === "user";
}

export function latestUserEntry(entries: SessionEntry[]): SessionEntry | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (isUserEntry(entries[index])) return entries[index];
	}
	return undefined;
}

export function messageToolCallIds(entry: SessionEntry): string[] {
	const message = entryMessage(entry);
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
	return message.content
		.filter((block: any) => block?.type === "toolCall" && typeof block.id === "string")
		.map((block: any) => block.id);
}

export function messageToolResultId(entry: SessionEntry): string | undefined {
	const message = entryMessage(entry);
	return message?.role === "toolResult" && typeof message.toolCallId === "string" ? message.toolCallId : undefined;
}

export function historyExecutionStatus(entry: SessionEntry): HistoryExecutionStatus {
	if (entry.type === "message") {
		const message = entry.message as MessageLike;
		if (message.role === "user") return "received";
		if (message.role === "assistant") {
			const hasToolCalls = messageToolCallIds(entry).length > 0;
			if (message.stopReason === "toolUse" || (message.stopReason === undefined && hasToolCalls)) return "requested";
			if (message.stopReason !== undefined && message.stopReason !== "stop") return "failed";
			return hasToolCalls ? "requested" : "completed";
		}
		if (message.role === "toolResult") return message.isError ? "failed" : "completed";
	}
	if (entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE) return "saved";
	if (entry.type === "compaction") return "committed";
	return "metadata";
}

export function providerMessageTokens(messages: ContextMessage[]): number {
	return estimateMessageTokens(convertToLlm(messages));
}

export function messageHeader(entry: Extract<SessionEntry, { type: "message" }>): string {
	const message = entry.message as MessageLike;
	const role = message.role ?? "unknown";
	if (role === "toolResult") {
		const error = message.isError ? " error" : "";
		return `[entry ${entry.id}] ${role}${error} tool=${message.toolName ?? "unknown"} call=${message.toolCallId ?? "unknown"}\n`;
	}
	return `[entry ${entry.id}] ${role}\n`;
}

export function bashExecutionText(message: MessageLike): string {
	const converted = convertToLlm([{
		role: "bashExecution",
		command: typeof message.command === "string" ? message.command : "",
		output: typeof message.output === "string" ? message.output : "",
		exitCode: typeof message.exitCode === "number" ? message.exitCode : undefined,
		cancelled: Boolean(message.cancelled),
		truncated: Boolean(message.truncated),
		...(typeof message.fullOutputPath === "string" ? { fullOutputPath: message.fullOutputPath } : {}),
		...(typeof message.fullOutputError === "string" ? { fullOutputError: message.fullOutputError } : {}),
		timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
		excludeFromContext: false,
	} as ContextMessage]);
	return textOnlyContent(converted[0]?.content);
}

export function renderEntry(entry: SessionEntry, contentEntryId = entry.id): string {
	const replacementNote = contentEntryId === entry.id ? "" : `[content replacement: ${historyEntryReference(contentEntryId)}]\n`;
	if (entry.type === "message") {
		const message = entry.message as MessageLike;
		const role = message.role ?? "unknown";
		const body = replacementNote + (role === "bashExecution" && message.content === undefined
			? bashExecutionText(message)
			: (contentText(message.content, contentEntryId) || (role === "assistant"
				? [message.stopReason ? `stopReason: ${message.stopReason}` : "", message.errorMessage].filter(Boolean).join("\n") : "")));
		return `${messageHeader(entry)}${body}`;
	}
	if (entry.type === "custom") {
		return `[entry ${entry.id}] custom:${entry.customType}\n${safeJson(entry.data)}`;
	}
	if (entry.type === "compaction") {
		return `[entry ${entry.id}] compaction firstKept=${entry.firstKeptEntryId}\n${entry.summary}`;
	}
	if (entry.type === "custom_message") {
		return `[entry ${entry.id}] custom-message:${entry.customType}\n${replacementNote}${contentText(entry.content, contentEntryId)}`;
	}
	if (entry.type === "branch_summary") {
		return `[entry ${entry.id}] branch-summary\n${entry.summary}`;
	}
	if (entry.type === "model_change") {
		return `[entry ${entry.id}] model ${entry.provider}/${entry.modelId}`;
	}
	if (entry.type === "thinking_level_change") {
		return `[entry ${entry.id}] thinking ${entry.thinkingLevel}`;
	}
	if (entry.type === "label") {
		return `[entry ${entry.id}] label ${entry.targetId}=${entry.label ?? ""}`;
	}
	if (entry.type === "session_info") {
		return `[entry ${entry.id}] session ${entry.name ?? ""}`;
	}
	if (entry.type === "context_edit") {
		return `[entry ${entry.id}] context_edit target=${entry.targetId}\n${entry.replacement === null ? "omitted from model context" : contentText(entry.replacement.content, entry.id)}`;
	}
	return `[entry ${entry.id}] ${entry.type}\n${safeJson(entry)}`;
}
