export const CHECKPOINT_ENTRY_TYPE = "ledger-context/checkpoint";
export const COMPACTION_DETAILS_KIND = "ledger-context";
export const LEDGER_SCHEMA_VERSION = 6 as const;
export const MAX_SOURCE_REFERENCES = 8;
export const MAX_SOURCE_QUOTE_LENGTH = 512;
export const MAX_SOURCE_MATCHES = 4;
export const LEDGER_BYTE_LIMIT = 65_536;
export const DEFAULT_LEDGER_TOKEN_LIMIT = 8_192;
export const DEFAULT_DELTA_TOKEN_LIMIT = 2_048;
export const DEFAULT_HISTORY_READ_TOKEN_LIMIT = 2_048;
export const DEFAULT_OUTPUT_RESERVE_TOKEN_LIMIT = 16_384;
export const REMINDER_MESSAGE_TYPE = "ledger-context/reminder";
export const USAGE_MESSAGE_TYPE = "ledger-context/usage";
export const RECOVERY_NUDGE_MESSAGE_TYPE = "ledger-context/recovery-nudge";
export const DEFAULT_USAGE_NOTICE_PERCENT = 5;
export const DEFAULT_RECOVERY_NUDGE = 0;
export const COMPACTION_NOTE_TYPE = "ledger-context/compaction-note";
export const DEFAULT_SOFT_REMINDER_TOKEN_LIMIT = 32_768;
export const DEFAULT_URGENT_REMINDER_TOKEN_LIMIT = 16_384;
export const MAX_HISTORY_SEARCH_QUERY_LENGTH = 8_192;
export const MAX_HISTORY_SEARCH_QUERIES = 32;
/** Matches Pi's tool-result limit for summary serialization. */
export const DELTA_TOOL_RESULT_CHARS = 2_000;
export const MAX_HISTORY_IDENTIFIER_LENGTH = 1_024;
export const MAX_HISTORY_PAGE_SIZE = 100;
export const MAX_HISTORY_READ_LENGTH = 65_536;
export const MAX_HISTORY_SEARCH_SNIPPET_LENGTH = 256;
export const MAX_HISTORY_QUERY_DISPLAY_LENGTH = 128;
const ledgerContents = (evidenceRefs: string) =>
	`goal and status; constraints and decisions still in force; done and verified, with evidence; next step or waiting state; where to find evidence (paths, ${evidenceRefs}); useful skills (or none)`;
export const LEDGER_CONTENTS = ledgerContents("pi://entry IDs");
export const DELTA_LEDGER_CONTENTS = ledgerContents("entry references");
export const CHECKPOINT_LEDGER_GUIDELINES = `Write the ledger as your complete current working state: ${LEDGER_CONTENTS}. Save it whole with ledger, carrying over everything still needed from prior checkpoint, compaction changes and recent work; or edits, which keep all other text. Omitted or null sourceQuotes keeps up to 8 saved references on ledger and edits; non-empty replaces (or keeps state when alone); [] with ledger or edits clears them. Keep plans apart from finished work, and redact secrets.`;
/** Separates the checkpoint text from folded compaction changes in the text that checkpoint edits change. */
export const FOLDED_CHANGES_HEADING = "## Folded compaction changes";
export const HISTORY_KINDS = ["user_input", "assistant_text", "tool_call", "tool_result", "checkpoint", "compaction_delta", "metadata"] as const;
export const HISTORY_EXCLUSIONS = ["maintenance", "structural-metadata", "context-omitted", "inactive-context"] as const;
/** Pi marks virtual model selections with this API; it does not export its isVirtualModel check. */
export const VIRTUAL_MODEL_API = "pi-virtual";
export const HISTORY_TRUNCATION_MARKER = "[truncated]";
