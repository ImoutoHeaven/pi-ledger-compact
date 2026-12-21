import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import { join, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	DefaultPackageManager,
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	convertToLlm,
	estimateTokens,
	sessionEntryToContextMessages,
	type ExtensionAPI,
	type ExtensionError,
	type SessionBoundaryDraft,
	type SessionEntry,
	type ToolDefinition,
	type CreateAgentSessionRuntimeFactory,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxThinking,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	normalizeContext,
	type Context,
	type JsonObject,
	type ModelsSimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { stream as streamResponses, streamSimple as streamSimpleResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { stream as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { CHECKPOINT_ENTRY_TYPE, COMPACTION_NOTE_TYPE, RECOVERY_NUDGE_MESSAGE_TYPE, REMINDER_MESSAGE_TYPE, USAGE_MESSAGE_TYPE, createLedgerContext, type LedgerContextOptions, type LedgerContextSettingsReader, type LedgerCompactionDetails } from "../src/ledger-context.ts";

const TEST_TIMEOUT_MS = 5_000;
const extensionErrors: ExtensionError[] = [];
const RED_2X2_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=";
const BLUE_3X2_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAEElEQVR4nGNgYPj/H4GROACPigv118uacgAAAABJRU5ErkJggg==";
const UNMEASURED_INPUT_RECORD = { measurement: "unmeasured", source: "agent-context", snapshotThrough: null, recoveryBasis: null };

test("checkpoint source quotes resolve snapshot evidence, inherit when omitted on ledger or edits, and clear with an empty list", async (t) => {
	const fixture = await createFixture(true, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const unique = manager.appendMessage({ role: "user", content: "u".repeat(8_000) + " exact quoted constraint " + "z".repeat(8_000), timestamp: Date.now() });
	const repeated = [manager.appendMessage({ role: "user", content: "shared exact phrase", timestamp: Date.now() }),
		manager.appendMessage(fauxAssistantMessage("shared exact phrase"))];
	const sourceQuotes = ["exact quoted constraint", "shared exact phrase", "absent original phrase"];
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Keep the constraint and continue.", sourceQuotes })), fauxAssistantMessage("saved")]);
	await session.prompt("Save working state.");
	const saved = checkpointEntries(manager.getBranch()).at(-1)!;
	const references = (saved.data as any).sourceReferences;
	assert.deepEqual(references.map((reference: any) => reference.matchCount), [1, 2, 0]);
	assert.equal(references[0].matches[0].entryId, unique);
	assert.deepEqual(references[1].matches.map((match: any) => match.entryId), repeated);
	const receipt = messageEntries(manager.getBranch()).find(entry => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint")!;
	assert.match(toolResultText(receipt), /Checkpoint saved/);
	assert.match(toolResultText(receipt), /ambiguous/);
	assert.match(toolResultText(receipt), /unmatched/);
	assert.equal((receipt.message as any).isError, false);
	ledgerFaux.setResponses([fauxAssistantMessage("No new material changes.")]);
	await session.compact();
	const recovery = latestCompaction(manager.getBranch()).summary;
	assert.match(recovery, /exact quoted constraint/);
	assert.match(recovery, /shared exact phrase/);
	assert.match(recovery, /ambiguous/);
	assert.match(recovery, /unmatched/);
	assert.doesNotMatch(recovery, /u{2000}|z{2000}/);
	await session.reload();
	assert.deepEqual((checkpointEntries(manager.getBranch()).at(-1)!.data as any).sourceReferences, references);
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "The current state keeps saved source excerpts when omitted." })), fauxAssistantMessage("saved")]);
	await session.prompt("Save an updated baseline without passing sourceQuotes.");
	assert.deepEqual((checkpointEntries(manager.getBranch()).at(-1)!.data as any).sourceReferences, references);
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "The current state still keeps saved excerpts with null.", sourceQuotes: null } as never)), fauxAssistantMessage("saved")]);
	await session.prompt("Save with null sourceQuotes.");
	assert.deepEqual((checkpointEntries(manager.getBranch()).at(-1)!.data as any).sourceReferences, references);
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "The current state needs no source excerpts.", sourceQuotes: [] })), fauxAssistantMessage("saved")]);
	await session.prompt("Clear sourceQuotes on ledger.");
	assert.deepEqual((checkpointEntries(manager.getBranch()).at(-1)!.data as any).sourceReferences, []);
});

test("checkpoint edits change the saved state, fold compaction changes and keep saved references", async (t) => {
	const fixture = await createFixture(true, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const receipts = () => messageEntries(manager.getBranch()).filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint").map(toolResultText);
	const save = async (...calls: Parameters<typeof fauxToolCall>[1][]) => {
		faux.setResponses([fauxAssistantMessage(calls.map((args) => fauxToolCall("checkpoint", args))), fauxAssistantMessage("saved")]);
		await session.prompt("Save working state.");
	};

	await save({ edits: [{ oldText: "a", newText: "b" }] });
	assert.match(receipts().at(-1)!, /save a complete ledger first/);
	manager.appendMessage({ role: "user", content: "Keep the checkpoint-quoted constraint.", timestamp: Date.now() });
	// Strict function calling fills every parameter: the unused mode arrives as edits that change nothing, or as an empty ledger.
	await save({ ledger: "Goal: ship.\nNext: run tests.\nDecision: keep API.", edits: [{ oldText: "unused", newText: "unused" }], sourceQuotes: ["checkpoint-quoted constraint"] });
	const deltaSource = manager.appendMessage({ role: "user", content: "Tests passed on Linux.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("observed work ".repeat(100)));
	ledgerFaux.setResponses([fauxAssistantMessage(`Tests passed on Linux.\n<source-references>${JSON.stringify([{ entryId: deltaSource }])}</source-references>`)]);
	await session.compact();
	const previous = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	const delta = generatedDelta(latestCompaction(manager.getBranch()));

	const before = checkpointEntries(manager.getBranch()).length;
	await save(
		{ ledger: "Both modes.", edits: false } as never,
		{ ledger: "Unknown key.", unknownField: null } as never,
		// Pi's argument conversion would turn a required null into a string and replace the matched text with it.
		{ edits: [{ oldText: "Goal: ship.", newText: null }] } as never,
		{ ledger: "Both modes.", edits: [{ oldText: "Goal", newText: "Aim" }] },
		{ edits: [{ oldText: "absent text", newText: "x" }] },
		{ edits: [{ oldText: "e", newText: "x" }] },
		{ edits: [{ oldText: "Goal: ship.", newText: "x" }, { oldText: "ship.\nNext", newText: "y" }] },
	);
	assert.equal(checkpointEntries(manager.getBranch()).length, before);
	const [malformed, unknownKey, requiredNull, ...failures] = receipts().slice(-7);
	assert.match(malformed, /edits has a value of the wrong type/);
	assert.match(unknownKey, /unknownField/);
	assert.match(requiredNull, /edits\[0\]\.newText cannot be null/);
	assert.match(failures[0], /either ledger .* or edits/);
	assert.match(failures[1], /edits\[0\]\.oldText was not found/);
	assert.match(failures[1], /Decision: keep API\.[\s\S]*Folded compaction changes[\s\S]*Tests passed on Linux/, "a failed match shows the text it edits");
	assert.match(failures[2], /occurs more than once/);
	assert.match(failures[3], /overlap/);

	await save({ ledger: "", edits: [{ oldText: "Next: run tests.", newText: "Next: release." }], sourceQuotes: null } as never);
	const edited = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.equal(edited.ledger, "Goal: ship.\nNext: release.\nDecision: keep API.\n\n## Folded compaction changes\nTests passed on Linux.");
	assert.deepEqual(edited.sourceReferences, [...previous.sourceReferences, ...delta.sourceReferences]);
	assert.doesNotMatch(receipts().at(-1)!, /complete ledger that merges them/, "one folded section needs no consolidation");
	await session.reload();
	manager.appendMessage({ role: "user", content: "Release started.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("release work ".repeat(100)));
	ledgerFaux.setResponses([fauxAssistantMessage("Release started.")]);
	await session.compact();
	const recovery = latestCompaction(manager.getBranch()).summary;
	assert.match(recovery, /Next: release\.[\s\S]*Folded compaction changes\nTests passed on Linux\.[\s\S]*## Changes after the checkpoint[\s\S]*Release started\./);

	await save({ edits: [{ oldText: "Decision: keep API.", newText: "Decision: keep API v2." }], sourceQuotes: ["Release started."] });
	const quoted = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.match(quoted.ledger, /keep API v2\.[\s\S]*Tests passed on Linux\.\n\n## Folded compaction changes\nRelease started\.$/);
	assert.deepEqual(quoted.sourceReferences.map((reference: any) => reference.quote), ["Release started."]);
	assert.match(receipts().at(-1)!, /holds 2 "## Folded compaction changes" sections\. Make your next save a complete ledger that merges them/);
	// Edits that change nothing, or no mode at all, say what to send.
	const saves = checkpointEntries(manager.getBranch()).length;
	await save({ edits: [{ oldText: "Release started.", newText: "Release started." }] }, { ledger: null } as never, { sourceQuotes: [] });
	assert.equal(checkpointEntries(manager.getBranch()).length, saves);
	const [unchanged, empty, emptyQuotes] = receipts().slice(-3);
	assert.match(unchanged, /edits change nothing/);
	assert.match(empty, /or sourceQuotes alone/);
	assert.match(emptyQuotes, /or sourceQuotes alone/);
	// SDK callers bypass the model-facing schema; a sparse edit list must not save an unchanged checkpoint.
	const checkpointTool = session.getToolDefinition("checkpoint")!;
	await assert.rejects(checkpointTool.execute("sparse-edits", { edits: new Array(1) } as never, undefined, undefined, { sessionManager: manager } as never), /edits must be a non-empty list/);
	assert.equal((checkpointEntries(manager.getBranch()).at(-1)!.data as any).ledger, quoted.ledger);
	await save({ ledger: "State.\r\n\r\n## Folded compaction changes\r\nA.\r\n\r\n## Folded compaction changes\r\nB." });
	assert.match(receipts().at(-1)!, /holds 2 "## Folded compaction changes" sections/, "CRLF headings count as sections");
	// Quotes alone keep the saved state, the compaction changes included, as a new baseline.
	const stateBefore = (checkpointEntries(manager.getBranch()).at(-1)!.data as any).ledger;
	manager.appendMessage({ role: "user", content: "Deploy finished.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("deploy work ".repeat(100)));
	ledgerFaux.setResponses([fauxAssistantMessage("Deploy finished.")]);
	await session.compact();
	await save({ ledger: "", sourceQuotes: ["Deploy finished."] });
	const requoted = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.equal(requoted.ledger, `${stateBefore}\n\n## Folded compaction changes\nDeploy finished.`);
	assert.deepEqual(requoted.sourceReferences.map((reference: any) => reference.quote), ["Deploy finished."]);
	await session.reload();
	assert.deepEqual(checkpointEntries(manager.getBranch()).at(-1)!.data, requoted);
	await save({ edits: [{ oldText: "Deploy finished.", newText: "Deploy verified." }], sourceQuotes: [] });
	const clearedEdits = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.match(clearedEdits.ledger, /Deploy verified\.$/);
	assert.deepEqual(clearedEdits.sourceReferences, []);
});

test("a checkpoint saves when extensions finish binding while the request runs", async (t) => {
	const fixture = await createFixture(true, [], 70, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager, faux } = fixture;
	// Pi Web starts binding a subagent's extensions without awaiting it, so session_start can follow the request's context event.
	faux.setResponses([
		async () => {
			await session.bindExtensions({ mode: "print", onError: collectExtensionError });
			return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Saved after late binding." }));
		},
		fauxAssistantMessage("saved"),
	]);
	await session.prompt("Save working state.");
	assert.equal((checkpointEntries(sessionManager.getBranch()).at(-1)?.data as any)?.ledger, "Saved after late binding.");
});

/** Parses the recovery summary's later-events range. */
function laterEvents(summary: string): { fromEntryId: string | null; toEntryId: string | null } {
	const match = /Events after the saved state: entries (\S+) to (\S+)\./.exec(summary);
	return { fromEntryId: match?.[1] ?? null, toEntryId: match?.[2] ?? null };
}

function generatedDelta(entry: Extract<SessionEntry, { type: "compaction" }>) {
	const details = entry.details as LedgerCompactionDetails;
	assert.equal(details.schemaVersion, 6);
	assert.equal(details.delta.status, "generated");
	assert.ok(details.delta.status === "generated");
	return details.delta.record;
}

test("quote resolution respects request boundaries, edits, maintenance exclusion and bounded ambiguity", async (t) => {
	let manager: SessionManager;
	const mutate: ToolDefinition = { name: "late_input", label: "Late input", description: "Append evidence after the request snapshot.", parameters: Type.Object({}), executionMode: "sequential",
		execute: async () => { manager.appendMessage({ role: "user", content: "arrived after the request", timestamp: Date.now() }); return { content: [{ type: "text", text: "appended" }], details: {} }; } };
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false, extraToolNames: ["late_input"], customTools: [mutate] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	manager = fixture.sessionManager;
	const edited = manager.appendMessage({ role: "user", content: "original replaced phrase", timestamp: Date.now() });
	const edit = manager.appendContextEdit(edited, { content: "effective replacement phrase" });
	const omitted = manager.appendMessage({ role: "user", content: "excluded source phrase", timestamp: Date.now() });
	manager.appendContextEdit(omitted, null);
	const duplicates = Array.from({ length: 6 }, () => manager.appendMessage({ role: "user", content: "shared candidate phrase", timestamp: Date.now() }));
	manager.appendCustomMessageEntry("generated-note", "generated source phrase", false);
	manager.appendMessage({ role: "toolResult", toolCallId: "old-history", toolName: "history_read", content: [{ type: "text", text: "generated source phrase" }], isError: false, timestamp: Date.now() });
	fixture.faux.setResponses([fauxAssistantMessage([
		fauxToolCall("late_input", {}),
		fauxToolCall("checkpoint", { ledger: "Use the effective replacement.", sourceQuotes: ["effective replacement phrase", "original replaced phrase", "excluded source phrase", "shared candidate phrase", "generated source phrase", "arrived after the request"] }),
	]), fauxAssistantMessage("saved")]);
	await fixture.session.prompt("Save the snapshot.");
	const checkpoint = checkpointEntries(manager.getBranch()).at(-1)!;
	const data = checkpoint.data as any;
	assert.deepEqual(data.sourceReferences.map((reference: any) => reference.matchCount), [1, 0, 0, 6, 1, 0]);
	assert.deepEqual(data.sourceReferences[0].matches, [{ entryId: edited, editEntryId: edit, offset: 0 }]);
	assert.deepEqual(data.sourceReferences[3].matches.map((match: any) => match.entryId), duplicates.slice(0, 4));
	await fixture.session.reload();
	assert.deepEqual((checkpointEntries(manager.getBranch()).at(-1)!.data as any).sourceReferences, data.sourceReferences);
});

test("source quotes match model-visible extension messages with context edits applied", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const manager = fixture.sessionManager;
	const hidden = manager.appendCustomMessageEntry("fixture-result", "hidden fixture finding", false);
	const edited = manager.appendCustomMessageEntry("fixture-message", "original fixture phrase", true);
	const edit = manager.appendContextEdit(edited, { content: "replaced fixture phrase" });
	manager.appendCustomEntry("test/state", "extension state phrase");
	fixture.faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Team evidence saved.",
		sourceQuotes: ["hidden fixture finding", "replaced fixture phrase", "original fixture phrase", "extension state phrase"] })), fauxAssistantMessage("saved")]);
	await fixture.session.prompt("Save the team evidence.");
	const data = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.deepEqual(data.sourceReferences.map((reference: any) => reference.matches),
		[[{ entryId: hidden, offset: 0 }], [{ entryId: edited, editEntryId: edit, offset: 0 }], [], []]);
});

test("delta reference footers are parsed, bounded to supplied sources and replaced with each cumulative ledger", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, ledgerFaux } = fixture;
	const source = manager.appendMessage({ role: "user", content: "Original wording.", timestamp: Date.now() });
	const phrase = "Delta source <source-references> and </source-references> constraint.";
	const edit = manager.appendContextEdit(source, { content: phrase });
	manager.appendMessage(fauxAssistantMessage("observed work ".repeat(100)));
	const footer = `<source-references>${JSON.stringify([{ entryId: edit, quote: phrase }, { entryId: "unseen-source" }])}</source-references>`;
	ledgerFaux.setResponses([fauxAssistantMessage("Changes.\n<source-references>[broken]</source-references>"), fauxAssistantMessage(`Changes.\n${footer}`)]);
	await session.compact();
	const first = latestCompaction(manager.getBranch());
	const delta = generatedDelta(first);
	assert.equal(ledgerFaux.state.callCount, 2);
	assert.equal(delta.ledger, "Changes.");
	assert.deepEqual(delta.sourceReferences.map(reference => reference.matchCount), [1, 0]);
	assert.ok(first.summary.includes(phrase));
	assert.match(first.summary, /unmatched/);
	assert.doesNotMatch(first.summary, /<source-references>\[/);
	manager.appendMessage({ role: "user", content: "Another operation.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("new evidence ".repeat(100)));
	ledgerFaux.setResponses([(context) => {
		assert.match(JSON.stringify(context.messages), new RegExp(source));
		return fauxAssistantMessage(`Cumulative changes.\n${footer}`);
	}]);
	await session.compact();
	assert.equal(generatedDelta(latestCompaction(manager.getBranch())).sourceReferences[0].matches[0].entryId, source);
	manager.appendMessage({ role: "user", content: "The source is no longer needed.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("done ".repeat(100)));
	ledgerFaux.setResponses([fauxAssistantMessage("Final cumulative changes.")]);
	await session.compact();
	const cleared = latestCompaction(manager.getBranch());
	assert.deepEqual(generatedDelta(cleared).sourceReferences, []);
	assert.ok(!cleared.summary.includes(phrase));
	assert.equal(delta.ledger, "Changes.");
	await session.reload();
});


test("agent checkpoint ownership survives cumulative deltas and updates the next request", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, ledgerFaux, session, sessionManager } = await createFixture(true, [], 1, { compactionEnabled: false });
	try {
		const ledger = "Only staging. Preserve checkpoint-sentinel. Next: verify migration.";
		faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger })), fauxAssistantMessage("Saved the working state.")]);
		await session.prompt("Preserve the staging constraint and track the migration.");
		const checkpoint = checkpointEntries(sessionManager.getBranch()).at(-1)!;
		const original = structuredClone(checkpoint.data);
		ledgerFaux.setResponses([fauxAssistantMessage("Migration completed; delta-one-sentinel.")]);
		await session.compact();
		const first = latestCompaction(sessionManager.getBranch());
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 1);
		assert.deepEqual(checkpoint.data, original);
		assert.match(first.summary, /checkpoint-sentinel/);
		assert.match(first.summary, /delta-one-sentinel/);
		faux.setResponses([fauxAssistantMessage("Verification finished.")]);
		await session.prompt("Verify the completed migration.");
		ledgerFaux.setResponses([(context) => {
			assert.match(JSON.stringify(context.messages), /delta-one-sentinel/);
			assert.match(JSON.stringify(context.messages), /checkpoint-sentinel/);
			return fauxAssistantMessage("Migration and verification completed; delta-two-sentinel.");
		}]);
		await session.compact();
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 1);
		const persistedSummary = latestCompaction(sessionManager.getBranch()).summary;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Only staging. Completed and verified; checkpoint-two-sentinel." })),
			(context) => {
				const recovery = context.messages.flatMap((message) => message.role === "user" && Array.isArray(message.content) ? message.content.filter((block) => block.type === "text").map((block) => block.text) : []).find((text) => text.includes("# Ledger Context Recovery"))!;
				assert.ok(recovery);
				assert.doesNotMatch(recovery, /checkpoint-two-sentinel/);
				assert.match(recovery, /delta-two-sentinel/);
				assert.match(recovery, /checkpoint-sentinel/);
				assert.match(JSON.stringify(context.messages), /checkpoint-two-sentinel/);
				return fauxAssistantMessage("Using the new working state.");
			},
		]);
		await session.prompt("Save the complete current working state.");
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 2);
		assert.equal(latestCompaction(sessionManager.getBranch()).summary, persistedSummary);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("ordinary work and checkpoints after compaction preserve the previous provider input prefix", { timeout: TEST_TIMEOUT_MS }, async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager, faux, ledgerFaux } = fixture;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Work only in staging; next verify the result.", sourceQuotes: ["Work only in staging"] })),
		fauxAssistantMessage("Checkpoint recorded."),
	]);
	await session.prompt("Work only in staging. " + "seed ".repeat(800));
	ledgerFaux.setResponses([fauxAssistantMessage("No subsequent changes to the saved state.")]);
	await session.compact();
	const compaction = structuredClone(latestCompaction(sessionManager.getBranch()));
	const contexts: Context[] = [];
	for (let index = 0; index < 3; index++) {
		faux.setResponses([(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Continue ordinary work."); }]);
		await session.prompt(`Continue ordinary work ${index}`);
	}
	for (let index = 1; index <= 2; index++) {
		faux.setResponses([
			(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: `Staging verified; prepare task ${index}.` })); },
			(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("New checkpoint saved."); },
		]);
		await session.prompt("Save the updated working state.");
	}
	const inputs: unknown[][] = [];
	for (const context of contexts) {
		const model = { ...faux.getModel(), id: "inspection-only", provider: "openai", baseUrl: "http://127.0.0.1:1", api: "openai-responses" as const,
			compat: { supportsDeveloperRole: true, supportsMidConvoSystemMessages: true } };
		const result = await streamResponses(model, normalizeContext(context), {
			apiKey: "inspection-only", maxTokens: 64,
			onPayload: (payload) => {
				inputs.push(structuredClone((payload as { input: unknown[] }).input));
				throw new Error("payload captured before network");
			},
		}).result();
		assert.match(result.errorMessage ?? "", /payload captured before network/);
	}
	assert.equal(inputs.length, 7);
	assert.deepEqual(latestCompaction(sessionManager.getBranch()), compaction);
	const checkpoints = checkpointEntries(sessionManager.getBranch());
	assert.equal(checkpoints.length, 3);
	assert.deepEqual((checkpoints.at(-1)!.data as any).inputCoverage.recoveryBasis, { checkpointEntryId: checkpoints[0].id, deltaCompactionEntryId: compaction.id });
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE).length, 0);
	for (let index = 1; index < inputs.length; index++) {
		assert.deepEqual(inputs[index].slice(0, inputs[index - 1].length), inputs[index - 1], "ordinary work must append to the existing provider input");
	}
	ledgerFaux.setResponses([(context) => {
		assert.match(JSON.stringify(context.messages), /Staging verified; prepare task 2/);
		return fauxAssistantMessage("Continue from the latest saved state.");
	}]);
	await session.compact();
	assert.equal(generatedDelta(latestCompaction(sessionManager.getBranch())).baseCheckpointEntryId, checkpoints.at(-1)!.id);
});

test("checkpoint-free recovery keeps its prefix when the first checkpoints are saved", { timeout: TEST_TIMEOUT_MS }, async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage("Initial evidence recorded.")]);
	await session.prompt("Preserve the original task and its evidence.");
	ledgerFaux.setResponses([fauxAssistantMessage("Initial task state; continue verification.")]);
	await session.compact();
	const compaction = structuredClone(latestCompaction(sessionManager.getBranch()));
	assert.equal((compaction.details as LedgerCompactionDetails).checkpointEntryId, null);
	const contexts: Context[] = [];
	faux.setResponses([
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "First saved working state." })); },
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Second saved working state." })); },
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Saved and continued."); },
	]);
	await session.prompt("Save the current working state.");
	assert.equal(contexts.length, 3);
	await assertAppendOnlyRequests(contexts, faux);
	assert.deepEqual(latestCompaction(sessionManager.getBranch()), compaction);
	const checkpoints = checkpointEntries(sessionManager.getBranch());
	assert.equal(checkpoints.length, 2);
	assert.deepEqual((checkpoints[1].data as any).inputCoverage.recoveryBasis, { checkpointEntryId: null, deltaCompactionEntryId: compaction.id });
});

test("main requests preserve tool arguments, results and images regardless of ledger display budgets", { timeout: TEST_TIMEOUT_MS }, async (t) => {
	const previousReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
	process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "120000";
	t.after(() => {
		if (previousReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS; else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = previousReserve;
	});
	const payload = "ordinary-tool-evidence:" + "x".repeat(4000);
	const ordinaryTool = (pi: ExtensionAPI) => pi.registerTool({ name: "ordinary_payload", label: "Payload", description: "Return the supplied payload.",
		parameters: Type.Object({ payload: Type.String() }), execute: async (_id, params) => ({ content: [{ type: "text" as const, text: params.payload }], details: {} }) });
	const fixture = await createFixture(false, [ordinaryTool], 1, { compactionEnabled: false, extraToolNames: ["ordinary_payload"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager, faux } = fixture;
	const source = sessionManager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }], timestamp: Date.now() });
	const contexts: Context[] = [];
	faux.setResponses([
		fauxAssistantMessage([
			fauxToolCall("ordinary_payload", { payload }, { id: "unchanged-payload" }),
			fauxToolCall("history_read", { entryId: source, view: "image", contentIndex: 0 }, { id: "unchanged-image" }),
		]),
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Evidence received."); },
	]);
	await session.prompt("Read the evidence.");
	faux.setResponses([(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Continued."); }]);
	await session.prompt("Continue ordinary work.");
	assert.equal(contexts.length, 2);
	const inputs: unknown[][] = [];
	for (const context of contexts) {
		const call = context.messages.flatMap((message) => message.role === "assistant" ? message.content : []).find((block) => block.type === "toolCall" && block.id === "unchanged-payload");
		assert.ok(call?.type === "toolCall");
		assert.equal(String(call.arguments.payload).length, payload.length);
		const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "unchanged-payload");
		assert.ok(result?.role === "toolResult" && result.content.some((block) => block.type === "text" && block.text === payload));
		const image = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "unchanged-image");
		assert.ok(image?.role === "toolResult" && image.content.some((block) => block.type === "image"));
		const model = { ...faux.getModel(), id: "inspection-only", provider: "openai", baseUrl: "http://127.0.0.1:1", api: "openai-responses" as const };
		const encoded = await streamResponses(model, normalizeContext(context), { apiKey: "inspection-only", maxTokens: 64,
			onPayload: (value) => { inputs.push(structuredClone((value as { input: unknown[] }).input)); throw new Error("payload captured before network"); } }).result();
		assert.match(encoded.errorMessage ?? "", /payload captured before network/);
	}
	assert.deepEqual(inputs[1].slice(0, inputs[0].length), inputs[0]);
});

test("source quotes share case-sensitive whitespace matching in checkpoints, deltas and recovery", { timeout: TEST_TIMEOUT_MS }, async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager, faux, ledgerFaux } = fixture;
	const phrase = "alpha\t beta\r\n  gamma. [x](1)+?";
	const quote = "alpha beta gamma. [x](1)+?";
	const source = sessionManager.appendMessage({ role: "user", content: "p".repeat(4000) + phrase + "z".repeat(4000), timestamp: Date.now() });
	const duplicate = sessionManager.appendMessage({ role: "user", content: quote, timestamp: Date.now() });
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Preserve the quoted evidence.",
		sourceQuotes: [quote, "Alpha beta gamma. [x](1)+?", "alpha betagamma. [x](1)+?", "alpha beta gamma! [x](1)+?"] })), fauxAssistantMessage("Saved.")]);
	await session.prompt("Save current working state.");
	const checkpoint = checkpointEntries(sessionManager.getBranch()).at(-1)!;
	const references = (checkpoint.data as any).sourceReferences;
	assert.deepEqual(references.map((reference: any) => reference.matchCount), [2, 0, 0, 0]);
	assert.deepEqual(references[0].matches, [{ entryId: source, offset: 4000 }, { entryId: duplicate, offset: 0 }]);
	ledgerFaux.setResponses([fauxAssistantMessage("Preserve the evidence.\n<source-references>" + JSON.stringify([{ entryId: source, quote }]) + "</source-references>")]);
	await session.compact();
	const compaction = latestCompaction(sessionManager.getBranch());
	assert.deepEqual(generatedDelta(compaction).sourceReferences[0].matches, [{ entryId: source, offset: 4000 }]);
	assert.ok(compaction.summary.includes(quote));
	assert.doesNotMatch(compaction.summary, /source edited since selection/);
	await session.reload();
	assert.deepEqual((checkpointEntries(sessionManager.getBranch()).at(-1)!.data as any).sourceReferences, references);
	faux.setResponses([(context) => {
		assert.ok(context.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text.includes(quote))));
		return fauxAssistantMessage("Recovered.");
	}]);
	await session.prompt("Continue.");
});

async function assertAppendOnlyRequests(contexts: Context[], faux: ReturnType<typeof fauxProvider>): Promise<void> {
	let previous: { input: unknown[]; tools?: unknown; instructions?: unknown } | undefined;
	for (const context of contexts) {
		let payload: typeof previous;
		const model = { ...faux.getModel(), id: "inspection-only", provider: "openai", baseUrl: "http://127.0.0.1:1", api: "openai-responses" as const,
			compat: { supportsDeveloperRole: true, supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } };
		const response = await streamResponses(model, normalizeContext(context), { apiKey: "inspection-only", maxTokens: 64,
			onPayload: (value) => { payload = structuredClone(value) as typeof previous; throw new Error("payload captured before network"); } }).result();
		assert.match(response.errorMessage ?? "", /payload captured before network/);
		assert.ok(payload);
		if (previous) {
			assert.deepEqual(payload.tools, previous.tools, "historical tool declarations must retain their position");
			assert.equal(payload.instructions, previous.instructions);
			assert.deepEqual(payload.input.slice(0, previous.input.length), previous.input, "later work must preserve every previously sent input item");
		}
		previous = payload;
	}
}

test("volume reminders preserve request prefixes through checkpoints, compactions and new runs", { timeout: 15000 }, async (t) => {
	const work = (pi: ExtensionAPI) => pi.registerTool({ name: "append_only_work", label: "Work", description: "Return ordinary evidence.", parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ordinary evidence " + "x".repeat(20000) }], details: {} }) });
	const fixture = await createFixture(true, [work], 1, { contextWindow: 20000, compactionEnabled: false, extraToolNames: ["append_only_work", "history_list_items"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "history_list_items"));
	const windows: Context[][] = [[]];
	const capture = (context: Context) => windows.at(-1)!.push(structuredClone(context));
	faux.setResponses([(context) => { capture(context); return fauxAssistantMessage("Source recorded."); }]);
	await session.prompt("append-only source evidence", { images: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }] });
	const source = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!.id;
	for (let stage = 0; stage < 3; stage++) {
		const save = (label: string) => fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: `Stage ${stage}: ${label}; continue the task.`, sourceQuotes: ["append-only source evidence"] }));
		faux.setResponses([
			(context) => { capture(context); return fauxAssistantMessage(fauxToolCall("append_only_work", {})); },
			(context) => { capture(context); return save("first save"); },
			(context) => { capture(context); return fauxAssistantMessage(fauxToolCall("history_read", { entryId: source, view: "image", contentIndex: 1 })); },
			(context) => { capture(context); return save("second save"); },
			(context) => { capture(context); return fauxAssistantMessage("Stage complete."); },
		]);
		await session.prompt(`Run stage ${stage}.`);
		if (stage === 0) session.setActiveToolsByName([...session.getActiveToolNames(), "history_list_items"]);
		if (stage === 1) await session.reload();
		faux.setResponses([(context) => { capture(context); return fauxAssistantMessage("Next run complete."); }]);
		await session.prompt("Continue in the next normal run.");
		await assertAppendOnlyRequests(windows.at(-1)!, faux);
		if (stage < 2) {
			ledgerFaux.setResponses([fauxAssistantMessage("The stage completed after its checkpoint.")]);
			await session.compact();
			windows.push([]);
		}
	}
	assert.equal(checkpointEntries(manager.getBranch()).length, 6);
	const notices = manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
	assert.equal(notices.length, 3, "each window can request another checkpoint after new work");
	for (const [index, notice] of notices.entries()) {
		assert.ok(notice.type === "custom_message" && typeof notice.content === "string");
		assert.ok(windows[index].at(-1)!.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === notice.content)));
	}
	const receipts = messageEntries(manager.getBranch()).filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint");
	assert.equal(receipts.length, 6);
	assert.ok(receipts.every((entry) => /Checkpoint saved\./.test(toolResultText(entry))));
});

test("repeated requests and checkpoint receipts append without rewriting reminders or tool declarations", { timeout: TEST_TIMEOUT_MS }, async (t) => {
	let usedTokens = 1000;
	const work = (pi: ExtensionAPI) => pi.registerTool({ name: "append_only_pressure", label: "Pressure", description: "Record more ordinary work.", parameters: Type.Object({}),
		execute: async () => { usedTokens += 2000; return { content: [{ type: "text" as const, text: "New evidence " + "e".repeat(10000) }], details: {} }; } });
	const fixture = await createFixture(true, [work], 1, { contextWindow: 20000, compactionEnabled: false, extraToolNames: ["append_only_pressure", "history_list_items"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	session.getContextUsage = () => ({ tokens: usedTokens, contextWindow: 20000, percent: usedTokens / 200 });
	session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "history_list_items"));
	faux.setResponses([fauxAssistantMessage("Initialized.")]);
	await session.prompt("Initialize.");
	const contexts: Context[] = [];
	const capture = (context: Context) => contexts.push(structuredClone(context));
	usedTokens = 12500;
	faux.setResponses([
		(context) => { capture(context); return fauxAssistantMessage(fauxToolCall("append_only_pressure", {})); },
		(context) => { capture(context); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "" }, { id: "failed-reminder-save" })); },
		(context) => { capture(context); return fauxAssistantMessage(fauxToolCall("append_only_pressure", {})); },
		(context) => { capture(context); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Current evidence saved." }, { id: "successful-reminder-save" })); },
		(context) => { capture(context); return fauxAssistantMessage("Saved."); },
	]);
	await session.prompt("Continue under budget pressure.");
	await session.reload();
	session.setActiveToolsByName([...session.getActiveToolNames(), "history_list_items"]);
	faux.setResponses([(context) => { capture(context); return fauxAssistantMessage("Continued."); }]);
	await session.prompt("Continue in the next run.");
	await assertAppendOnlyRequests(contexts, faux);
	const notices = manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
	assert.equal(notices.length, 2);
	assert.deepEqual(notices.map((entry) => entry.type === "custom_message" ? (entry.details as { sequence: number; pressure: string }) : null).map((details) => [details?.sequence, details?.pressure]), [[0, "filling"], [1, "urgent"]]);
	assert.ok(String(notices[1].type === "custom_message" && notices[1].content).includes(`Ledger Context reminder (repeating pi://entry/${notices[0].id}): `));
	for (const notice of notices) {
		assert.ok(notice.type === "custom_message" && typeof notice.content === "string");
		assert.ok(contexts.at(-1)!.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === notice.content)));
	}
	const failed = messageEntries(manager.getBranch()).find((entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "failed-reminder-save")!;
	const saved = messageEntries(manager.getBranch()).find((entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "successful-reminder-save")!;
	assert.doesNotMatch(toolResultText(failed), /Checkpoint saved\./);
	assert.match(toolResultText(saved), /Checkpoint saved\./);
	assert.equal(checkpointEntries(manager.getBranch()).length, 1);
	assert.equal(contexts.at(-1)!.messages.filter((message) => message.role === "system").length, 2);
});

test("retained reminders keep their original scope through compaction, and a run ending under urgent pressure gets one save turn", { timeout: TEST_TIMEOUT_MS }, async (t) => {
	const fixture = await createFixture(false, [], 1, { contextWindow: 20000, compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	let usedTokens = 1000;
	session.getContextUsage = () => ({ tokens: usedTokens, contextWindow: 20000, percent: usedTokens / 200 });
	faux.setResponses([fauxAssistantMessage("Initial evidence recorded.")]);
	await session.prompt("Original work " + "x".repeat(20000));
	usedTokens = 14500;
	faux.setResponses([fauxAssistantMessage(fauxToolCall("history_search", { query: "Original work" })), fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Initial work saved." })), fauxAssistantMessage("Saved.")]);
	await session.prompt("Save the initial working state.");
	const branch = manager.getBranch();
	const start = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("Save the initial working state."));
	const keepRecentTokens = branch.slice(start).flatMap(sessionEntryToContextMessages).reduce((sum, message) => sum + estimateTokens(message), 0);
	const nativeSettings = fixture.settingsManager.getCompactionSettings(faux.getModel());
	fixture.settingsManager.getCompactionSettings = () => ({ ...nativeSettings, keepRecentTokens });
	usedTokens = 1000;
	ledgerFaux.setResponses([fauxAssistantMessage("Initial work saved; continue with subsequent work.")]);
	await session.compact();
	const retained = manager.buildSessionProjection().messages.find((message) => message.role === "custom" && message.customType === REMINDER_MESSAGE_TYPE);
	assert.ok(retained?.role === "custom" && typeof retained.content === "string");
	const noticeContent = retained.content;
	const oldScope = (retained.details as { windowId: string }).windowId;
	const contexts: Context[] = [];
	for (const prompt of ["Continue with ample room.", "New input " + "u".repeat(56000)]) {
		faux.setResponses([(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Continued."); }]);
		await session.prompt(prompt);
	}
	assert.equal(manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE).length, 1, "a first request at ordinary pressure waits for a tool batch");
	usedTokens = 16500;
	faux.setResponses([(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("New scope received."); }, (context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Acknowledged."); }]);
	await session.prompt("Continue under renewed pressure.");
	await assertAppendOnlyRequests(contexts, faux);
	for (const context of contexts) assert.ok(context.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === noticeContent)));
	const notices = manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
	assert.equal(notices.length, 2);
	const currentWindow = (latestCompaction(manager.getBranch()).details as LedgerCompactionDetails).windowId;
	assert.notEqual(oldScope, currentWindow);
	assert.ok(notices[1].type === "custom_message");
	assert.equal((notices[1].details as { windowId: string }).windowId, currentWindow);
	assert.ok(String(notices[0].type === "custom_message" && notices[0].content).includes(oldScope));
	assert.ok(String(notices[1].content).includes(currentWindow));
	assert.equal((notices[1].details as { pressure: string }).pressure, "urgent");
	const afterNotice = manager.getBranch().slice(manager.getBranch().indexOf(notices[1]) + 1);
	assert.deepEqual(messageEntries(afterNotice).map((entry) => entry.message.role), ["assistant"], "the notice gets exactly one more model turn");
	assert.equal(faux.getPendingResponseCount(), 0);
});

function highEntropyPng(width: number, height: number): string {
	const rowBytes = width * 4 + 1;
	const raw = Buffer.alloc(rowBytes * height);
	let state = 0x12345678;
	for (let index = 0; index < raw.length; index++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		raw[index] = state & 0xff;
	}
	for (let row = 0; row < height; row++) raw[row * rowBytes] = 0;
	const chunk = (name: string, data: Buffer): Buffer => {
		const type = Buffer.from(name, "ascii");
		const output = Buffer.alloc(12 + data.length);
		output.writeUInt32BE(data.length, 0);
		type.copy(output, 4);
		data.copy(output, 8);
		output.writeUInt32BE(crc32(Buffer.concat([type, data])), 8 + data.length);
		return output;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 6;
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

function collectExtensionError(error: ExtensionError): void {
	extensionErrors.push(error);
}

function messageEntries(entries: SessionEntry[]): Array<Extract<SessionEntry, { type: "message" }>> {
	return entries.filter((entry): entry is Extract<SessionEntry, { type: "message" }> => entry.type === "message");
}

function checkpointEntries(entries: SessionEntry[]): Array<Extract<SessionEntry, { type: "custom" }>> {
	return entries.filter(
		(entry): entry is Extract<SessionEntry, { type: "custom" }> =>
			entry.type === "custom" && entry.customType === "ledger-context/checkpoint",
	);
}

function toolResultText(entry: Extract<SessionEntry, { type: "message" }>): string {
	const content = (entry.message as { content: unknown }).content;
	if (!Array.isArray(content)) return String(content ?? "");
	return content
		.filter((block): block is { type: "text"; text: string } => Boolean(block && typeof block === "object" && block.type === "text"))
		.map((block) => block.text)
		.join("\n");
}

function assertHistoryOutputWithinTokens(entry: Extract<SessionEntry, { type: "message" }>, limit = 2_048): void {
	const text = toolResultText(entry);
	assert.ok(
		estimateTokens({ role: "user", content: [{ type: "text", text }], timestamp: 0 }) <= limit,
		`${(entry.message as { toolName?: string }).toolName ?? "history"} output exceeds ${limit} tokens`,
	);
}

function textTokenEstimate(value: unknown): number {
	const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
	return estimateTokens({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
}

function conservativeContextTokens(context: Context | TranscriptContext, session: AgentSession, outputReserve: number): number {
	const activeNames = new Set(session.getActiveToolNames());
	const activeToolSchemas = session
		.getAllTools()
		.filter((tool) => activeNames.has(tool.name))
		.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, promptGuidelines: tool.promptGuidelines }));
	const model = session.model;
	assert.ok(model);
	const modelMetadata = {
		provider: model.provider,
		id: model.id,
		api: model.api,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		input: model.input,
	};
	return (
		convertToLlm(context.messages).filter((message) => message.role !== "system").reduce((total, message) => total + estimateTokens(message), 0) +
		textTokenEstimate("systemPrompt" in context ? context.systemPrompt ?? "" : getCurrentSystemPrompt(context.messages)) +
		textTokenEstimate(activeToolSchemas) +
		textTokenEstimate(modelMetadata) +
		outputReserve
	);
}

function registerFixtureProvider(modelRuntime: ModelRuntime, faux: ReturnType<typeof fauxProvider>) {
	// Separate scripts for maintenance generation keep ordinary run assertions meaningful.
	const ledgerFaux = fauxProvider({ provider: faux.provider.id, models: faux.models, tokenSize: { min: 1_024, max: 1_024 } });
	const providerFor = (context: TranscriptContext) => getCurrentSystemPrompt(context.messages).startsWith("Write the cumulative changes since the main agent's checkpoint.")
		? ledgerFaux.provider : faux.provider;
	modelRuntime.registerNativeProvider({
		...faux.provider,
		stream: (model, context, options) => providerFor(context).stream(model, context, options),
		streamSimple: (model, context, options) => providerFor(context).streamSimple(model, context, options),
	});
	return ledgerFaux;
}

async function createFixture(
	persistent: boolean,
	extraExtensions: Array<(pi: ExtensionAPI) => void> = [],
	keepRecentTokens = 70,
	options: {
		contextWindow?: number;
		maxTokens?: number;
		reserveTokens?: number;
		compactionEnabled?: boolean;
		extraToolNames?: string[];
		customTools?: ToolDefinition[];
		settingsReader?: LedgerContextSettingsReader | null;
		requestOptionsReader?: LedgerContextOptions["requestOptionsReader"];
		modelInput?: ("text" | "image")[];
		/** Extensions loaded before Ledger Context, whose boundary handlers run first. */
		earlierExtensions?: Array<(pi: ExtensionAPI) => void>;
	} = {},
) {
	const root = mkdtempSync(join(tmpdir(), "pi-ledger-context-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	const faux = fauxProvider({
		provider: "ledger-test",
		models: [
			{
				id: "ledger-test-model",
				contextWindow: options.contextWindow ?? 128_000,
				maxTokens: options.maxTokens ?? 4_096,
				input: options.modelInput ?? ["text", "image"],
			},
		],
		tokenSize: { min: 1_024, max: 1_024 },
	});
	mkdirSync(agentDir, { recursive: true });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const ledgerFaux = registerFixtureProvider(modelRuntime, faux);
	const model = faux.getModel();
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			compaction: {
				keepRecentTokens,
				...(options.reserveTokens === undefined ? {} : { reserveTokens: options.reserveTokens }),
				...(options.compactionEnabled === undefined ? {} : { enabled: options.compactionEnabled }),
			},
		}),
	);
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const settingsReader = options.settingsReader === null
		? undefined
		: options.settingsReader ?? ((ctx) => ({ source: "fixture SettingsManager", compaction: settingsManager.getCompactionSettings(ctx.model ?? undefined) }));
	const ledgerExtension = createLedgerContext({ settingsReader, requestOptionsReader: options.requestOptionsReader });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		extensionFactories: [...(options.earlierExtensions ?? []), ledgerExtension, ...extraExtensions],
	});
	await resourceLoader.reload();

	const sessionManager = persistent ? SessionManager.create(cwd, sessionDir) : SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({
		model,
		modelRuntime,
		settingsManager,
		sessionManager,
		resourceLoader,
			tools: ["checkpoint", "history_read", "history_search", ...(options.extraToolNames ?? [])],
			customTools: options.customTools,
	});
	await session.bindExtensions({ mode: "print", onError: collectExtensionError });
	return { root, cwd, agentDir, faux, ledgerFaux, modelRuntime, settingsManager, session, sessionManager };
}

async function createRuntimeFixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-ledger-runtime-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const faux = fauxProvider({
		provider: "ledger-runtime-test",
		models: [
			{ id: "ledger-runtime-model", contextWindow: 32_000, maxTokens: 512 },
			{ id: "ledger-runtime-small", contextWindow: 8_000, maxTokens: 256 },
		],
		tokenSize: { min: 1_024, max: 1_024 },
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	registerFixtureProvider(modelRuntime, faux);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ compaction: { keepRecentTokens: 16, reserveTokens: 0, enabled: false } }),
	);
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
		const services = await createAgentSessionServices({
			cwd: options.cwd,
			agentDir: options.agentDir,
			modelRuntime,
			settingsManager,
			resourceLoaderOptions: {
				noExtensions: true,
				extensionFactories: [createLedgerContext({
					settingsReader: () => ({ source: "runtime SettingsManager", compaction: settingsManager.getCompactionSettings() }),
				})],
			},
		});
		const result = await createAgentSessionFromServices({
			services,
			sessionManager: options.sessionManager,
			model: faux.getModel(),
			tools: ["checkpoint", "history_read", "history_search"],
			sessionStartEvent: options.sessionStartEvent,
		});
		return { ...result, services, diagnostics: services.diagnostics };
	};
	const sessionManager = SessionManager.create(cwd, sessionDir);
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent: { type: "session_start", reason: "startup" },
	});
	await runtime.session.bindExtensions({ mode: "print", onError: collectExtensionError });
	runtime.setRebindSession(async (session) => {
		await session.bindExtensions({ mode: "print", onError: collectExtensionError });
	});
	return { root, cwd, agentDir, sessionDir, faux, modelRuntime, settingsManager, runtime };
}

function latestCompaction(entries: SessionEntry[]): Extract<SessionEntry, { type: "compaction" }> {
	const entry = [...entries].reverse().find((candidate): candidate is Extract<SessionEntry, { type: "compaction" }> => candidate.type === "compaction");
	assert.ok(entry);
	return entry;
}

test("packed package installs and loads through the public pi package manager", { timeout: 20_000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ledger-package-smoke-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const packDir = join(root, "packed");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(packDir, { recursive: true });
	const faux = fauxProvider({
		provider: "ledger-package-test",
		models: [{ id: "ledger-package-model", contextWindow: 32_000, maxTokens: 512 }],
		tokenSize: { min: 1_024, max: 1_024 },
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	registerFixtureProvider(modelRuntime, faux);
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	let session: AgentSession | undefined;
	try {
		const packOutput = execFileSync(
			"npm",
			["pack", "--ignore-scripts", "--pack-destination", packDir],
			{ cwd: process.cwd(), encoding: "utf8" },
		).trim();
		assert.ok(packOutput.length > 0);
		const tarball = readdirSync(packDir).find((name) => name.endsWith(".tgz"));
		assert.ok(tarball);
		execFileSync("tar", ["-xzf", join(packDir, tarball), "-C", packDir]);
		const packageDir = join(packDir, "package");
		const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
			pi?: { extensions?: string[] };
		};
		assert.deepEqual(manifest.pi?.extensions, ["./src/ledger-context.ts"]);

		const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		await packageManager.installAndPersist(packageDir, { local: true });
		const configured = packageManager.listConfiguredPackages();
		assert.equal(configured.length, 1);
		assert.equal(configured[0].scope, "project");
		assert.equal(configured[0].filtered, false);
		assert.equal(configured[0].installedPath, packageDir);
		assert.equal(resolve(join(cwd, ".pi", configured[0].source)), packageDir);
		const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		const loaded = resourceLoader.getExtensions();
		assert.equal(loaded.errors.length, 0);
		assert.equal(loaded.extensions.length, 1);
		assert.equal(loaded.extensions[0].path, join(packageDir, "src", "ledger-context.ts"));

		const sessionManager = SessionManager.inMemory(cwd);
		({ session } = await createAgentSession({
			model: faux.getModel(),
			modelRuntime,
			settingsManager,
			sessionManager,
			resourceLoader,
			tools: ["checkpoint", "history_read", "history_search"],
		}));
		await session.bindExtensions({ mode: "print", onError: collectExtensionError });
		assert.deepEqual(new Set(session.getActiveToolNames()), new Set(["checkpoint", "history_read", "history_search"]));
		const checkpointTool = session.getAllTools().find((tool) => tool.name === "checkpoint");
		assert.ok(checkpointTool);
		const checkpointGuidance = JSON.stringify(checkpointTool.promptGuidelines);
		for (const phrase of ["important decisions", "complete current working state", "goal and status", "constraints and decisions", "verified, with evidence", "next step", "where to find evidence", "skills (or none)", "carrying over everything still needed", "compaction changes", "edits, which keep all other text", "complete ledger that merges them", "plans apart from finished work", "redact secrets"]) {
			assert.ok(checkpointGuidance.includes(phrase), `checkpoint guidance must include ${phrase}`);
		}
		let historySearchResult: Extract<SessionEntry, { type: "message" }> | undefined;
		faux.setResponses([
			() => fauxAssistantMessage(
				fauxToolCall("checkpoint", { ledger: "packaged smoke ledger" }),
				{ stopReason: "toolUse" },
			),
			() => fauxAssistantMessage(
				fauxToolCall("history_search", { query: "packaged smoke", limit: 5, filter: { kinds: ["user_input","assistant_text"] } }),
				{ stopReason: "toolUse" },
			),
			() => {
				historySearchResult = messageEntries(sessionManager.getBranch()).find(
					(entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search",
				);
				assert.ok(historySearchResult);
				const details = (historySearchResult.message as { details?: unknown }).details as { items?: Array<{ entryId?: string }> } | undefined;
				assert.ok(details?.items?.[0]?.entryId);
				return fauxAssistantMessage(
					fauxToolCall("history_read", { entryId: details.items[0].entryId, offset: 0, length: 128 }),
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("packaged smoke complete"),
		]);
		await session.prompt("packaged smoke");
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 1);
		assert.ok(historySearchResult);
		const historyReadResult = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read",
		);
		assert.ok(historyReadResult);
		assert.match(toolResultText(historySearchResult), /packaged smoke/);
		assert.match(toolResultText(historyReadResult), /packaged smoke/);
		assert.equal(faux.getPendingResponseCount(), 0);
	} finally {
		session?.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("runtime lifecycle restores forked, switched, tree, and model state", { timeout: 10_000 }, async () => {
	const fixture = await createRuntimeFixture();
	const { root, runtime, faux } = fixture;
	const previousLedgerLimit = process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
	try {
		faux.setResponses([fauxAssistantMessage("main seed complete")]);
		await runtime.session.prompt("main seed request");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "main-ledger" })),
			fauxAssistantMessage("main checkpoint complete"),
		]);
		await runtime.session.prompt("main request");
		let mainManager = runtime.session.sessionManager;
		const mainFile = mainManager.getSessionFile();
		assert.ok(mainFile);
		const mainUser = messageEntries(mainManager.getBranch()).find(
			(entry) => entry.message.role === "user" && JSON.stringify(entry.message.content).includes("main request"),
		);
		assert.ok(mainUser);
		await runtime.session.compact();
		const mainCompaction = latestCompaction(mainManager.getBranch());
		assert.match(mainCompaction.summary, /main-ledger/);
		const mainManagerBeforeReload = runtime.session.sessionManager;
		const compactionsBeforeReload = mainManager.getBranch().filter((entry) => entry.type === "compaction").length;
		await runtime.session.reload();
		assert.equal(runtime.session.sessionManager, mainManagerBeforeReload);
		let reloadedMainContext: Context | undefined;
		faux.setResponses([
			(context) => {
				reloadedMainContext = context;
				return fauxAssistantMessage("main reload complete");
			},
		]);
		await runtime.session.prompt("verify main after reload");
		assert.ok(reloadedMainContext);
		assert.match(JSON.stringify(reloadedMainContext.messages), /main-ledger/);
		assert.equal(mainManager.getBranch().filter((entry) => entry.type === "compaction").length, compactionsBeforeReload);

		const forked = await runtime.fork(mainUser.id, { position: "at" });
		assert.equal(forked.cancelled, false);
		const forkFile = runtime.session.sessionManager.getSessionFile();
		assert.ok(forkFile);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "fork-ledger" })),
			fauxAssistantMessage("fork checkpoint complete"),
		]);
		await runtime.session.prompt("fork request");
		await runtime.session.compact();
		const forkCompaction = latestCompaction(runtime.session.sessionManager.getBranch());
		assert.match(forkCompaction.summary, /fork-ledger/);
		assert.notEqual(forkCompaction.details, mainCompaction.details);

		await runtime.switchSession(mainFile);
		assert.equal(runtime.session.sessionManager.getSessionFile(), mainFile);
		mainManager = runtime.session.sessionManager;
		let resumedMainContext: Context | undefined;
		faux.setResponses([
			(context) => {
				resumedMainContext = context;
				return fauxAssistantMessage("main resume complete");
			},
		]);
		await runtime.session.prompt("verify main after resume");
		assert.ok(resumedMainContext);
		assert.match(JSON.stringify(resumedMainContext.messages), /main-ledger/);
		assert.doesNotMatch(JSON.stringify(resumedMainContext.messages), /fork-ledger/);

		process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "7000";
		const largeModelLedger = `large-model-budget-ledger:${"l".repeat(24_000)}`;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: largeModelLedger })),
			fauxAssistantMessage("large model budget checkpoint complete"),
		]);
		await runtime.session.prompt("save the large model budget ledger");
		await runtime.session.compact();
		const largeModelCompaction = latestCompaction(mainManager.getBranch());
		assert.match(largeModelCompaction.summary, /large-model-budget-ledger/);

		const smallModel = faux.getModel("ledger-runtime-small");
		assert.ok(smallModel);
		await runtime.session.setModel(smallModel);
		assert.equal(runtime.session.model?.id, "ledger-runtime-small");
		let capacityProviderCalled = false;
		let capacityProviderAborted = false;
		faux.setResponses([
			(_context, options) => {
				capacityProviderCalled = true;
				capacityProviderAborted = options?.signal?.aborted ?? false;
				return fauxAssistantMessage("unused small model capacity response");
			},
		]);
		const callsBeforeCapacity = faux.state.callCount;
		await runtime.session.prompt("trigger conservative small model capacity");
		assert.equal(faux.state.callCount, callsBeforeCapacity + 1);
		assert.equal(capacityProviderCalled, true);
		assert.equal(capacityProviderAborted, false);
		await runtime.session.navigateTree(mainCompaction.id, { summarize: false });
		mainManager.appendMessage({ role: "user", content: "small model work after the compaction", timestamp: Date.now() });
		let smallModelContext: Context | undefined;
		faux.setResponses([
			(context) => {
				smallModelContext = context;
				return fauxAssistantMessage("small model complete");
			},
		]);
		await runtime.session.prompt("verify small model budget");
		assert.ok(smallModelContext);
		assert.match(JSON.stringify(smallModelContext.messages), /main-ledger/);
		assert.ok(
			smallModelContext.messages.reduce((total, message) => total + estimateTokens(message as never), 0) <= smallModel.contextWindow,
		);
		if (previousLedgerLimit === undefined) delete process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
		else process.env.LEDGER_CONTEXT_LEDGER_TOKENS = previousLedgerLimit;

		await runtime.session.navigateTree(mainUser.id, { summarize: false });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "tree-ledger" })),
			fauxAssistantMessage("tree checkpoint complete"),
		]);
		await runtime.session.prompt("tree request");
		await runtime.session.compact();
		const treeCompaction = latestCompaction(runtime.session.sessionManager.getBranch());
		assert.match(treeCompaction.summary, /tree-ledger/);

		await runtime.session.navigateTree(mainCompaction.id, { summarize: false });
		let treeMainContext: Context | undefined;
		faux.setResponses([
			(context) => {
				treeMainContext = context;
				return fauxAssistantMessage("tree returned to main");
			},
		]);
		await runtime.session.prompt("verify main tree state");
		assert.ok(treeMainContext);
		assert.match(JSON.stringify(treeMainContext.messages), /main-ledger/);

		await runtime.session.navigateTree(treeCompaction.id, { summarize: false });
		let treeContext: Context | undefined;
		faux.setResponses([
			(context) => {
				treeContext = context;
				return fauxAssistantMessage("tree state restored");
			},
		]);
		await runtime.session.prompt("verify tree ledger");
		assert.ok(treeContext);
		assert.match(JSON.stringify(treeContext.messages), /tree-ledger/);
		assert.doesNotMatch(JSON.stringify(treeContext.messages), /main-ledger/);
		assert.notEqual(forkFile, mainFile);

		const managerBeforeNewSession = runtime.session.sessionManager;
		const newSessionResult = await runtime.newSession();
		assert.equal(newSessionResult.cancelled, false);
		const newManager = runtime.session.sessionManager;
		assert.notEqual(newManager, managerBeforeNewSession);
		assert.equal(messageEntries(newManager.getBranch()).length, 0);
		let newSessionContext: Context | undefined;
		faux.setResponses([
			(context) => {
				newSessionContext = context;
				return fauxAssistantMessage("new session complete");
			},
		]);
		await runtime.session.prompt("new session request");
		assert.ok(newSessionContext);
		assert.doesNotMatch(JSON.stringify(newSessionContext.messages), /main-ledger|fork-ledger|tree-ledger/);
		const newSessionFile = newManager.getSessionFile();
		assert.ok(newSessionFile);
		const newBranchBeforeReload = newManager.getBranch().map((entry) => entry.id);
		await runtime.session.reload();
		assert.equal(runtime.session.sessionManager, newManager);
		assert.deepEqual(newManager.getBranch().map((entry) => entry.id), newBranchBeforeReload);
		await runtime.switchSession(mainFile);
		assert.equal(runtime.session.sessionManager.getSessionFile(), mainFile);
	} finally {
		if (previousLedgerLimit === undefined) delete process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
		else process.env.LEDGER_CONTEXT_LEDGER_TOKENS = previousLedgerLimit;
		await runtime.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("stale and repeated compaction events do not move the active window backwards", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(true, [], 64, {
		contextWindow: 32_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
	});
	try {
		faux.setResponses([fauxAssistantMessage("first compaction prefix")]);
		await session.prompt("first compaction prefix request");
		sessionManager.appendMessage({ role: "user", content: `first compaction tail ${"a".repeat(3_000)}`, timestamp: Date.now() });
		await session.compact();
		const firstCompaction = latestCompaction(sessionManager.getBranch());

		sessionManager.appendMessage({ role: "user", content: `second compaction request ${"b".repeat(1_000)}`, timestamp: Date.now() });
		sessionManager.appendMessage(fauxAssistantMessage("second compaction result"));
		await session.compact();
		const secondCompaction = latestCompaction(sessionManager.getBranch());
		assert.notEqual(firstCompaction.id, secondCompaction.id);

		await session.extensionRunner.emit({
			type: "session_compact",
			compactionEntry: firstCompaction,
			fromExtension: true,
			reason: "manual",
			willRetry: false,
		});
		await session.extensionRunner.emit({
			type: "session_compact",
			compactionEntry: secondCompaction,
			fromExtension: true,
			reason: "manual",
			willRetry: false,
		});
		await session.extensionRunner.emit({
			type: "session_compact",
			compactionEntry: secondCompaction,
			fromExtension: true,
			reason: "manual",
			willRetry: false,
		});

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "window remains second" })),
			fauxAssistantMessage("window verification complete"),
		]);
		await session.prompt("verify the active window after event replay");
		const receipt = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint")
			.at(-1);
		assert.ok(receipt);
		assert.equal((receipt.message as { details: { windowId: string } }).details.windowId, (secondCompaction.details as { windowId: string }).windowId);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function largeResultExtension(result: string): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.registerTool({
			name: "large_result",
			label: "Large result",
			description: "Returns a large result for native compaction coverage.",
			parameters: Type.Object({}),
			executionMode: "sequential",
			execute: async () => ({ content: [{ type: "text", text: result }], details: {} }),
		});
	};
}

async function reopenFixture(fixture: Awaited<ReturnType<typeof createFixture>>) {
	const sessionFile = fixture.sessionManager.getSessionFile();
	assert.ok(sessionFile);
	const resourceLoader = new DefaultResourceLoader({
		cwd: fixture.cwd,
		agentDir: fixture.agentDir,
		settingsManager: fixture.settingsManager,
		noExtensions: true,
		extensionFactories: [createLedgerContext({
			settingsReader: () => ({ source: "reopen SettingsManager", compaction: fixture.settingsManager.getCompactionSettings() }),
		})],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.open(sessionFile);
	const { session } = await createAgentSession({
		model: fixture.faux.getModel(),
		modelRuntime: fixture.modelRuntime,
		settingsManager: fixture.settingsManager,
		sessionManager,
		resourceLoader,
		tools: ["checkpoint", "history_read", "history_search"],
	});
	await session.bindExtensions({ mode: "print", onError: collectExtensionError });
	return { session, sessionManager };
}

test("checkpoint and manual compaction use the public SDK seam", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager, settingsManager } = await createFixture(true);
	try {
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("checkpoint", {
					ledger: "Goal: preserve the task across compaction.\nNext: verify the restored request.",
					sourceQuotes: ["Continue the ledger integration task"],
				}),
			),
			fauxAssistantMessage("checkpoint saved"),
		]);
		await session.prompt("Continue the ledger integration task");

		const checkpoint = sessionManager
			.getBranch()
			.find((entry) => entry.type === "custom" && entry.customType === "ledger-context/checkpoint");
		assert.ok(checkpoint);
		assert.equal(checkpoint.type, "custom");
		const checkpointData = checkpoint.data as {
			sourceReferences?: Array<{ matches: Array<{ entryId: string }> }>;
			requestHistoryPosition?: { entryId: string | null };
			sourceWindowId?: string;
		};
		assert.match(JSON.stringify(checkpoint.data), /preserve the task/);
		const userEntryId = messageEntries(sessionManager.getBranch()).find((entry) => entry.message.role === "user")!.id;
		assert.deepEqual(checkpointData.sourceReferences?.[0].matches.map(match => match.entryId), [userEntryId]);
		assert.equal(checkpointData.requestHistoryPosition?.entryId, userEntryId);
		const toolReceipt = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint",
		);
		assert.ok(toolReceipt);
		const toolReceiptMessage = toolReceipt.message as { content: unknown; details?: unknown };
		assert.match(JSON.stringify(toolReceiptMessage.content), /Stored in: the session file/);
		assert.match(JSON.stringify(toolReceiptMessage.content), /now your recovery baseline/);
		assert.equal((toolReceiptMessage.details as { checkpointEntryId: string }).checkpointEntryId, checkpoint.id);
		assert.equal((toolReceiptMessage.details as { windowId: string }).windowId, checkpointData.sourceWindowId);
		assert.equal(faux.state.callCount, 2);
		assert.equal(sessionManager.getBranch().some((entry) => entry.type === "compaction"), false);

		const nativeSettings = settingsManager.getCompactionSettings();
		const lastMessage = messageEntries(sessionManager.getBranch()).at(-1)!.message;
		settingsManager.getCompactionSettings = () => ({ ...nativeSettings, keepRecentTokens: estimateTokens(toolReceipt.message as never) + estimateTokens(lastMessage as never) + 1 });
		await session.compact("keep the task request visible");
		const branch = sessionManager.getBranch();
		const compaction = branch.filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		assert.ok(branch.some((entry) => entry.id === compaction.firstKeptEntryId));
		assert.equal((compaction.details as { schemaVersion: number; kind: string }).schemaVersion, 6);
		assert.equal((compaction.details as { schemaVersion: number; kind: string }).kind, "ledger-context");
		const provenance = compaction.details as {
			checkpointEntryId: string | null;
			previousCheckpointEntryId: string | null;
			snapshotPosition: { entryId: string | null; branchDepth: number };
			lastUserEntryId: string | null;
			lastAssistantEntryId: string | null;
		};
		const lastAssistant = messageEntries(branch).filter((entry) => entry.message.role === "assistant").at(-1);
		assert.ok(lastAssistant);
		assert.equal(provenance.checkpointEntryId, checkpoint.id);
		assert.equal(provenance.previousCheckpointEntryId, null);
		assert.equal(provenance.snapshotPosition.entryId, lastAssistant.id);
		assert.equal(provenance.lastUserEntryId, userEntryId);
		assert.equal(provenance.lastAssistantEntryId, lastAssistant.id);
		assert.match(compaction.summary, /preserve the task across compaction/);
		assert.match(compaction.summary, /Continue the ledger integration task/);
		const pending = laterEvents(compaction.summary);
		assert.equal(pending.fromEntryId, messageEntries(branch).find((entry) => entry.message.role === "assistant" && entry.message.content.some((block) => block.type === "toolCall"))!.id);
		assert.equal(pending.toEntryId, lastAssistant.id);
		assert.equal(faux.state.callCount, 2, "manual compaction must not call the working agent");
		assert.match(readFileSync(sessionManager.getSessionFile()!, "utf8"), /ledger-context\/checkpoint/);
		const assistantEntry = messageEntries(sessionManager.getBranch()).find((entry) => entry.message.role === "assistant" && entry.message.content.some((block) => block.type === "toolCall"));
		assert.ok(assistantEntry);
		const toolCallId = ((assistantEntry.message as { content: unknown }).content as Array<{ type?: string; id?: string }>).find(
			(block) => block.type === "toolCall",
		)?.id;
		assert.ok(toolCallId);

		let resumedRequest = "";
		let resumedContext: Context | undefined;
		faux.appendResponses([
			(context) => {
				resumedContext = context;
				resumedRequest = JSON.stringify(context);
				return fauxAssistantMessage("resumed");
			},
		]);
		await session.prompt("Resume after compaction");
		assert.equal(faux.state.callCount, 3, "the two work requests plus the resumed request must be the only provider calls");
		assert.match(resumedRequest, /# Ledger Context Recovery/);
		assert.match(resumedRequest, /## Checkpoint \(pi:\/\/entry\//);
		assert.match(resumedRequest, /Continue the ledger integration task/);
		assert.match(resumedRequest, /preserve the task across compaction/);
		assert.ok(resumedContext);
		const providerMessages = resumedContext.messages;
		const actualToolCallIndex = providerMessages.findIndex(
			(message) =>
				message.role === "assistant" &&
				message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
		);
		assert.ok(actualToolCallIndex >= 0, "the resumed provider context must contain the original assistant tool call");
		const actualToolResultIndex = providerMessages.findIndex(
			(message, index) => index > actualToolCallIndex && message.role === "toolResult" && message.toolCallId === toolCallId,
		);
		assert.ok(actualToolResultIndex > actualToolCallIndex, "the matching tool result must follow the assistant tool call");
		for (let index = 0; index < providerMessages.length; index++) {
			const message = providerMessages[index];
			if (message.role !== "toolResult") continue;
			const hasPriorCall = providerMessages.slice(0, index).some(
				(prior) =>
					prior.role === "assistant" &&
					prior.content.some((block) => block.type === "toolCall" && block.id === message.toolCallId),
			);
			assert.ok(hasPriorCall, `tool result ${message.toolCallId} must have a prior assistant tool call`);
		}
		assert.match(resumedRequest, /Resume after compaction/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("recovery provenance preserves prior checkpoint and direct recovery IDs", { timeout: TEST_TIMEOUT_MS }, async () => {
	const fixture = await createFixture(true);
	const { root, faux, session, sessionManager } = fixture;
	try {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "provenance-first-ledger" })),
			fauxAssistantMessage("provenance first answer"),
		]);
		await session.prompt("provenance first user request");
		const firstCheckpoint = checkpointEntries(sessionManager.getBranch()).at(-1);
		const firstUser = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "user" && JSON.stringify(entry.message.content).includes("provenance first user request"),
		);
		assert.ok(firstCheckpoint);
		assert.ok(firstUser);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "provenance-second-ledger" })),
			fauxAssistantMessage("provenance second answer"),
		]);
		await session.prompt("provenance second user request");
		const secondCheckpoint = checkpointEntries(sessionManager.getBranch()).at(-1);
		const secondUser = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "user" && JSON.stringify(entry.message.content).includes("provenance second user request"),
		);
		const secondAnswer = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "assistant" && JSON.stringify(entry.message.content).includes("provenance second answer"),
		);
		assert.ok(secondCheckpoint);
		assert.ok(secondUser);
		assert.ok(secondAnswer);
		for (const stopReason of ["length", "error", "aborted"] as const) {
			sessionManager.appendMessage(fauxAssistantMessage(`provenance partial ${stopReason}`, { stopReason }));
		}
		sessionManager.appendMessage(fauxAssistantMessage(fauxToolCall("ordinary_tool", { value: "provenance tool request" }), { stopReason: "toolUse" }));

		await session.compact();
		const compaction = sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		const details = compaction.details as {
			checkpointEntryId: string | null;
			previousCheckpointEntryId: string | null;
			snapshotPosition: { entryId: string | null; branchDepth: number };
			lastUserEntryId: string | null;
			lastAssistantEntryId: string | null;
		};
		assert.equal(details.checkpointEntryId, secondCheckpoint.id);
		assert.equal(details.previousCheckpointEntryId, firstCheckpoint.id);
		assert.ok(details.snapshotPosition.branchDepth > (secondCheckpoint.data as { requestHistoryPosition: { branchDepth: number } }).requestHistoryPosition.branchDepth);
		assert.equal(details.lastUserEntryId, secondUser.id);
		assert.equal(details.lastAssistantEntryId, secondAnswer.id);
		assert.match(compaction.summary, new RegExp(`## Checkpoint \\(pi://entry/${secondCheckpoint.id}\\)`));
		assert.match(compaction.summary, /You MUST rebuild the user's intent from history before your next step/);
		assert.match(compaction.summary, /## Before you continue/);
		assert.match(compaction.summary, /Find other evidence with history_search, read entries or tool exchanges with history_read, and inspect window summaries with history_list_windows\./);
		assert.doesNotMatch(compaction.summary, /## How to use this/);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: firstCheckpoint.id, offset: 0, length: 256 })),
			fauxAssistantMessage("previous checkpoint read"),
		]);
		await session.prompt("read prior checkpoint from provenance");
		const previousRead = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(previousRead);
		assert.equal((previousRead.message as { details: { entryId: string } }).details.entryId, firstCheckpoint.id);
		assert.match(JSON.stringify((previousRead.message as { content: unknown }).content), /provenance-first-ledger/);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: "provenance partial", limit: 10, filter: { includeMaintenance: true } })),
			fauxAssistantMessage("partial provenance search complete"),
		]);
		await session.prompt("check partial provenance statuses");
		const partialSearch = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(partialSearch);
		const partialHits = (partialSearch.message as { details: { items: Array<{ executionStatus: string }> } }).details.items;
		assert.equal(partialHits.length, 3);
		assert.ok(partialHits.every((hit) => hit.executionStatus === "failed"));

		const reopened = await reopenFixture(fixture);
		try {
			let resumedContext: Context | undefined;
			faux.setResponses([(context) => {
				resumedContext = context;
				return fauxAssistantMessage("reopened provenance");
			}]);
			await reopened.session.prompt("resume provenance after reload");
			assert.ok(resumedContext);
			const providerText = JSON.stringify(resumedContext.messages);
			assert.match(providerText, new RegExp(`## Checkpoint \\(pi://entry/${secondCheckpoint.id}\\)`));
		} finally {
			reopened.session.dispose();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("native threshold compacts before the next request in the same run", { timeout: TEST_TIMEOUT_MS }, async () => {
	const toolResults = {
		first: `first-large-tool-result:${"x".repeat(3_400)}`,
		second: `second-large-tool-result:${"x".repeat(3_400)}`,
	};
	const order: string[] = [];
	const observeCompactionExtension = (pi: ExtensionAPI): void => {
		for (const [name, text] of Object.entries({ large_result_first: toolResults.first, large_result_second: toolResults.second })) {
			pi.registerTool({
				name,
				label: name,
				description: "Returns a large result for native threshold coverage.",
				parameters: Type.Object({}),
				executionMode: "parallel",
				execute: async () => ({ content: [{ type: "text", text }], details: {} }),
			});
		}
		pi.on("session_before_compact", (event) => {
			order.push(event.reason);
		});
	};
	// The seeded window ends just below the threshold, inside the default urgent range; a save request there would take the tool call's response.
	const names = ["LEDGER_CONTEXT_REMINDER_TOKENS", "LEDGER_CONTEXT_URGENT_TOKENS"];
	const previous = names.map((name) => process.env[name]);
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "2";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "1";
	// The window holds the recovery summary and Pi's kept tail after the compaction.
	const { root, faux, ledgerFaux, session, sessionManager } = await createFixture(true, [observeCompactionExtension], 1_750, {
		contextWindow: 7_000,
		maxTokens: 100,
		reserveTokens: 3_500,
		extraToolNames: ["large_result_first", "large_result_second"],
	});
	try {
		let resumedContext: Context | undefined;
		const toolCallIds = ["same-run-large-tool-first", "same-run-large-tool-second"];
		ledgerFaux.setResponses([fauxAssistantMessage("native-generated-ledger: Large operations returned; verify evidence before repeating. Skills: none.")]);
		faux.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(
				[
					fauxToolCall("large_result_first", {}, { id: toolCallIds[0] }),
					fauxToolCall("large_result_second", {}, { id: toolCallIds[1] }),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				order.push("provider");
				resumedContext = context;
				return fauxAssistantMessage("same-run complete");
			},
		]);
		let agentStarts = 0;
		session.subscribe((event) => {
			if (event.type === "agent_start") agentStarts++;
		});
		await session.prompt("seed old history");
		await session.prompt("seed recent history");
		await session.prompt("run the large tool in one native run");

		assert.equal(order[0], "threshold");
		assert.equal(order[1], "provider");
		assert.equal(agentStarts, 3, "native compaction must stay within the same agent run");
		assert.equal(faux.state.callCount, 4, "native compaction must resume without an extra agent run");
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
		assert.ok(resumedContext);
		const messages = resumedContext.messages;
		const assistantIndex = messages.findIndex(
			(message) =>
				message.role === "assistant" &&
				toolCallIds.every((id) => message.content.some((block) => block.type === "toolCall" && block.id === id)),
		);
		assert.ok(assistantIndex >= 0, "resumed provider context must contain both assistant tool calls");
		for (const toolCallId of toolCallIds) {
			const resultIndex = messages.findIndex(
				(message, index) => index > assistantIndex && message.role === "toolResult" && message.toolCallId === toolCallId,
			);
			assert.ok(resultIndex > assistantIndex, `the matching tool result must follow ${toolCallId}`);
		}
		assert.match(JSON.stringify(messages), /first-large-tool-result/);
		assert.match(JSON.stringify(messages), /second-large-tool-result/);
		assert.match(JSON.stringify(messages), /# Ledger Context Recovery/);
		assert.match(JSON.stringify(messages), /native-generated-ledger/);
		assert.equal(ledgerFaux.state.callCount, 1);
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
		names.forEach((name, index) => {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		});
	}
});

test("long native run recovers twenty windows and reads its earliest operation", { timeout: 60_000 }, async () => {
	const previousOutputReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
	process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "256";
	const operationIds = Array.from({ length: 40 }, (_value, index) => `long-operation-${String(index + 1).padStart(2, "0")}`);
	const executedOperations = new Map<string, number>();
	const operationTool: ToolDefinition = {
		name: "long_operation",
		label: "Long operation",
		description: "Execute one planned long-run operation exactly once and return its durable operation ID.",
		promptSnippet: "execute one planned long-run operation",
		promptGuidelines: ["Preserve each operation ID and verify the returned result before continuing."],
		parameters: Type.Object({ operationId: Type.String({ minLength: 1 }) }),
		executionMode: "parallel",
		execute: async (_toolCallId, params) => {
			const operationId = (params as { operationId: string }).operationId;
			const count = (executedOperations.get(operationId) ?? 0) + 1;
			executedOperations.set(operationId, count);
			return {
				content: [{ type: "text", text: `long-operation-result:${operationId}:${"x".repeat(3_400)}` }],
				details: { operationId, count },
			};
		},
	};
	const fixture = await createFixture(true, [], 1_750, {
		contextWindow: 8_000,
		maxTokens: 128,
		reserveTokens: 4_500,
		compactionEnabled: true,
		extraToolNames: ["long_operation"],
		customTools: [operationTool],
	});
	const { root, faux, session, sessionManager } = fixture;
	const providerContexts: Context[] = [];
	const compactionReasons: string[] = [];
	let agentStarts = 0;
	let firstCompactionResolve = () => {};
	const firstCompactionStarted = new Promise<void>((resolve) => {
		firstCompactionResolve = resolve;
	});
	let firstCompactionObserved = false;
	let steeringPromise: Promise<unknown> | undefined;
	let historySearchContext: Context | undefined;
	let historyReadContext: Context | undefined;
	let finalContext: Context | undefined;
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "agent_start") agentStarts++;
		if (event.type === "compaction_start") {
			compactionReasons.push(`${event.reason}:${executedOperations.size}`);
			if (!firstCompactionObserved) {
				firstCompactionObserved = true;
				steeringPromise = session.steer("long-run user correction");
				firstCompactionResolve();
			}
		}
	});
	const wrapResponse = (response: (context: Context) => ReturnType<typeof fauxAssistantMessage>): ((context: Context) => ReturnType<typeof fauxAssistantMessage>) => {
		return (context) => {
			providerContexts.push(context);
			const model = session.model;
			assert.ok(model);
			const transcriptTokens = convertToLlm(context.messages).reduce((total, message) => total + estimateTokens(message), 0);
			assert.ok(transcriptTokens + 256 <= model.contextWindow, "the full provider transcript and output reserve must fit");
			assert.ok(getCurrentSystemPrompt(context.messages).length > 0);
			assert.ok(getCurrentTools(context.messages).some((tool) => tool.name === "checkpoint"));
			return response(context);
		};
	};
	try {
		const responses: Array<(context: Context) => ReturnType<typeof fauxAssistantMessage>> = [
			wrapResponse(() => fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "long-run ledger: execute and verify every planned operation", sourceQuotes: ["run the 40 operation ledger recovery task"] }), { stopReason: "toolUse" })),
			...Array.from({ length: operationIds.length / 2 }, (_value, index) =>
				wrapResponse(() =>
					fauxAssistantMessage(
						[
							fauxToolCall("long_operation", { operationId: operationIds[index * 2] }, { id: `call-${operationIds[index * 2]}` }),
							fauxToolCall("long_operation", { operationId: operationIds[index * 2 + 1] }, { id: `call-${operationIds[index * 2 + 1]}` }),
						],
						{ stopReason: "toolUse" },
					),
				),
			),
			wrapResponse(() => fauxAssistantMessage(fauxToolCall("history_search", { query: "long-operation-result:long-operation-01", limit: 5, filter: { kinds: ["tool_call","tool_result"] } }), { stopReason: "toolUse" })),
			wrapResponse((context) => {
				historySearchContext = context;
				const searchResult = sessionManager.getBranch().find(
					(entry): entry is Extract<SessionEntry, { type: "message" }> =>
						entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "history_search",
				);
				assert.ok(searchResult);
				const searchDetails = (searchResult.message as { details?: unknown }).details as { items?: Array<{ entryId?: string; snippet?: string }> } | undefined;
				const hit = searchDetails?.items?.find((candidate) => candidate.snippet?.includes("long-operation-result:long-operation-01"));
				assert.ok(hit?.entryId);
				return fauxAssistantMessage(
					fauxToolCall("history_read", { entryId: hit.entryId, offset: 0, length: 512 }, { id: "long-history-read" }),
					{ stopReason: "toolUse" },
				);
			}),
			wrapResponse((context) => {
				historyReadContext = context;
				finalContext = context;
				return fauxAssistantMessage("long-run history recovery complete");
			}),
		];
		faux.setResponses(responses);
		const runPromise = session.prompt("run the 40 operation ledger recovery task");
		await firstCompactionStarted;
		await steeringPromise;
		await runPromise;

		assert.equal(agentStarts, 1);
		assert.ok(compactionReasons.length >= 20, `expected at least 20 native compactions, got ${compactionReasons.length}`);
		assert.ok(compactionReasons.every((reason) => reason.startsWith("threshold:") || reason.startsWith("overflow:")));
		assert.equal(executedOperations.size, operationIds.length);
		assert.ok([...executedOperations.values()].every((count) => count === 1));
		// 1 checkpoint + 20 operation batches + history search/read + final response; maintenance after a compaction requests no save.
		assert.equal(faux.state.callCount, operationIds.length / 2 + 4);
		assert.equal(providerContexts.length, faux.state.callCount);
		assert.ok(providerContexts.every((context) => !/Call the checkpoint tool/.test(JSON.stringify(context.messages))), "each batch crosses the native threshold, and the compaction it triggers fulfils any checkpoint request");
		assert.equal(faux.getPendingResponseCount(), 0);
		assert.equal(session.getLastAssistantText(), "long-run history recovery complete");
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, compactionReasons.length);
		const compactions = sessionManager.getBranch().filter(
			(entry): entry is Extract<SessionEntry, { type: "compaction" }> => entry.type === "compaction",
		);
		assert.ok(compactions.length >= 20);
		assert.ok(compactions.every((entry) => entry.fromHook === true && (entry.details as { kind?: string }).kind === "ledger-context"));
		assert.equal(new Set(compactions.map((entry) => (entry.details as { windowId: string }).windowId)).size, compactions.length);
		const correctionEntries = messageEntries(sessionManager.getBranch()).filter(
			(entry) => entry.message.role === "user" && JSON.stringify(entry.message).includes("long-run user correction"),
		);
		assert.equal(correctionEntries.length, 1);
		const hasDirectCorrection = (message: Context["messages"][number]): boolean =>
			message.role === "user" &&
			Array.isArray(message.content) &&
			message.content.some((block) => block.type === "text" && block.text.startsWith("long-run user correction"));
		const correctionContexts = providerContexts.filter((context) => context.messages.some(hasDirectCorrection));
		assert.ok(correctionContexts.length >= 1);
		const correctionContext = correctionContexts[0];
		assert.equal(correctionContext.messages.filter(hasDirectCorrection).length, 1);
		const correctionIndex = correctionContext.messages.findIndex(hasDirectCorrection);
		const correctionToolResultIndex = correctionContext.messages.findIndex(
			(message, index) => index < correctionIndex && message.role === "toolResult",
		);
		assert.ok(correctionToolResultIndex >= 0);
		assert.ok(correctionIndex > correctionToolResultIndex);
		const historySearch = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search",
		);
		assert.ok(historySearch);
		assert.match(toolResultText(historySearch), /long-operation-result:long-operation-01/);
		const historyRead = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read",
		);
		assert.ok(historyRead);
		assert.match(toolResultText(historyRead), /long-operation-result:long-operation-01/);
		assert.ok(historySearchContext);
		assert.ok(historyReadContext);
		assert.ok(finalContext);
		assert.match(JSON.stringify(finalContext.messages), /run the 40 operation ledger recovery task/);
		assert.match(JSON.stringify(finalContext.messages), /long-run ledger: execute and verify every planned operation/);
		assert.match(JSON.stringify(finalContext.messages), /long-operation-result:long-operation-01/);
		for (const context of providerContexts) {
			for (let index = 0; index < context.messages.length; index++) {
				const message = context.messages[index];
				if (message.role === "toolResult") {
					const hasPriorCall = context.messages.slice(0, index).some(
						(prior) =>
							prior.role === "assistant" &&
							prior.content.some((block) => block.type === "toolCall" && block.id === message.toolCallId),
					);
					assert.ok(hasPriorCall, `tool result ${message.toolCallId} lacks its prior assistant call`);
				}
				if (message.role !== "assistant") continue;
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					const resultIndex = context.messages.findIndex(
						(candidate, candidateIndex) =>
							candidateIndex > index &&
							candidate.role === "toolResult" &&
							candidate.toolCallId === block.id &&
							candidate.toolName === block.name,
					);
					assert.ok(resultIndex > index, `assistant tool call ${block.id} lacks its later matching result`);
				}
			}
		}
		assert.equal(session.isStreaming, false);
	} finally {
		unsubscribe();
		rmSync(root, { recursive: true, force: true });
		if (previousOutputReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
		else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = previousOutputReserve;
	}
});

const noopTool = (pi: ExtensionAPI): void => {
	pi.registerTool({
		name: "noop",
		label: "Noop",
		description: "Returns a small result so the run can continue.",
		parameters: Type.Object({}),
		executionMode: "sequential",
		execute: async () => ({ content: [{ type: "text", text: "noop-result" }], details: {} }),
	});
};

test("tool-batch reminders survive forced system prompts and reach every provider", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousSoft = process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
	const previousUrgent = process.env.LEDGER_CONTEXT_URGENT_TOKENS;
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "7000";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "6000";
	const noopExtension = (pi: ExtensionAPI): void => {
		pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\nFORCED_PROMPT_SENTINEL` }));
		noopTool(pi);
	};
	const { root, faux, session } = await createFixture(false, [noopExtension], 2_000, {
		contextWindow: 8_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
		extraToolNames: ["noop"],
	});
	try {
		let resumedContext: Context | undefined;
		const toolCallId = "same-run-reminder-noop";
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("noop", {}, { id: toolCallId }), { stopReason: "toolUse" }),
			(context) => {
				resumedContext = context;
				return fauxAssistantMessage("same-run reminder received");
			},
		]);
		let agentStarts = 0;
		session.subscribe((event) => {
			if (event.type === "agent_start") agentStarts++;
		});
		await session.prompt(`run the noop tool and continue ${"w".repeat(4_000)}`);

		assert.equal(agentStarts, 1);
		assert.equal(faux.state.callCount, 2);
		assert.ok(resumedContext);
		const messages = resumedContext.messages;
		const assistantIndex = messages.findIndex(
			(message) =>
				message.role === "assistant" &&
				message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
		);
		const resultIndex = messages.findIndex(
			(message, index) => index > assistantIndex && message.role === "toolResult" && message.toolCallId === toolCallId,
		);
		const reminderIndex = messages.findIndex(
			(message, index) =>
				index > resultIndex &&
				message.role === "user" &&
				JSON.stringify(message.content).includes("Call the checkpoint tool"),
		);
		assert.ok(assistantIndex >= 0);
		assert.ok(resultIndex > assistantIndex);
		assert.ok(reminderIndex > resultIndex, "the reminder must follow the complete tool batch");
		assert.match(getCurrentSystemPrompt(messages), /FORCED_PROMPT_SENTINEL/);
		for (const native of [true, false]) {
			const model = { ...faux.getModel(), id: "inspection-only", provider: "openai", baseUrl: "http://127.0.0.1:1", reasoning: true,
				compat: { supportsDeveloperRole: true, supportsMidConvoSystemMessages: native } };
			const context = normalizeContext(resumedContext);
			let payload: any;
			const options = { apiKey: "inspection-only", maxTokens: 64, onPayload: (value: unknown) => { payload = value; throw new Error("payload captured before network"); } };
			for (const run of [
				() => streamResponses({ ...model, api: "openai-responses" }, context, options),
				() => streamCompletions({ ...model, api: "openai-completions" }, context, options),
				() => streamAnthropic({ ...model, provider: "anthropic", api: "anthropic-messages" }, context, options),
			]) {
				payload = undefined;
				const result = await run().result();
				assert.match(result.errorMessage ?? "", /payload captured before network/);
				assert.ok(payload);
				const instructionMessages = (payload.input ?? payload.messages).filter((message: any) => message.role === "system" || message.role === "developer");
				const instructions = JSON.stringify([payload.system, ...instructionMessages]);
				assert.match(instructions, /FORCED_PROMPT_SENTINEL/);
				assert.doesNotMatch(instructions, /Call the checkpoint tool/);
				assert.ok((payload.input ?? payload.messages).some((message: any) => message.role === "user" && JSON.stringify(message.content).includes("Call the checkpoint tool")));
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousSoft === undefined) delete process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
		else process.env.LEDGER_CONTEXT_REMINDER_TOKENS = previousSoft;
		if (previousUrgent === undefined) delete process.env.LEDGER_CONTEXT_URGENT_TOKENS;
		else process.env.LEDGER_CONTEXT_URGENT_TOKENS = previousUrgent;
	}
});

test("save requests under pressure wait for half an interval of new work after a checkpoint and carry the current pressure", { timeout: TEST_TIMEOUT_MS }, async () => {
	const names = ["LEDGER_CONTEXT_REMINDER_TOKENS", "LEDGER_CONTEXT_URGENT_TOKENS"];
	const previous = names.map((name) => process.env[name]);
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "1000000";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "1";
	const { root, faux, session, sessionManager } = await createFixture(true, [noopTool], 2_000, {
		contextWindow: 8_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false, extraToolNames: ["noop", "get_context_remaining"],
	});
	const saveRequests = (context: Context) =>
		context.messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes("Call the checkpoint tool")).length;
	const notices = () => sessionManager.getBranch().filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
		entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
	try {
		const seen: number[] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
			(context) => {
				seen.push(saveRequests(context));
				// The save itself moves the context into the urgent range.
				process.env.LEDGER_CONTEXT_URGENT_TOKENS = "999999";
				return fauxAssistantMessage([{ type: "text", text: "Saving first." }, fauxToolCall("checkpoint", { ledger: "fresh state" })], { stopReason: "toolUse" });
			},
			(context) => {
				seen.push(saveRequests(context));
				return fauxAssistantMessage(fauxToolCall("get_context_remaining", {}), { stopReason: "toolUse" });
			},
			(context) => {
				seen.push(saveRequests(context));
				return fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" });
			},
			(context) => {
				seen.push(saveRequests(context));
				return fauxAssistantMessage("done");
			},
		]);
		// The 7200-token boundary gives a 1200-token interval; under pressure, a request needs 600 tokens of new work.
		await session.prompt(`work, save, and continue ${"w".repeat(3_000)}`);
		assert.deepEqual(seen, [1, 1, 1, 1], "a little ordinary work after the checkpoint brings no save request under urgent pressure");
		assert.deepEqual(notices().map((entry) => (entry.details as { pressure: string }).pressure), ["filling"]);
		const remaining = messageEntries(sessionManager.getBranch()).find(({ message }) => message.role === "toolResult" && message.toolName === "get_context_remaining");
		assert.equal((remaining?.message as { details?: { newWorkTokens?: number } }).details?.newWorkTokens, 0);

		sessionManager.appendMessage({ role: "user", content: "x".repeat(3_200), timestamp: Date.now() });
		faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("save declined")]);
		await session.prompt("continue");
		const latest = notices().at(-1)!.details as { sequence: number; pressure: string; newWorkTokens: number };
		assert.deepEqual([notices().length, latest.sequence, latest.pressure], [2, 0, "urgent"]);
		assert.ok(latest.newWorkTokens >= 600);
		assert.equal(faux.getPendingResponseCount(), 0, "the urgent request at run end gets one save turn");
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
		names.forEach((name, index) => {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		});
	}
});

test("maintenance reminders stay out of checkpoint and delta sources while preserving snapshot boundaries", async (t) => {
	const ordinaryWork = (pi: ExtensionAPI) => pi.registerTool({ name: "ordinary_work", label: "Work", description: "Produce ordinary evidence.", parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ordinary evidence ".repeat(2000) }], details: {} }) });
	const fixture = await createFixture(false, [ordinaryWork], 1, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false, extraToolNames: ["ordinary_work"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const task = "Preserve the original task constraint.";
	let reminderId = "", reminderContent = "", quote = "", snapshotTip: string | null = null;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("ordinary_work", {}), { stopReason: "toolUse" }),
		(context) => {
			const reminder = manager.getBranch().find(entry => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
			assert.ok(reminder?.type === "custom_message");
			reminderId = reminder.id;
			reminderContent = String(reminder.content);
			quote = reminderContent.split("\n")[0];
			snapshotTip = manager.getLeafId();
			assert.equal(snapshotTip, reminderId, "the maintenance entry may be the real request boundary");
			assert.ok(context.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(quote)));
			assert.match(reminderContent, /Leave the notice itself out of the ledger and sourceQuotes/);
			return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Keep the original task constraint. Ordinary work completed.", sourceQuotes: [quote, task] }));
		},
		(context) => {
			assert.ok(context.messages.some(message => message.role === "user" && Array.isArray(message.content) && message.content.some(block => block.type === "text" && block.text === reminderContent)), "saving preserves the historical reminder");
			return fauxAssistantMessage("saved and continued");
		},
	]);
	await session.prompt(task);
	const checkpoint = checkpointEntries(manager.getBranch()).at(-1)!;
	const data = checkpoint.data as { requestHistoryPosition: { entryId: string | null }; sourceReferences: Array<{ matchCount: number; matches: Array<{ entryId: string }> }> };
	assert.equal(data.requestHistoryPosition.entryId, snapshotTip);
	assert.deepEqual(data.sourceReferences.map(reference => reference.matchCount), [0, 1]);
	assert.ok(data.sourceReferences.every(reference => reference.matches.every(match => match.entryId !== reminderId)));
	ledgerFaux.setResponses([fauxAssistantMessage(`Ordinary work remains complete.\n<source-references>${JSON.stringify([{ entryId: reminderId }])}</source-references>`)]);
	await session.compact();
	const delta = generatedDelta(latestCompaction(manager.getBranch()));
	assert.equal(delta.sourceReferences[0].matchCount, 0);
	assert.deepEqual(delta.sourceReferences[0].matches, []);
});

test("checkpoint requests are bounded per origin, scoped to their window, and estimate unknown usage", { timeout: TEST_TIMEOUT_MS }, async () => {
	// A 9000-token boundary with the default 2000-token soft lead time gives a 2333-token interval.
	const fixture = await createFixture(true, [], 2_000, { contextWindow: 10_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	const { root, faux, session, sessionManager } = fixture;
	let usedTokens: number | null = 4000;
	session.getContextUsage = () => ({ tokens: usedTokens, contextWindow: 10000, percent: usedTokens === null ? null : usedTokens / 100 });
	const notices = (entries = sessionManager.getBranch()) => entries.filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
		entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
	const contexts: Context[] = [];
	const toolRun = async (session: AgentSession, prompt: string) => {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: "work" }), { stopReason: "toolUse" }),
			(context) => { contexts.push(context); return fauxAssistantMessage("continued without saving"); },
		]);
		await session.prompt(prompt);
	};
	try {
		await toolRun(session, `first work ${"a".repeat(10_000)}`);
		await toolRun(session, "too little new work for a repeat");
		await toolRun(session, `repeat-worthy work ${"b".repeat(3_000)}`);
		usedTokens = 8500;
		await toolRun(session, "urgent pressure");
		await toolRun(session, `more work under urgent pressure ${"c".repeat(10_000)}`);
		const first = notices();
		assert.deepEqual(first.map((entry) => [(entry.details as { sequence: number }).sequence, (entry.details as { pressure: string }).pressure]),
			[[0, "none"], [1, "none"], [2, "urgent"]], "a request is repeated once after more work and once when urgent pressure begins");
		assert.equal(new Set(first.map((entry) => (entry.details as { windowId: string }).windowId)).size, 1);
		// The guidelines, the scope line and the context line keep a request short.
		assert.ok(first.every((entry) => typeof entry.content === "string" && textTokenEstimate(entry.content) <= 288));
		assert.match(String(first[0].content), /\nContext: 4000 of 10000 tokens \(40%\); \d+ until the compaction boundary\.\n/);
		assert.match(String(first[2].content), /nearly full/);
		assert.ok(contexts.some((context) => JSON.stringify(context.messages).includes(String(first[1].content).split("\n")[0])));

		await session.compact();
		usedTokens = null;
		await toolRun(session, `unknown usage after compaction ${"u".repeat(40_000)}`);
		const latest = notices().at(-1)!;
		const details = latest.details as { windowId: string; sequence: number; pressure: string; usageKind: string; usedTokens: number; contextWindow: number };
		assert.notEqual(details.windowId, (first[0].details as { windowId: string }).windowId);
		assert.deepEqual([details.sequence, details.pressure, details.usageKind], [0, "urgent", "projected-content-estimate"]);
		assert.ok(details.usedTokens > details.contextWindow);

		const reopened = await reopenFixture(fixture);
		try {
			const count = notices().length;
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_read", { entryId: latest.id, offset: 0, length: 1 }), { stopReason: "toolUse" }),
				fauxAssistantMessage("reopened window remains deduplicated"),
			]);
			await reopened.session.prompt("check the restored request state with a tool turn");
			assert.equal(notices(reopened.sessionManager.getBranch()).length, count);
		} finally {
			reopened.session.dispose();
		}
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("malformed persisted reminder details do not count as earlier requests", { timeout: TEST_TIMEOUT_MS }, async () => {
	const fixture = await createFixture(true, [], 2_000, { contextWindow: 8_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		const { faux, session, sessionManager } = fixture;
		faux.setResponses([fauxAssistantMessage("seeded")]);
		await session.prompt("seed the session");
		// A record for the current origin whose only invalid field is its sequence.
		sessionManager.appendCustomMessageEntry(REMINDER_MESSAGE_TYPE, "malformed reminder", false, {
			schemaVersion: 6, windowId: `window:${sessionManager.getSessionId()}:initial`, originEntryId: null, checkpointEntryId: null,
			sequence: "0", pressure: "none", newWorkTokens: 0, intervalTokens: 1866, fromEntryId: "seed", toEntryId: "seed", contextWindow: 8000,
			usedTokens: 0, usageKind: "pi-context-usage", effectiveBoundaryTokens: 7200, nativeBoundaryMode: "disabled", configSource: "test",
		});
		const reopened = await reopenFixture(fixture);
		try {
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_search", { query: "work" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("request delivered"),
			]);
			await reopened.session.prompt(`ordinary work ${"w".repeat(12_000)}`);
			const reminders = reopened.sessionManager.getBranch().filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
				entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
			assert.equal(reminders.length, 2);
			assert.equal((reminders[1].details as { sequence: number }).sequence, 0);
			assert.match(String(reminders[1].content), /^Ledger Context reminder: /);
		} finally {
			reopened.session.dispose();
		}
	} finally {
		fixture.session.dispose();
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

/** Runs one prompt whose tool batch lets a due checkpoint request reach the next model response. */
async function toolBatchPrompt(session: AgentSession, faux: ReturnType<typeof fauxProvider>, prompt: string, final = "ok"): Promise<void> {
	faux.setResponses([fauxAssistantMessage(fauxToolCall("history_search", { query: "work" }), { stopReason: "toolUse" }), fauxAssistantMessage(final)]);
	await session.prompt(prompt);
}

function reminderEntries(entries: SessionEntry[]): Array<Extract<SessionEntry, { type: "custom_message" }>> {
	return entries.filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
}

test("new work counts ordinary work while excluding maintenance entries", { timeout: TEST_TIMEOUT_MS }, async () => {
	// A 14400-token boundary with a 3200-token soft lead time gives a 3733-token interval.
	const { root, faux, session, sessionManager } = await createFixture(true, [], 2_000, { contextWindow: 16_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "volume checkpoint" })), fauxAssistantMessage("volume checkpoint completed")]);
		await session.prompt("save the volume checkpoint");
		const checkpoint = checkpointEntries(sessionManager.getBranch()).at(-1);
		assert.ok(checkpoint);
		const ordinaryCallId = "ordinary-volume-call";
		const mixedAssistantId = sessionManager.appendMessage(fauxAssistantMessage([
			fauxThinking("ordinary mixed reasoning " + "r".repeat(8_000)),
			fauxToolCall("ordinary_tool", { value: "ordinary volume" }, { id: ordinaryCallId }),
			fauxToolCall("history_read", { entryId: checkpoint.id }, { id: "maintenance-volume-call" }),
		]));
		sessionManager.appendMessage({ role: "toolResult", toolCallId: ordinaryCallId, toolName: "ordinary_tool",
			content: [{ type: "text", text: `ordinary-volume-result:${"o".repeat(8_000)}` }], isError: false, timestamp: Date.now() });
		const maintenanceResultId = sessionManager.appendMessage({ role: "toolResult", toolCallId: "maintenance-volume-call", toolName: "history_read",
			content: [{ type: "text", text: `maintenance-result:${"m".repeat(20_000)}` }], isError: false, timestamp: Date.now() });
		const maintenanceAssistantId = sessionManager.appendMessage(fauxAssistantMessage([
			fauxThinking("maintenance-only reasoning " + "m".repeat(20_000)),
			fauxToolCall("history_read", { entryId: checkpoint.id }, { id: "maintenance-only-call" }),
		]));
		for (const name of ["history_read", "history_list_items", "history_list_windows", "get_context_remaining"]) {
			if (name !== "history_read") sessionManager.appendMessage(fauxAssistantMessage(fauxToolCall(name, {}, { id: `maintenance-${name}` })));
			sessionManager.appendMessage({ role: "toolResult", toolCallId: name === "history_read" ? "maintenance-only-call" : `maintenance-${name}`, toolName: name,
				content: [{ type: "text", text: "m".repeat(4_000) }], isError: false, timestamp: Date.now() });
		}
		sessionManager.appendCustomEntry("test/non-context-volume-metadata", { ignored: true });
		await toolBatchPrompt(session, faux, "cross the ordinary volume boundary");
		const reminders = reminderEntries(sessionManager.getBranch());
		assert.equal(reminders.length, 1);
		const details = reminders[0].details as { newWorkTokens: number; fromEntryId: string; toEntryId: string };
		assert.ok(details.newWorkTokens >= 4_000 && details.newWorkTokens < 4_500, `ordinary work only: ${details.newWorkTokens}`);
		const index = (id: string) => sessionManager.getBranch().findIndex((entry) => entry.id === id);
		assert.ok(index(details.fromEntryId) >= 0 && index(details.fromEntryId) <= index(mixedAssistantId));
		assert.ok(![maintenanceResultId, maintenanceAssistantId].includes(details.toEntryId));
		assert.match(String(reminders[0].content), /^Ledger Context reminder: \d+ tokens of new work since your last checkpoint[,.]/);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("new work counts extension messages and context-visible shell executions", { timeout: TEST_TIMEOUT_MS }, async () => {
	// A 14400-token boundary with a 3200-token soft lead time gives a 3733-token interval.
	const { root, faux, session, sessionManager } = await createFixture(true, [], 2_000, { contextWindow: 16_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "volume checkpoint" })), fauxAssistantMessage("volume checkpoint completed")]);
		await session.prompt("save the volume checkpoint");
		sessionManager.appendCustomMessageEntry("fixture-result", "s".repeat(8_000), false);
		const bash = { role: "bashExecution" as const, command: "cat log", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now() };
		sessionManager.appendMessage({ ...bash, output: "b".repeat(8_000) });
		sessionManager.appendMessage({ ...bash, output: "x".repeat(40_000), excludeFromContext: true });
		await toolBatchPrompt(session, faux, "cross the volume boundary");
		const reminders = reminderEntries(sessionManager.getBranch());
		assert.equal(reminders.length, 1);
		const { newWorkTokens } = reminders[0].details as { newWorkTokens: number };
		assert.ok(newWorkTokens >= 4_000 && newWorkTokens < 4_500, `visible work only: ${newWorkTokens}`);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("new work measures context-edited entries as the model sees them", { timeout: TEST_TIMEOUT_MS }, async () => {
	// A 14400-token boundary with a 3200-token soft lead time gives a 3733-token interval; each original alone exceeds it.
	const { root, faux, session, sessionManager } = await createFixture(true, [], 2_000, { contextWindow: 16_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "volume checkpoint" })), fauxAssistantMessage("volume checkpoint completed")]);
		await session.prompt("save the volume checkpoint");
		const omitted = sessionManager.appendCustomMessageEntry("fixture-message", "o".repeat(20_000), false);
		sessionManager.appendContextEdit(omitted, null);
		const replaced = sessionManager.appendCustomMessageEntry("fixture-message", "r".repeat(20_000), false);
		sessionManager.appendContextEdit(replaced, { content: "short replacement summary" });
		await toolBatchPrompt(session, faux, "stay below the volume boundary");
		assert.equal(reminderEntries(sessionManager.getBranch()).length, 0);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("request intervals split each window into three to five parts and restart at each checkpoint", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(true, [], 2_000, { contextWindow: 20_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	const notices = () => reminderEntries(sessionManager.getBranch()).map((entry) => entry.details as { sequence: number; intervalTokens: number; checkpointEntryId: string });
	/** Appends ordinary work so that the work since the latest checkpoint request reaches `tokens` before the next prompt. */
	const fillTo = (tokens: number) => {
		const entries = sessionManager.getBranch();
		const origin = (checkpointEntries(entries).at(-1)!.data as { requestHistoryPosition: { entryId: string } }).requestHistoryPosition.entryId;
		let used = 0;
		for (const { message } of messageEntries(entries.slice(entries.findIndex((entry) => entry.id === origin) + 1))) {
			if (message.role === "user") used += estimateTokens(message);
			if (message.role === "assistant") {
				const content = message.content.filter((block) => block.type === "text");
				if (content.length > 0) used += estimateTokens({ ...message, content });
			}
		}
		const message = { role: "user" as const, content: "x".repeat((tokens - used) * 4), timestamp: Date.now() };
		assert.equal(estimateTokens(message), tokens - used);
		sessionManager.appendMessage(message);
	};
	const save = async (ledger: string) => {
		faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger })), fauxAssistantMessage("saved")]);
		await session.prompt("save");
	};
	// Each tick adds one token of prompt before the tool batch and one of answer after it.
	const tick = () => toolBatchPrompt(session, faux, "tick");
	try {
		// 20000 window: boundary 18000, soft lead time 4000, three 4666-token intervals.
		await save("first origin");
		fillTo(4_664);
		await tick();
		assert.equal(notices().length, 0);
		await tick();
		assert.deepEqual(notices().map((notice) => [notice.sequence, notice.intervalTokens]), [[0, 4_666]], "one interval of new work brings a request");
		fillTo(5_831);
		await tick();
		assert.equal(notices().length, 1, "a repeat needs a quarter interval more work");
		await tick();
		assert.equal(notices().at(-1)!.sequence, 1);
		fillTo(7_000);
		await tick();
		await session.reload();
		await tick();
		assert.equal(notices().length, 2, "without urgent pressure an unanswered request is repeated once, also after reload");
		await save("second origin");
		fillTo(4_664);
		await tick();
		await tick();
		assert.deepEqual(notices().slice(2).map((notice) => notice.sequence), [0], "a checkpoint starts a new origin");
		assert.equal(notices()[2].checkpointEntryId, checkpointEntries(sessionManager.getBranch()).at(-1)!.id);
		// 272000 window: boundary 255616, soft lead time 32768, four 55712-token intervals.
		// 1000000 window: boundary 983616, soft lead time 32768, five 190169-token intervals.
		for (const [contextWindow, interval] of [[272_000, 55_712], [1_000_000, 190_169]]) {
			await session.setModel({ ...faux.getModel(), contextWindow });
			await save(`origin for ${contextWindow}`);
			const before = notices().length;
			fillTo(interval - 2);
			await tick();
			assert.equal(notices().length, before);
			await tick();
			assert.deepEqual(notices().slice(before).map((notice) => notice.intervalTokens), [interval]);
		}
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a first request at run end waits for the next tool batch instead of joining the next prompt", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(true, [], 2_000, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		faux.setResponses([fauxAssistantMessage("Evidence: " + "v".repeat(40_000))]);
		await session.prompt("Produce substantial evidence.");
		assert.equal(reminderEntries(sessionManager.getBranch()).length, 0);
		await session.reload();
		const contexts: Context[] = [];
		faux.setResponses([
			(context) => { contexts.push(context); return fauxAssistantMessage(fauxToolCall("history_search", { query: "Evidence" }), { stopReason: "toolUse" }); },
			// A quarter interval of further work makes the unanswered request due again when the run ends.
			(context) => { contexts.push(context); return fauxAssistantMessage("Continued: " + "c".repeat(8_000)); },
			fauxAssistantMessage("save declined"),
		]);
		await session.prompt("Continue after the evidence.");
		assert.doesNotMatch(JSON.stringify(contexts[0].messages), /Call the checkpoint tool/);
		assert.match(JSON.stringify(contexts[1].messages), /Call the checkpoint tool/);
		const reminders = reminderEntries(sessionManager.getBranch());
		assert.deepEqual(reminders.map((entry) => (entry.details as { sequence: number }).sequence), [0, 1]);
		const afterRepeat = sessionManager.getBranch().slice(sessionManager.getBranch().indexOf(reminders[1]) + 1);
		assert.deepEqual(messageEntries(afterRepeat).map((entry) => entry.message.role), ["assistant"], "a repeated request at run end gets one more model turn");
		assert.equal(faux.getPendingResponseCount(), 0);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("urgent pressure repeats an unanswered request without further ordinary work", { timeout: TEST_TIMEOUT_MS }, async () => {
	// A 9000-token boundary with the default 2000-token soft lead time gives a 2333-token interval.
	const { root, faux, session, sessionManager } = await createFixture(false, [], 2_000, { contextWindow: 10_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	let usedTokens = 7500;
	session.getContextUsage = () => ({ tokens: usedTokens, contextWindow: 10000, percent: usedTokens / 100 });
	let lastContext: Context | undefined;
	try {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: "work" }), { stopReason: "toolUse" }),
			() => { usedTokens = 8500; return fauxAssistantMessage(fauxToolCall("history_read", { entryId: "missing" }), { stopReason: "toolUse" }); },
			(context) => { lastContext = context; return fauxAssistantMessage("continued without saving"); },
		]);
		await session.prompt(`work under pressure ${"w".repeat(10_000)}`);
		const notices = reminderEntries(sessionManager.getBranch()).map((entry) => entry.details as { sequence: number; pressure: string; newWorkTokens: number });
		assert.deepEqual(notices.map((notice) => [notice.sequence, notice.pressure]), [[0, "filling"], [1, "urgent"]]);
		assert.equal(notices[1].newWorkTokens, notices[0].newWorkTokens, "maintenance-only turns reached urgent pressure");
		assert.match(JSON.stringify(lastContext?.messages), /Ledger Context reminder \(repeating pi:/, "the repeat follows the maintenance turn that reached urgent pressure");
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a request queued behind user steering is not queued again", { timeout: TEST_TIMEOUT_MS }, async () => {
	let steer = async () => {};
	const steeringTool = (pi: ExtensionAPI) => pi.registerTool({ name: "steering_work", label: "Steering work", description: "Queues user steering while it runs.",
		parameters: Type.Object({}), execute: async () => { await steer(); return { content: [{ type: "text" as const, text: "steering work done" }], details: {} }; } });
	const { root, faux, session, sessionManager } = await createFixture(false, [steeringTool], 2_000, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false, extraToolNames: ["steering_work"] });
	steer = async () => { await session.steer("user direction"); };
	try {
		const contexts: Context[] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("steering_work", {}), { stopReason: "toolUse" }),
			(context) => { contexts.push(context); steer = async () => {}; return fauxAssistantMessage(fauxToolCall("steering_work", {}), { stopReason: "toolUse" }); },
			(context) => { contexts.push(context); return fauxAssistantMessage("done"); },
		]);
		await session.prompt(`substantial work ${"w".repeat(40_000)}`);
		assert.match(JSON.stringify(contexts[0].messages), /user direction/);
		assert.doesNotMatch(JSON.stringify(contexts[0].messages), /Call the checkpoint tool/, "the request waits behind the user's steering");
		assert.match(JSON.stringify(contexts[1].messages), /Call the checkpoint tool/);
		assert.equal(reminderEntries(sessionManager.getBranch()).length, 1);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a forked session keeps the requests it inherits", { timeout: TEST_TIMEOUT_MS }, async () => {
	const fixture = await createFixture(true, [], 2_000, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		await toolBatchPrompt(fixture.session, fixture.faux, `substantial work ${"w".repeat(40_000)}`);
		assert.equal(reminderEntries(fixture.sessionManager.getBranch()).length, 1);
		const forkedManager = SessionManager.forkFrom(fixture.sessionManager.getSessionFile()!, fixture.cwd, join(fixture.root, "sessions"));
		assert.notEqual(forkedManager.getSessionId(), fixture.sessionManager.getSessionId());
		const forked = await reopenFixture({ ...fixture, sessionManager: forkedManager });
		try {
			await toolBatchPrompt(forked.session, fixture.faux, "continue in the fork");
			assert.equal(reminderEntries(forked.sessionManager.getBranch()).length, 1);
		} finally {
			forked.session.dispose();
		}
	} finally {
		fixture.session.dispose();
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

test("a virtual selection still issues requests beyond the previous physical model's compaction threshold", { timeout: TEST_TIMEOUT_MS }, async () => {
	// The routed model's threshold decides compaction; usage above the previous model's threshold withholds nothing.
	const { root, faux, session, sessionManager, modelRuntime } = await createFixture(false, [], 2_000, { contextWindow: 20_000, maxTokens: 512, reserveTokens: 4_000, compactionEnabled: true });
	try {
		modelRuntime.hasConfiguredAuth = () => true;
		modelRuntime.registerVirtualModel({ provider: "router", id: "auto", name: "Auto", route: () => ({ model: faux.getModel(), thinkingLevel: "off" }) });
		await session.setModel(modelRuntime.getModel("router", "auto")!);
		session.getContextUsage = () => ({ tokens: 17_000, contextWindow: 20_000, percent: 85 });
		await toolBatchPrompt(session, faux, `work ${"w".repeat(20_000)}`);
		assert.deepEqual(reminderEntries(sessionManager.getBranch()).map((entry) => (entry.details as { pressure: string }).pressure), ["urgent"]);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("short runs remain below reminder thresholds across compaction and reopen", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousSoft = process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
	const previousUrgent = process.env.LEDGER_CONTEXT_URGENT_TOKENS;
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "100";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "50";
	const fixture = await createFixture(true, [], 2_000, {
		contextWindow: 32_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
	});
	try {
		const { faux, session, sessionManager } = fixture;
		faux.setResponses([fauxAssistantMessage("extension-only run")]);
		await session.sendUserMessage("extension-only input");
		const oldWindowId = "window:" + sessionManager.getSessionId() + ":initial";
		faux.setResponses([fauxAssistantMessage("real external run")]);
		await session.prompt("real external input");
		sessionManager.appendMessage({ role: "user", content: "manual compaction payload " + "m".repeat(8_000), timestamp: Date.now() });
		await session.compact();
		const compaction = sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		assert.notEqual((compaction.details as { windowId: string }).windowId, oldWindowId);
		const reopened = await reopenFixture(fixture);
		try {
			let resumedContext: Context | undefined;
			faux.setResponses([(context) => {
				resumedContext = context;
				return fauxAssistantMessage("reopened below reminder thresholds");
			}]);
			await reopened.session.prompt("next external input after reload");
			assert.ok(resumedContext);
			const reminders = reopened.sessionManager.getBranch().filter(
				(entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
					entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE,
			);
			assert.equal(reminders.length, 0);
		} finally {
			reopened.session.dispose();
		}
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
		if (previousSoft === undefined) delete process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
		else process.env.LEDGER_CONTEXT_REMINDER_TOKENS = previousSoft;
		if (previousUrgent === undefined) delete process.env.LEDGER_CONTEXT_URGENT_TOKENS;
		else process.env.LEDGER_CONTEXT_URGENT_TOKENS = previousUrgent;
	}
});

test("default settings reader reports malformed native configuration as unknown", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fixture = await createFixture(false, [], 2_000, {
		contextWindow: 16_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
		settingsReader: null,
	});
	const { root, faux, session, agentDir, sessionManager } = fixture;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeFileSync(join(agentDir, "settings.json"), "{malformed settings");
		faux.setResponses([fauxAssistantMessage(`malformed-settings-volume:${"x".repeat(16_000)}`)]);
		await session.prompt("exercise malformed settings fallback");
		await toolBatchPrompt(session, faux, "deliver malformed settings reminder");
		const reminders = reminderEntries(sessionManager.getBranch());
		assert.equal(reminders.length, 1);
		const details = reminders[0].details as { nativeBoundaryMode: string; effectiveBoundaryTokens: number; configSource: string };
		assert.equal(details.nativeBoundaryMode, "unknown");
		assert.equal(details.effectiveBoundaryTokens, 14_400, "unknown native settings keep the window boundary");
		assert.match(details.configSource, /unknown/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
});

test("default settings reader resolves the active model's compaction override", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fixture = await createFixture(false, [], 2_000, {
		contextWindow: 16_000,
		maxTokens: 512,
		reserveTokens: 1_000,
		compactionEnabled: true,
		settingsReader: null,
		extraToolNames: ["get_context_remaining"],
	});
	const { root, faux, session, agentDir, sessionManager } = fixture;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
			compaction: {
				enabled: true,
				reserveTokens: 1_000,
				keepRecentTokens: 2_000,
				modelOverrides: {
					"ledger-test/ledger-test-model": { reserveTokens: 6_000 },
				},
			},
		}));
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("get_context_remaining", {})),
			fauxAssistantMessage("model override inspected"),
		]);
		await session.prompt("inspect the active model compaction boundary");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "get_context_remaining")
			.at(-1);
		assert.ok(result);
		const details = (result.message as { details: { effectiveBoundaryTokens: number; nativeCompactionMode: string; configSource: string } }).details;
		assert.equal(details.effectiveBoundaryTokens, 10_000);
		assert.equal(details.nativeCompactionMode, "native");
		assert.equal(details.configSource, "settings-manager");
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
});

test("known native boundary uses actual provider usage and lead times", { timeout: 60_000 }, async () => {
	const previousOutputReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
	const previousSoft = process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
	const previousUrgent = process.env.LEDGER_CONTEXT_URGENT_TOKENS;
	process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "16384";
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "32768";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "16384";
	const createBoundaryFixture = () => createFixture(true, [], 64_000, {
		contextWindow: 500_000,
		maxTokens: 100,
		reserveTokens: 27_200,
	});
	// The request is evaluated after a tool batch, against the usage the tool-calling response reports.
	const toolCallUsage = (fixture: Awaited<ReturnType<typeof createBoundaryFixture>>) =>
		(messageEntries(fixture.sessionManager.getBranch()).find((entry) => entry.message.role === "assistant")?.message as { usage?: { totalTokens?: number } } | undefined)?.usage?.totalTokens;
	const toolBatch = () => fauxAssistantMessage(fauxToolCall("history_search", { query: "boundary" }), { stopReason: "toolUse" });
	const measureBody = async (bodyTokens: number): Promise<number> => {
		const fixture = await createBoundaryFixture();
		try {
			fixture.faux.setResponses([toolBatch(), fauxAssistantMessage("calibration complete")]);
			await fixture.session.prompt("q".repeat(bodyTokens * 4));
			return toolCallUsage(fixture) ?? 0;
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	};
	const calibrationA = await measureBody(1_000);
	const calibrationB = await measureBody(1_001);
	const slope = calibrationB - calibrationA;
	assert.ok(slope > 0);
	const intercept = calibrationA - slope * 1_000;
	const runCase = async (target: number, expectedLevel: string): Promise<void> => {
		const fixture = await createBoundaryFixture();
		try {
			const bodyTokens = Math.max(1, Math.floor((target - intercept) / slope));
			let resumedContext: Context | undefined;
			fixture.faux.setResponses([
				toolBatch(),
				(context) => {
					resumedContext = context;
					return fauxAssistantMessage("boundary reminder delivered");
				},
			]);
			await fixture.session.prompt("q".repeat(bodyTokens * 4));
			const usage = toolCallUsage(fixture);
			assert.ok(typeof usage === "number" && usage >= target && usage < 472_800);
			assert.ok(resumedContext);
			const reminder = reminderEntries(fixture.sessionManager.getBranch()).at(-1);
			assert.ok(reminder);
			const details = reminder.details as { pressure: string; effectiveBoundaryTokens?: number; nativeBoundaryMode?: string; usageKind: string };
			assert.equal(details.pressure, expectedLevel);
			assert.equal(details.effectiveBoundaryTokens, 472_800);
			assert.equal(details.nativeBoundaryMode, "native");
			assert.equal(details.usageKind, "pi-context-usage");
			assert.match(String(reminder.content), /Call the checkpoint tool/);
			assert.ok(resumedContext.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("Call the checkpoint tool")));
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	};
	try {
		await runCase(440_033, "filling");
		await runCase(456_417, "urgent");
	} finally {
		if (previousOutputReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
		else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = previousOutputReserve;
		if (previousSoft === undefined) delete process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
		else process.env.LEDGER_CONTEXT_REMINDER_TOKENS = previousSoft;
		if (previousUrgent === undefined) delete process.env.LEDGER_CONTEXT_URGENT_TOKENS;
		else process.env.LEDGER_CONTEXT_URGENT_TOKENS = previousUrgent;
	}
});

test("checkpoint below threshold continues and disabled auto compaction stays off", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false, [], 2_000, {
		contextWindow: 16_000,
		maxTokens: 512,
		reserveTokens: 1_000,
	});
	try {
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("checkpoint", { ledger: "Goal: continue below the native threshold, save one." }),
					fauxToolCall("checkpoint", { ledger: "Goal: continue below the native threshold, save two." }),
				],
			),
			fauxAssistantMessage("checkpoints completed without a window change"),
		]);
		const sessionEvents: string[] = [];
		session.subscribe((event) => {
			if (event.type === "compaction_start") sessionEvents.push(event.reason);
		});
		await session.prompt("save a checkpoint and continue");

		assert.equal(faux.state.callCount, 2);
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
		assert.deepEqual(sessionEvents, []);
		assert.equal(
			sessionManager.getBranch().filter(
				(entry) => entry.type === "custom" && entry.customType === "ledger-context/checkpoint",
			).length,
			2,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const disabled = await createFixture(false, [largeResultExtension(`disabled-large-result:${"x".repeat(20_000)}`)], 1_750, {
		contextWindow: 8_000,
		maxTokens: 100,
		reserveTokens: 1_000,
		compactionEnabled: false,
		extraToolNames: ["large_result"],
	});
	try {
		let finalContext: Context | undefined;
		disabled.faux.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			(context) => {
				finalContext = context;
				return fauxAssistantMessage("disabled auto compaction completed");
			},
		]);
		await disabled.session.prompt("seed old history");
		await disabled.session.prompt("seed recent history");
		await disabled.session.prompt("run a result beyond the configured threshold");

		assert.equal(disabled.faux.state.callCount, 4);
		assert.equal(disabled.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
		assert.ok(finalContext);
		assert.match(JSON.stringify(finalContext.messages), /disabled-large-result/);
	} finally {
		rmSync(disabled.root, { recursive: true, force: true });
	}
});

test("native overflow retries once through the ledger compaction hook", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(true, [], 1_000, {
		contextWindow: 16_000,
		maxTokens: 100,
		reserveTokens: 0,
	});
	try {
		faux.setResponses([
			fauxAssistantMessage("seed history"),
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			(context) => {
				assert.ok(context.messages.some((message) => JSON.stringify(message).includes("# Ledger Context Recovery")));
				return fauxAssistantMessage("completed after overflow recovery");
			},
		]);
		await session.prompt("seed the recoverable overflow run");
		const compactionEvents: Array<{ reason: string; willRetry: boolean; aborted: boolean }> = [];
		session.subscribe((event) => {
			if (event.type === "compaction_end" && event.result) {
				compactionEvents.push({ reason: event.reason, willRetry: event.willRetry, aborted: event.aborted });
			}
		});
		await session.prompt("x".repeat(5_000));

		assert.equal(faux.state.callCount, 3);
		assert.deepEqual(compactionEvents, [{ reason: "overflow", willRetry: true, aborted: false }]);
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
		assert.equal(session.getLastAssistantText(), "completed after overflow recovery");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("native overflow cancellation leaves retry responses unconsumed", { timeout: TEST_TIMEOUT_MS }, async () => {
	let markCompactionStarted = () => {};
	const compactionStarted = new Promise<void>((resolve) => {
		markCompactionStarted = resolve;
	});
	const cancelableCompaction = (pi: ExtensionAPI): void => {
		pi.on("session_before_compact", async (event) => {
			markCompactionStarted();
			await new Promise<void>((resolve) => event.signal.addEventListener("abort", () => resolve(), { once: true }));
			return { cancel: true };
		});
	};
	const { root, faux, session, sessionManager } = await createFixture(true, [cancelableCompaction], 1_000, {
		contextWindow: 16_000,
		maxTokens: 100,
		reserveTokens: 0,
	});
	try {
		faux.setResponses([
			fauxAssistantMessage("seed history"),
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("must remain queued after cancellation"),
		]);
		await session.prompt("seed the cancellable overflow run");
		let failedEvent: { reason: string; aborted: boolean; willRetry: boolean } | undefined;
		session.subscribe((event) => {
			if (event.type === "compaction_end" && !event.result) {
				failedEvent = { reason: event.reason, aborted: event.aborted, willRetry: event.willRetry };
			}
		});
		const promptPromise = session.prompt("x".repeat(5_000));
		await compactionStarted;
		session.abortCompaction();
		await promptPromise;

		assert.equal(faux.state.callCount, 2);
		assert.equal(faux.getPendingResponseCount(), 1);
		assert.deepEqual(failedEvent, { reason: "overflow", aborted: true, willRetry: false });
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
		assert.equal(session.isStreaming, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("steering queued during native compaction is delivered once in order", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousSoft = process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
	const previousUrgent = process.env.LEDGER_CONTEXT_URGENT_TOKENS;
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "100";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "50";
	let markCompactionStarted = () => {};
	const compactionStarted = new Promise<void>((resolve) => {
		markCompactionStarted = resolve;
	});
	let releaseCompaction = () => {};
	const compactionReleased = new Promise<void>((resolve) => {
		releaseCompaction = resolve;
	});
	const toolResult = `large-tool-result:${"x".repeat(6_200)}`;
	const delayedCompaction = (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "large_result",
			label: "Large result",
			description: "Returns a large result for steering-order coverage.",
			parameters: Type.Object({}),
			executionMode: "sequential",
			execute: async () => ({ content: [{ type: "text", text: toolResult }], details: {} }),
		});
		pi.on("session_before_compact", async () => {
			markCompactionStarted();
			await compactionReleased;
			return;
		});
	};
	const { root, faux, session, sessionManager } = await createFixture(true, [delayedCompaction], 1_750, {
		contextWindow: 6_500,
		maxTokens: 100,
		reserveTokens: 3_000,
		extraToolNames: ["large_result"],
	});
	try {
		let steeringContext: Context | undefined;
		let followUpContext: Context | undefined;
		const toolCallId = "steering-order-tool";
		faux.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}, { id: toolCallId }), { stopReason: "toolUse" }),
			(context) => {
				steeringContext = context;
				return fauxAssistantMessage("finished after steering");
			},
			(context) => {
				followUpContext = context;
				return fauxAssistantMessage("finished after follow up");
			},
		]);
		let agentStarts = 0;
		session.subscribe((event) => {
			if (event.type === "agent_start") agentStarts++;
		});
		await session.sendUserMessage("seed old history");
		await session.sendUserMessage("seed recent history");
		const promptPromise = session.prompt("run the large tool");
		await compactionStarted;
		await session.steer("change direction");
		await session.followUp("follow up direction");
		releaseCompaction();
		await promptPromise;

		assert.equal(agentStarts, 3);
		assert.equal(faux.state.callCount, 5);
		const compactions = sessionManager.getBranch().filter(
			(entry): entry is Extract<SessionEntry, { type: "compaction" }> => entry.type === "compaction",
		);
		assert.ok(compactions.length >= 1);
		assert.ok(compactions.every((entry) => entry.fromHook === true && (entry.details as { schemaVersion?: number; kind?: string }).schemaVersion === 6));
		assert.equal(new Set(compactions.map((entry) => (entry.details as { windowId: string }).windowId)).size, compactions.length);
		assert.ok(steeringContext);
		assert.ok(followUpContext);
		const steeringMessages = steeringContext.messages.filter(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some((block) => block.type === "text" && block.text === "change direction"),
		);
		assert.equal(steeringMessages.length, 1);
		const branchMessages = messageEntries(sessionManager.getBranch());
		const assistantIndex = branchMessages.findIndex(
			(entry) =>
				entry.message.role === "assistant" &&
				Array.isArray(entry.message.content) &&
				entry.message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
		);
		const resultIndex = branchMessages.findIndex(
			(entry, index) => index > assistantIndex && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId,
		);
		assert.ok(assistantIndex >= 0);
		assert.ok(resultIndex > assistantIndex);
		assert.match(JSON.stringify(branchMessages[resultIndex].message), /large-tool-result/);
		const branchUserMessages = messageEntries(sessionManager.getBranch()).filter((entry) => entry.message.role === "user");
		assert.equal(branchUserMessages.filter((entry) => JSON.stringify(entry.message).includes("change direction")).length, 1);
		assert.equal(branchUserMessages.filter((entry) => JSON.stringify(entry.message).includes("follow up direction")).length, 1);
		assert.match(JSON.stringify(followUpContext.messages), /change direction/);
		assert.match(JSON.stringify(followUpContext.messages), /follow up direction/);
		assert.ok(
			followUpContext.messages.findIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("change direction")) <
				followUpContext.messages.findIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("follow up direction")),
		);
		assert.equal(reminderEntries(sessionManager.getBranch()).length, 0, "the compaction after the large result fulfils any checkpoint request");
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousSoft === undefined) delete process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
		else process.env.LEDGER_CONTEXT_REMINDER_TOKENS = previousSoft;
		if (previousUrgent === undefined) delete process.env.LEDGER_CONTEXT_URGENT_TOKENS;
		else process.env.LEDGER_CONTEXT_URGENT_TOKENS = previousUrgent;
	}
});

test("rejects invalid checkpoint input while retaining the previous version", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousLimit = process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
	process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "4096";
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const oversizedLedger = "x".repeat(16_388);
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("checkpoint", { ledger: "Goal: keep this version." }),
				fauxToolCall("checkpoint", { ledger: oversizedLedger }),
			]),
			fauxAssistantMessage("validation complete"),
		]);
		await session.prompt("Save the first in-memory checkpoint");

		const checkpoints = checkpointEntries(sessionManager.getBranch());
		assert.equal(checkpoints.length, 1);
		const firstReceipt = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint",
		);
		assert.ok(firstReceipt);
		const firstReceiptMessage = firstReceipt.message as { content: unknown; details?: unknown };
		assert.match(JSON.stringify(firstReceiptMessage.content), /process memory only \(in-memory session\)/);
		assert.equal((firstReceiptMessage.details as { checkpointEntryId: string }).checkpointEntryId, checkpoints[0].id);
		const oversizedReceipt = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint")
			.at(-1);
		assert.ok(oversizedReceipt);
		assert.match(JSON.stringify((oversizedReceipt.message as { content: unknown }).content), /exceeds/);

		const assistantEntry = messageEntries(sessionManager.getBranch()).find((entry) => entry.message.role === "assistant");
		assert.ok(assistantEntry);
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("checkpoint", {
					ledger: "Goal: keep the previous version.",
					activeRequestEntryIds: [assistantEntry.id],
				}),
			),
			fauxAssistantMessage("reference validation complete"),
		]);
		await session.prompt("Try an invalid active request reference");
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 1);
		const invalidReceipt = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint")
			.at(-1);
		assert.ok(invalidReceipt);
		assert.match(JSON.stringify((invalidReceipt.message as { content: unknown }).content), /activeRequestEntryIds: unknown field/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousLimit === undefined) delete process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
		else process.env.LEDGER_CONTEXT_LEDGER_TOKENS = previousLimit;
	}
});

test("uses pi token estimates and renders every saved ledger within its configured limit", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousLimit = process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
	process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "8192";
	const { root, faux, session, sessionManager } = await createFixture(true);
	try {
		const asciiLedger = `${"a".repeat(19_996)}ASCII-LEDGER-END`;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: asciiLedger })),
			fauxAssistantMessage("ascii checkpoint saved"),
		]);
		await session.prompt("Save the large ASCII ledger");
		await session.compact();
		const compaction = sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		assert.match(compaction.summary, /ASCII-LEDGER-END/);

		process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "4096";
		faux.setResponses([fauxAssistantMessage("work after the large checkpoint")]);
		await session.prompt("Add work after the large checkpoint");
		sessionManager.appendMessage({ role: "user", content: "New compaction input " + "x".repeat(1_000), timestamp: Date.now() });
		sessionManager.appendMessage(fauxAssistantMessage("Recent compaction tail " + "y".repeat(1_000)));
		await assert.rejects(session.compact(), /Compaction cancelled/);
		assert.equal(latestCompaction(sessionManager.getBranch()).id, compaction.id);
		assert.equal((checkpointEntries(sessionManager.getBranch()).at(-1)!.data as { ledger: string }).ledger, asciiLedger);
		process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "8192";

		const cjkLedger = `${"界".repeat(6_000)}CJK-LEDGER-END`;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: cjkLedger })),
			fauxAssistantMessage("cjk checkpoint saved"),
		]);
		await session.prompt("Save the CJK ledger");
		const latestCheckpoint = checkpointEntries(sessionManager.getBranch()).at(-1);
		assert.ok(latestCheckpoint);
		assert.equal((latestCheckpoint.data as { ledger: string }).ledger, cjkLedger);
		const cjkReceipt = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint")
			.at(-1);
		assert.ok(cjkReceipt);
		assert.equal(
			(cjkReceipt.message as { details: { estimatedLedgerTokens: number } }).details.estimatedLedgerTokens,
			estimateTokens({ role: "user", content: [{ type: "text", text: cjkLedger }], timestamp: 0 }),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousLimit === undefined) delete process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
		else process.env.LEDGER_CONTEXT_LEDGER_TOKENS = previousLimit;
	}
});

test("UTF-8 byte caps and bounded history recovery preserve Unicode originals", { timeout: 15_000 }, async () => {
	const previousLimit = process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
	process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "65536";
	const { root, faux, session, sessionManager } = await createFixture(true);
	try {
		const overByteLedger = "界🚀".repeat(10_000);
		assert.ok(Buffer.byteLength(overByteLedger, "utf8") > 65_536);
		assert.ok(estimateTokens({ role: "user", content: [{ type: "text", text: overByteLedger }], timestamp: 0 }) < 65_536);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: overByteLedger })),
			fauxAssistantMessage("Unicode byte-cap validation complete"),
		]);
		await session.prompt("save a Unicode ledger over the byte cap");
		const rejectedCheckpoint = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint")
			.at(-1);
		assert.ok(rejectedCheckpoint);
		assert.match(JSON.stringify((rejectedCheckpoint.message as { content: unknown }).content), /65,536|65536/);
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);

		const unicodeText = "任务🚀已验证\n".repeat(600);
		const unicodeEntryId = sessionManager.appendMessage({ role: "user", content: unicodeText, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: unicodeEntryId, offset: 0, length: 256 })),
			fauxAssistantMessage("bounded Unicode history read complete"),
		]);
		await session.prompt("read bounded Unicode history");
		const readResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(readResult);
		const readDetails = (readResult.message as { details: { text: string; entryId: string } }).details;
		assert.equal(readDetails.entryId, unicodeEntryId);
		assert.match(readDetails.text, /任务🚀/);
		assertHistoryOutputWithinTokens(readResult);
		const sourceEntry = sessionManager.getEntry(unicodeEntryId);
		assert.ok(sourceEntry?.type === "message");
		assert.equal((sourceEntry.message as { content: string }).content, unicodeText);
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousLimit === undefined) delete process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
		else process.env.LEDGER_CONTEXT_LEDGER_TOKENS = previousLimit;
	}
});

test("normal compaction cancellation leaves the branch and provider state unchanged", { timeout: TEST_TIMEOUT_MS }, async () => {
	const cancelCompaction = (pi: ExtensionAPI): void => {
		pi.on("session_before_compact", async () => ({ cancel: true }));
	};
	const { root, faux, session, sessionManager } = await createFixture(true, [cancelCompaction]);
	try {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Goal: cancellation keeps the previous window. " + "detail ".repeat(60) })),
			fauxAssistantMessage("checkpoint saved"),
		]);
		await session.prompt("Prepare a cancellable compaction");
		const branchBefore = sessionManager.getBranch().map((entry) => entry.id);
		const providerCallsBefore = faux.state.callCount;

		await assert.rejects(session.compact("cancel this window"), /Compaction cancelled/);
		assert.deepEqual(sessionManager.getBranch().map((entry) => entry.id), branchBefore);
		assert.equal(faux.state.callCount, providerCallsBefore, "cancellation must not call a fallback summarizer");
		assert.equal(session.isStreaming, false);
		assert.equal(sessionManager.getBranch().some((entry) => entry.type === "compaction"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failed checkpoint write stops the run with an error receipt, and the next save edits the durable checkpoint", { timeout: TEST_TIMEOUT_MS }, async () => {
	const fixture = await createFixture(true);
	const { root, faux, session, sessionManager } = fixture;
	const manager = sessionManager as unknown as { appendCustomEntry: (customType: string, data: unknown) => string };
	const appendCustomEntry = manager.appendCustomEntry.bind(sessionManager);
	let faultNextCheckpoint = false;
	// Only the checkpoint entry meets the broken log; the log is back before Pi writes the receipt.
	manager.appendCustomEntry = (customType, data) => {
		if (!faultNextCheckpoint || customType !== CHECKPOINT_ENTRY_TYPE) return appendCustomEntry(customType, data);
		faultNextCheckpoint = false;
		const log = sessionManager.getSessionFile()!;
		renameSync(log, `${log}.saved`);
		mkdirSync(log);
		try {
			return appendCustomEntry(customType, data);
		} finally {
			rmSync(log, { recursive: true, force: true });
			renameSync(`${log}.saved`, log);
		}
	};
	try {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Goal: last durable checkpoint." })),
			fauxAssistantMessage("durable checkpoint saved"),
		]);
		await session.prompt("Create the durable checkpoint before the fault");
		const log = sessionManager.getSessionFile()!;
		assert.ok(existsSync(log));
		const providerCallsBeforeFault = faux.state.callCount;

		faultNextCheckpoint = true;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Goal: this save must fail." })),
			fauxAssistantMessage("unreachable after write failure"),
		]);
		await session.prompt("Trigger the checkpoint write failure");
		assert.equal(faultNextCheckpoint, false);
		assert.equal(session.isStreaming, false);
		assert.equal(faux.state.callCount, providerCallsBeforeFault + 1, "the aborted run must not consume the unreachable response");
		const durable = SessionManager.open(log).getBranch();
		// Pi drops the checkpoint it could not write, so the session in memory matches the log.
		assert.deepEqual(sessionManager.getBranch().map((entry) => entry.id), durable.map((entry) => entry.id));
		assert.deepEqual(checkpointEntries(durable).map((entry) => (entry.data as { ledger: string }).ledger), ["Goal: last durable checkpoint."]);
		const receipt = messageEntries(durable).filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint").at(-1)!.message as { content: unknown; isError?: boolean };
		assert.equal(receipt.isError, true);
		assert.match(JSON.stringify(receipt.content), /checkpoint not saved after a session log error: EISDIR[^"]*\. The previous checkpoint stays in effect\./);

		// An edit applies only to the checkpoint Ledger Context holds, so it succeeds only on the durable one.
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { edits: [{ oldText: "last durable checkpoint", newText: "saved after the write failure" }] })),
			fauxAssistantMessage("saved after the write failure"),
		]);
		await session.prompt("Save again after the write failure");
		const saved = checkpointEntries(SessionManager.open(log).getBranch());
		assert.equal(saved.length, 2);
		assert.equal((saved[1].data as { ledger: string }).ledger, "Goal: saved after the write failure.");
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("after a model change write failure, the next prompt or manual compact continues the persisted session", { timeout: TEST_TIMEOUT_MS }, async () => {
	for (const entryPoint of ["compact-first", "prompt-first"] as const) {
		const fixture = await createFixture(true, [], 64);
		const { root, faux, ledgerFaux, session, sessionManager } = fixture;
		let sessionFile: string | undefined;
		let backupPath: string | undefined;
		try {
			faux.setResponses([fauxAssistantMessage("durable model seed"), fauxAssistantMessage("durable model second turn")]);
			await session.prompt("create the durable model seed");
			await session.prompt(`create a durable second turn ${"x".repeat(2_000)}`);
			sessionFile = sessionManager.getSessionFile();
			assert.ok(sessionFile && existsSync(sessionFile));
			const durableBeforeFailure = SessionManager.open(sessionFile).getBranch().map((entry) => entry.id);
			const mutableSessionManager = sessionManager as unknown as {
				appendModelChange: (provider: string, modelId: string) => string;
			};
			const appendModelChange = mutableSessionManager.appendModelChange.bind(sessionManager);
			backupPath = `${sessionFile}.before-model-write-failure`;
			mutableSessionManager.appendModelChange = (provider, modelId) => {
				renameSync(sessionFile!, backupPath!);
				mkdirSync(sessionFile!);
				return appendModelChange(provider, modelId);
			};

			await assert.rejects(session.setModel(faux.getModel()), /EISDIR|directory|is not a file/i);
			rmSync(sessionFile, { recursive: true, force: true });
			renameSync(backupPath, sessionFile);
			backupPath = undefined;
			// Pi drops the model change it could not write.
			assert.deepEqual(sessionManager.getBranch().map((entry) => entry.id), durableBeforeFailure);

			if (entryPoint === "compact-first") {
				ledgerFaux.setResponses([fauxAssistantMessage("Goal: continue after the model write failure. Skills: none.")]);
				await session.compact();
			} else {
				faux.setResponses([fauxAssistantMessage("continued after the model write failure")]);
				await session.prompt("retry after the model transcript write failure");
			}
			const reopened = SessionManager.open(sessionFile).getBranch();
			assert.deepEqual(reopened.map((entry) => entry.id), sessionManager.getBranch().map((entry) => entry.id));
			assert.deepEqual(reopened.slice(0, durableBeforeFailure.length).map((entry) => entry.id), durableBeforeFailure);
			if (entryPoint === "compact-first") assert.equal(reopened.filter((entry) => entry.type === "compaction").length, 1);
			else assert.match(JSON.stringify(reopened.at(-1)), /continued after the model write failure/);
		} finally {
			if (backupPath && sessionFile && existsSync(backupPath)) {
				rmSync(sessionFile, { recursive: true, force: true });
				renameSync(backupPath, sessionFile);
			}
			rmSync(root, { recursive: true, force: true });
		}
	}
});

test("history tools recover old entries with stable windows and finite pagination", { timeout: TEST_TIMEOUT_MS }, async () => {
	const preparations: string[] = [];
	const preparationObserver = (pi: ExtensionAPI): void => {
		pi.on("session_before_compact", (event) => {
			preparations.push(event.preparation.firstKeptEntryId);
		});
	};
	const { root, faux, session, sessionManager } = await createFixture(true, [preparationObserver]);
	try {
		const query = "history-sentinel";
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("checkpoint", {
					ledger: "Goal: old-checkpoint-sentinel remains evidence after repeated compaction.",
				}),
			),
			fauxAssistantMessage(`${query} execution recorded`),
		]);
		await session.prompt(`${query} original request`);

		const oldUser = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "user" && JSON.stringify(entry.message.content).includes(query),
		);
		assert.ok(oldUser);
		const oldCheckpoint = checkpointEntries(sessionManager.getBranch()).at(-1);
		assert.ok(oldCheckpoint);

		const filler = "completed execution fact ".repeat(24);
		faux.setResponses([fauxAssistantMessage(filler)]);
		await session.prompt("continue the first window");
		const firstRetainedText = "first-retained-sentinel ".repeat(40);
		const firstRetainedEntryId = sessionManager.appendMessage({ role: "user", content: firstRetainedText, timestamp: Date.now() });
		await session.compact();
		const firstCompaction = sessionManager.getBranch().find((entry) => entry.type === "compaction");
		assert.ok(firstCompaction);
		assert.equal(preparations.length, 1);
		assert.equal(firstCompaction.firstKeptEntryId, preparations[0]);
		const firstRetainedIndex = sessionManager.getBranch().findIndex((entry) => entry.id === firstRetainedEntryId);
		const firstCompactionIndex = sessionManager.getBranch().findIndex((entry) => entry.id === firstCompaction.id);
		const firstKeptIndex = sessionManager.getBranch().findIndex((entry) => entry.id === firstCompaction.firstKeptEntryId);
		assert.ok(firstRetainedIndex >= firstKeptIndex && firstRetainedIndex < firstCompactionIndex);

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("checkpoint", {
					ledger: "Goal: new-checkpoint-sentinel is the current active ledger after the first window.",
				}),
			),
			fauxAssistantMessage("second checkpoint recorded"),
		]);
		await session.prompt("save the second window checkpoint");
		faux.setResponses([fauxAssistantMessage(filler)]);
		await session.prompt("continue the second window");
		await session.compact();

		const compactions = sessionManager.getBranch().filter((entry) => entry.type === "compaction");
		assert.equal(compactions.length, 2);
		const committedWindowIds = compactions.map((entry) => (entry.details as { windowId: string }).windowId);
		assert.equal(new Set(committedWindowIds).size, 2, "each committed compaction must receive a fresh window ID");
		const searchQuery = "old-checkpoint-sentinel";
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: searchQuery, limit: 5, filter: { includeMaintenance: true } })),
			fauxAssistantMessage("history lookup complete"),
		]);
		await session.prompt("look up the old checkpoint");
		const searchResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(searchResult);
		const searchDetails = (searchResult.message as { details: { items: Array<{ entryId: string; windowId: string; role: string; executionStatus: string }>; nextCursor: string | null } }).details;
		assert.ok(searchDetails.items.some((hit) => hit.entryId === oldCheckpoint.id));
		assert.ok(searchDetails.items.every((hit) => hit.windowId.startsWith("window:")));
		assert.ok(searchDetails.items.some((hit) => hit.role === "assistant" && hit.executionStatus === "requested"));
		assert.ok(searchDetails.items.some((hit) => hit.entryId === oldCheckpoint.id && hit.role === "custom" && hit.executionStatus === "saved"));
		assertHistoryOutputWithinTokens(searchResult);
		for (const compaction of compactions) {
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_read", { entryId: compaction.id, offset: 0, length: 64 })),
				fauxAssistantMessage("compaction history read complete"),
			]);
			await session.prompt("read a committed compaction entry");
			const compactionRead = messageEntries(sessionManager.getBranch())
				.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
				.at(-1);
			assert.ok(compactionRead);
			const compactionReadDetails = (compactionRead.message as { details: { windowId: string; role: string; executionStatus: string } }).details;
			assert.equal(compactionReadDetails.windowId, (compaction.details as { windowId: string }).windowId);
			assert.equal(compactionReadDetails.role, "compaction");
			assert.equal(compactionReadDetails.executionStatus, "committed");
			assertHistoryOutputWithinTokens(compactionRead);
		}

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: oldCheckpoint.id, offset: 0, length: 512 })),
			fauxAssistantMessage("history read complete"),
		]);
		await session.prompt("read the old checkpoint evidence");
		const readResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(readResult);
		const readMessage = readResult.message as { content: unknown; details: { entryId: string; windowId: string; role: string; executionStatus: string; nextOffset: number | null } };
		assert.equal(readMessage.details.entryId, oldCheckpoint.id);
		assert.ok(readMessage.details.windowId.startsWith("window:"));
		assert.equal(readMessage.details.role, "custom");
		assert.equal(readMessage.details.executionStatus, "saved");
		assert.match(JSON.stringify(readMessage.content), /old-checkpoint-sentinel/);
		assertHistoryOutputWithinTokens(readResult);
		const currentCheckpoint = checkpointEntries(sessionManager.getBranch()).at(-1);
		assert.ok(currentCheckpoint);
		assert.match(JSON.stringify(currentCheckpoint.data), /new-checkpoint-sentinel/);
		const checkpointResult = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint" && !entry.message.isError,
		);
		assert.ok(checkpointResult);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: checkpointResult.id, offset: 0, length: 128 })),
			fauxAssistantMessage("tool result history read complete"),
		]);
		await session.prompt("read a successful tool result");
		const successfulToolRead = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(successfulToolRead);
		const successfulToolDetails = (successfulToolRead.message as { details: { role: string; executionStatus: string } }).details;
		assert.equal(successfulToolDetails.role, "toolResult");
		assert.equal(successfulToolDetails.executionStatus, "completed");
		assertHistoryOutputWithinTokens(successfulToolRead);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: "first-retained-sentinel", limit: 5, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("retained sentinel lookup complete"),
		]);
		await session.prompt("find the first retained sentinel");
		const retainedSearch = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(retainedSearch);
		const retainedSearchDetails = (retainedSearch.message as { details: { items: Array<{ entryId: string; role: string; executionStatus: string }> } }).details;
		const retainedHit = retainedSearchDetails.items.find((hit) => hit.entryId === firstRetainedEntryId);
		assert.ok(retainedHit);
		assert.equal(retainedHit.role, "user");
		assert.equal(retainedHit.executionStatus, "received");
		assertHistoryOutputWithinTokens(retainedSearch);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: firstRetainedEntryId, offset: 0, length: firstRetainedText.length + 64 })),
			fauxAssistantMessage("retained sentinel read complete"),
		]);
		await session.prompt("read the retained sentinel");
		const retainedRead = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(retainedRead);
		const retainedReadMessage = retainedRead.message as { content: unknown; details: { role: string; executionStatus: string; text: string } };
		assert.equal(retainedReadMessage.details.role, "user");
		assert.equal(retainedReadMessage.details.executionStatus, "received");
		assert.match(retainedReadMessage.details.text, /first-retained-sentinel/);
		assertHistoryOutputWithinTokens(retainedRead);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query, limit: 1, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("first history page complete"),
		]);
		await session.prompt("find the first sentinel page");
		let page = 1;
		let cursor = (
			messageEntries(sessionManager.getBranch())
				.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
				.at(-1)!.message as { details: { nextCursor: string | null } }
		).details.nextCursor;
		const cursors = new Set<string>();
		while (cursor) {
			assert.equal(cursors.has(cursor), false);
			cursors.add(cursor);
			assert.ok(page < 20, `history pagination must terminate within the captured snapshot: page=${page} cursor=${cursor}`);
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_search", { query, cursor, limit: 1, filter: { kinds: ["user_input","assistant_text"] } })),
				fauxAssistantMessage(`history page ${page + 1} complete`),
			]);
			await session.prompt(`read history page ${page + 1}`);
			const pageResult = (
				messageEntries(sessionManager.getBranch())
					.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
					.at(-1)!.message as { details: { nextCursor: string | null } }
			);
			cursor = pageResult.details.nextCursor;
			page++;
		}
		assert.ok(page >= 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history tools isolate branches and expose bounded input errors", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousReadLimit = process.env.LEDGER_CONTEXT_READ_TOKENS;
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const mainText = "branch-main-sentinel";
		faux.setResponses([fauxAssistantMessage("main branch recorded")]);
		await session.prompt(mainText);
		const mainUser = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "user" && JSON.stringify(entry.message.content).includes(mainText),
		);
		assert.ok(mainUser);

		sessionManager.resetLeaf();
		faux.setResponses([fauxAssistantMessage("sibling branch recorded")]);
		await session.prompt("sibling branch only");

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: mainText, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("branch search complete"),
		]);
		await session.prompt("search this branch");
		const branchSearch = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(branchSearch);
		assert.deepEqual((branchSearch.message as { details: { items: unknown[] } }).details.items, []);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: mainUser.id })),
			fauxAssistantMessage("cross branch read complete"),
		]);
		await session.prompt("read the unavailable branch entry");
		const crossBranchRead = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(crossBranchRead);
		assert.equal((crossBranchRead.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((crossBranchRead.message as { content: unknown }).content), /current branch/);
		assertHistoryOutputWithinTokens(crossBranchRead);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: crossBranchRead.id, offset: 0, length: 128 })),
			fauxAssistantMessage("failed tool result history read complete"),
		]);
		await session.prompt("read the failed tool result");
		const failedToolRead = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(failedToolRead);
		const failedToolDetails = (failedToolRead.message as { details: { role: string; executionStatus: string } }).details;
		assert.equal(failedToolDetails.role, "toolResult");
		assert.equal(failedToolDetails.executionStatus, "failed");
		assertHistoryOutputWithinTokens(failedToolRead);

		const hugeIdentifier = "z".repeat(100_000);
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("history_search", { query: "x", limit: 101, filter: { kinds: ["user_input","assistant_text"] } }),
				fauxToolCall("history_read", { entryId: sessionManager.getLeafId(), offset: -1 }),
				fauxToolCall("history_search", { query: hugeIdentifier, filter: { kinds: ["user_input","assistant_text"] } }),
				fauxToolCall("history_read", { entryId: hugeIdentifier }),
				fauxToolCall("history_search", { query: "x", filter: { kinds: ["user_input","assistant_text"], windowIds: [hugeIdentifier] } }),
				fauxToolCall("history_search", { query: "x", cursor: hugeIdentifier, filter: { kinds: ["user_input","assistant_text"] } }),
			]),
			fauxAssistantMessage("input validation complete"),
		]);
		await session.prompt("exercise history input caps");
		const capErrors = messageEntries(sessionManager.getBranch()).filter(
			(entry) => entry.message.role === "toolResult" && (entry.message.toolName === "history_search" || entry.message.toolName === "history_read"),
		);
		const latestCapErrors = capErrors.slice(-6);
		assert.equal(latestCapErrors.length, 6);
		assert.ok(latestCapErrors.every((entry) => (entry.message as { isError: boolean }).isError));
		assert.match(JSON.stringify(latestCapErrors), /limit|offset|query|entryId|windowId|cursor/);
		for (const error of latestCapErrors) assertHistoryOutputWithinTokens(error);

		process.env.LEDGER_CONTEXT_READ_TOKENS = "1";
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: sessionManager.getLeafId() })),
			fauxAssistantMessage("capacity check complete"),
		]);
		await session.prompt("check the tiny history output budget");
		const capacityError = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(capacityError);
		assert.equal((capacityError.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((capacityError.message as { content: unknown }).content), /history_output_capacity/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousReadLimit === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS;
		else process.env.LEDGER_CONTEXT_READ_TOKENS = previousReadLimit;
	}
});

test("fresh history searches use the latest repeated tool call ID", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const repeatedId = "review-repeated-id";
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: "absent-first", filter: { kinds: ["user_input","assistant_text"] } }, { id: repeatedId })),
			fauxAssistantMessage("first search complete"),
		]);
		await session.prompt("run the first search");

		const laterText = "later-duplicate-id-sentinel";
		faux.setResponses([fauxAssistantMessage(laterText)]);
		await session.prompt("record later evidence");
		const later = messageEntries(sessionManager.getBranch()).find(
			(entry) => entry.message.role === "assistant" && JSON.stringify(entry.message.content).includes(laterText),
		);
		assert.ok(later);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: laterText, filter: { kinds: ["user_input","assistant_text"] } }, { id: repeatedId })),
			fauxAssistantMessage("fresh search complete"),
		]);
		await session.prompt("run a fresh search");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(result);
		const details = (result.message as { details: { items: Array<{ entryId: string; role: string; executionStatus: string }>; nextCursor: string | null } }).details;
		assert.ok(details.items.some((hit) => hit.entryId === later.id));
		assert.ok(details.items.some((hit) => hit.role === "assistant" && hit.executionStatus === "completed"));
		assertHistoryOutputWithinTokens(result);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_search ignores case by default, preserves literal offsets and binds cursor case mode", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const originals = ["İ Timeout [A+B].", "second TIMEOUT [A+B].", "third timeout [a+b]."];
		const ids = originals.map((content) => sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() }));
		sessionManager.appendMessage({ role: "user", content: "AABx is not the bracketed literal.", timestamp: Date.now() });
		const search = async (params: Record<string, unknown>) => {
			faux.setResponses([fauxAssistantMessage(fauxToolCall("history_search", { ...params, filter: { kinds: ["user_input"] } })), fauxAssistantMessage("done")]);
			await session.prompt("Run the history lookup.");
			const result = messageEntries(sessionManager.getBranch()).filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search").at(-1)!;
			assert.ok(result);
			assertHistoryOutputWithinTokens(result);
			return {
				text: toolResultText(result),
				isError: result.message.role === "toolResult" && result.message.isError,
				details: (result.message as { details: { caseSensitive: boolean; items: Array<{ entryId: string; matchOffset: number; snippet: string }>; nextCursor: string | null } }).details,
			};
		};
		const first = await search({ query: "timeout", limit: 1 });
		assert.equal(first.isError, false);
		assert.equal(first.details.caseSensitive, false);
		assert.deepEqual(first.details.items.map((hit) => hit.entryId), [ids[2]]);
		assert.ok(first.details.nextCursor);
		assert.match(first.text, /\(case-insensitive\)/);
		sessionManager.appendMessage({ role: "user", content: "late TIMEOUT", timestamp: Date.now() });
		const next = await search({ query: "timeout", caseSensitive: false, limit: 1, cursor: first.details.nextCursor });
		assert.deepEqual(next.details.items.map((hit) => hit.entryId), [ids[1]]);
		const mismatch = await search({ query: "timeout", caseSensitive: true, cursor: first.details.nextCursor });
		assert.equal(mismatch.isError, true);
		assert.match(mismatch.text, /history_cursor_invalid/);
		const strict = await search({ query: "Timeout", caseSensitive: true });
		assert.equal(strict.details.caseSensitive, true);
		assert.deepEqual(strict.details.items.map((hit) => hit.entryId), [ids[0]]);
		assert.match(strict.text, /\(case-sensitive\)/);
		const literal = await search({ query: "[A+B]." });
		assert.deepEqual(literal.details.items.map((hit) => hit.entryId), [...ids].reverse());
		assert.equal((await search({ query: ".*" })).details.items.length, 0);
		const unicode = await search({ query: "TIMEOUT" });
		const originalHit = unicode.details.items.find((hit) => hit.entryId === ids[0]);
		assert.ok(originalHit);
		assert.equal(originalHit.matchOffset, originals[0].indexOf("Timeout"));
		assert.match(originalHit.snippet, /İ Timeout/);
		assert.equal((await search({ query: "timeout", caseSensitive: "yes" })).isError, true);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_search scopes conversation, tools, and all views with newest results", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const orderQuery = "scope-newest-order-sentinel";
		const conversationQuery = "scope-conversation-sentinel";
		const toolQuery = "scope-tool-sentinel";
		const thinkingQuery = "scope-thinking-sentinel";
		const maintenanceQuery = "scope-maintenance-sentinel";
		const olderId = sessionManager.appendMessage({ role: "user", content: `${orderQuery} older`, timestamp: Date.now() });
		const newerId = sessionManager.appendMessage({ role: "user", content: `${orderQuery} newer`, timestamp: Date.now() });
		const mixedId = sessionManager.appendMessage(
			fauxAssistantMessage([
				{ type: "text", text: `${conversationQuery} assistant text` },
				fauxThinking(thinkingQuery),
				fauxToolCall("ordinary_tool", { marker: toolQuery }, { id: "scope-ordinary-call" }),
				fauxToolCall("history_search", { query: maintenanceQuery, filter: { kinds: ["user_input","assistant_text"] } }, { id: "scope-maintenance-call" }),
			]),
		);
		const resultId = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "scope-ordinary-call",
			toolName: "ordinary_tool",
			content: [{ type: "text", text: `${toolQuery} result` }],
			isError: false,
			timestamp: Date.now(),
		});
		const maintenanceId = sessionManager.appendCustomEntry("test-maintenance", { marker: maintenanceQuery });
		const initialWindowId = `window:${sessionManager.getSessionId()}:initial`;

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: orderQuery, limit: 1, filter: { kinds: ["user_input","assistant_text"], windowIds: [initialWindowId] } })),
			fauxAssistantMessage("scope order search complete"),
		]);
		await session.prompt("search newest conversation entry");
		const first = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(first);
		const firstDetails = (first.message as { details: { filter: { kinds: string[] }; items: Array<{ entryId: string }>; nextCursor: string | null } }).details;
		assert.deepEqual(firstDetails.filter.kinds, ["assistant_text", "user_input"]);
		assert.equal(firstDetails.items[0].entryId, newerId);
		assert.ok(firstDetails.nextCursor);

		const postSnapshotId = sessionManager.appendMessage({ role: "user", content: orderQuery, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: orderQuery, cursor: firstDetails.nextCursor, limit: 10, filter: { kinds: ["user_input","assistant_text"], windowIds: [initialWindowId] } })),
			fauxAssistantMessage("scope snapshot continuation complete"),
		]);
		await session.prompt("continue the captured conversation snapshot");
		const continuation = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(continuation);
		const continuationDetails = (continuation.message as { details: { items: Array<{ entryId: string }> } }).details;
		assert.ok(continuationDetails.items.some((hit) => hit.entryId === olderId));
		assert.equal(continuationDetails.items.some((hit) => hit.entryId === postSnapshotId), false);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: conversationQuery, limit: 10, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("mixed conversation search complete"),
		]);
		await session.prompt("search mixed assistant text");
		const mixedConversation = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(mixedConversation);
		assert.ok((mixedConversation.message as { details: { items: Array<{ entryId: string }> } }).details.items.some((hit) => hit.entryId === mixedId));

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: thinkingQuery, limit: 10, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("thinking scope search complete"),
		]);
		await session.prompt("search conversation text only");
		const thinkingResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(thinkingResult);
		assert.deepEqual((thinkingResult.message as { details: { items: unknown[] } }).details.items, []);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: toolQuery, limit: 10, filter: { kinds: ["tool_call","tool_result"] } })),
			fauxAssistantMessage("tools scope search complete"),
		]);
		await session.prompt("search ordinary tool evidence");
		const toolsResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(toolsResult);
		const toolsDetails = (toolsResult.message as { details: { filter: { kinds: string[] }; items: Array<{ entryId: string }> } }).details;
		assert.deepEqual(toolsDetails.filter.kinds, ["tool_call", "tool_result"]);
		assert.ok(toolsDetails.items.some((hit) => hit.entryId === mixedId));
		assert.ok(toolsDetails.items.some((hit) => hit.entryId === resultId));
		assert.equal(toolsDetails.items.some((hit) => hit.entryId === olderId), false);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: maintenanceQuery, limit: 10, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("conversation maintenance search complete"),
		]);
		await session.prompt("exclude maintenance tool echo from conversation");
		const conversationMaintenance = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(conversationMaintenance);
		assert.deepEqual((conversationMaintenance.message as { details: { items: unknown[] } }).details.items, []);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: maintenanceQuery, limit: 10, filter: { includeMaintenance: true } })),
			fauxAssistantMessage("all scope search complete"),
		]);
		await session.prompt("search all maintenance evidence");
		const allResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(allResult);
		const allDetails = (allResult.message as { details: { filter: { includeMaintenance: boolean }; items: Array<{ entryId: string }> } }).details;
		assert.equal(allDetails.filter.includeMaintenance, true);
		assert.ok(allDetails.items.some((hit) => hit.entryId === mixedId));
		assert.ok(allDetails.items.some((hit) => hit.entryId === maintenanceId));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_search shares a bounded snippet budget across matching entries", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const query = "snippet-budget-sentinel";
		for (let index = 0; index < 3; index++) {
			sessionManager.appendMessage({ role: "user", content: `${query}-${index} ${"x".repeat(3_000)}`, timestamp: Date.now() });
		}
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query, limit: 3, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("bounded snippet search complete"),
		]);
		await session.prompt("find the bounded snippet entries");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(result);
		const items = (result.message as { details: { items: Array<{ snippet: string; matchOffset: number }> } }).details.items;
		assert.equal(items.length, 3);
		assert.ok(items.every((hit) => hit.snippet.length <= 300));
		assert.ok(items.every((hit) => hit.matchOffset >= 0));

		const longQuery = "q".repeat(3_000);
		sessionManager.appendMessage({ role: "user", content: `${longQuery}-long-query-entry`, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: longQuery, limit: 1, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("long query snippet search complete"),
		]);
		await session.prompt("find the long query entry");
		const longResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(longResult);
		const longHits = (longResult.message as { details: { items: Array<{ snippet: string }> } }).details.items;
		assert.equal(longHits.length, 1);
		assert.ok(longHits[0].snippet.length <= 300);

		const utf8Query = "é".repeat(4_090);
		const olderUtf8Id = sessionManager.appendMessage({ role: "user", content: `${utf8Query} utf8-older`, timestamp: Date.now() });
		const newerUtf8Id = sessionManager.appendMessage({ role: "user", content: `${utf8Query} utf8-newer`, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: utf8Query, limit: 1, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("long UTF-8 query first page complete"),
		]);
		await session.prompt("find the near-limit UTF-8 query entries");
		const utf8First = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(utf8First);
		const utf8FirstDetails = (utf8First.message as { details: { items: Array<{ entryId: string }>; nextCursor: string | null } }).details;
		assert.equal(utf8FirstDetails.items[0].entryId, newerUtf8Id);
		assert.ok(utf8FirstDetails.nextCursor);
		assert.ok(utf8FirstDetails.nextCursor.length <= 1_024);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query: utf8Query, cursor: utf8FirstDetails.nextCursor, limit: 1, filter: { kinds: ["user_input","assistant_text"] } })),
			fauxAssistantMessage("long UTF-8 query continuation complete"),
		]);
		await session.prompt("continue the near-limit UTF-8 query page");
		const utf8Second = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(utf8Second);
		const utf8SecondDetails = (utf8Second.message as { details: { items: Array<{ entryId: string }> } }).details;
		assert.equal(utf8SecondDetails.items[0].entryId, olderUtf8Id);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_search keeps a window-filtered cursor stable across a later compaction", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false, [], 2_000);
	try {
		const query = "window-page-sentinel";
		faux.setResponses([fauxAssistantMessage("window seed complete")]);
		await session.prompt("seed before the first compaction");
		sessionManager.appendMessage({ role: "user", content: "f".repeat(10_000), timestamp: Date.now() });
		await session.compact();
		const firstCompaction = sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(firstCompaction);
		const firstWindowId = (firstCompaction.details as { windowId: string }).windowId;
		sessionManager.appendMessage({ role: "user", content: "work before the captured page " + "p".repeat(8_000), timestamp: Date.now() });
		const olderId = sessionManager.appendMessage({ role: "user", content: `${query} older`, timestamp: Date.now() });
		const newerId = sessionManager.appendMessage({ role: "user", content: `${query} newer `.repeat(40), timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query, limit: 1, filter: { kinds: ["user_input","assistant_text"], windowIds: [firstWindowId] } })),
			fauxAssistantMessage("first page complete"),
		]);
		await session.prompt("lookup the captured window page");
		const first = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(first);
		const firstDetails = (first.message as { details: { items: Array<{ entryId: string; windowId: string }>; nextCursor: string | null } }).details;
		assert.equal(firstDetails.items[0].entryId, newerId);
		assert.ok(firstDetails.nextCursor);

		sessionManager.appendMessage({ role: "user", content: "post-page work", timestamp: Date.now() });
		await session.compact();
		const laterCompaction = sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(laterCompaction);
		const branchAfterCompaction = sessionManager.getBranch();
		const olderIndex = branchAfterCompaction.findIndex((entry) => entry.id === olderId);
		const laterCompactionIndex = branchAfterCompaction.findIndex((entry) => entry.id === laterCompaction.id);
		const laterFirstKeptIndex = branchAfterCompaction.findIndex((entry) => entry.id === laterCompaction.firstKeptEntryId);
		assert.ok(olderIndex >= laterFirstKeptIndex && olderIndex < laterCompactionIndex, `the later compaction must retain the pending older match: ${JSON.stringify({ olderIndex, laterFirstKeptIndex, laterCompactionIndex })}`);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query, cursor: firstDetails.nextCursor, limit: 10, filter: { kinds: ["user_input","assistant_text"], windowIds: [firstDetails.items[0].windowId] } })),
			fauxAssistantMessage("second page complete"),
		]);
		await session.prompt("continue the captured history page");
		const second = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(second);
		const secondDetails = (second.message as { details: { items: Array<{ entryId: string; windowId: string }> } }).details;
		assert.ok(secondDetails.items.some((hit) => hit.entryId === olderId));
		assert.ok(secondDetails.items.every((hit) => hit.windowId === firstDetails.items[0].windowId));

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_search", { query, cursor: firstDetails.nextCursor, limit: 10, filter: { kinds: ["user_input","assistant_text"], windowIds: [`${firstWindowId}-mismatch`] } })),
			fauxAssistantMessage("mismatched cursor rejected"),
		]);
		await session.prompt("reject the mismatched captured history page");
		const mismatched = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
			.at(-1);
		assert.ok(mismatched);
		assert.equal((mismatched.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((mismatched.message as { content: unknown }).content), /history_cursor_invalid/);
		assert.match(JSON.stringify((mismatched.message as { content: unknown }).content), /call history_search without cursor to start over/);

		const assertInvalidCursor = async (parameters: JsonObject, prompt: string): Promise<void> => {
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_search", parameters)),
				fauxAssistantMessage("invalid cursor case complete"),
			]);
			await session.prompt(prompt);
			const result = messageEntries(sessionManager.getBranch())
				.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_search")
				.at(-1);
			assert.ok(result);
			assert.equal((result.message as { isError: boolean }).isError, true);
			const text = toolResultText(result);
			const prefix = "history_cursor_invalid: ";
			assert.ok(text.startsWith(prefix));
			assert.match(text, /call history_search without cursor to start over/);
		};

		await assertInvalidCursor(
			{ query: `${query}-query-mismatch`, cursor: firstDetails.nextCursor, limit: 10, filter: { kinds: ["user_input","assistant_text"], windowIds: [firstWindowId] } },
			"reject the query-mismatched captured history page",
		);
		await assertInvalidCursor(
			{ query, cursor: firstDetails.nextCursor, limit: 10, filter: { includeMaintenance: true, windowIds: [firstWindowId] } },
			"reject the scope-mismatched captured history page",
		);
		await assertInvalidCursor(
			{ query, cursor: firstDetails.nextCursor, limit: 10, filter: { kinds: ["user_input"], windowIds: [firstWindowId] } },
			"reject the role-mismatched captured history page",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_read renders only the requested entry body", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, session, sessionManager } = await createFixture(false);
	try {
		const targetId = sessionManager.appendMessage({ role: "user", content: "direct-read-target", timestamp: Date.now() });
		sessionManager.appendMessage({ role: "user", content: "unrelated-body-must-not-be-rendered", timestamp: Date.now() });
		const guardedBranch = sessionManager.getBranch().map((entry) => {
			if (entry.id === targetId || entry.type !== "message") return entry;
			const guarded = { ...entry };
			Object.defineProperty(guarded, "message", {
				configurable: true,
				get() {
					throw new Error("unrelated body rendered");
				},
			});
			return guarded;
		});
		const manager = sessionManager as unknown as { getBranch: () => SessionEntry[] };
		const originalGetBranch = manager.getBranch.bind(sessionManager);
		manager.getBranch = () => guardedBranch;
		try {
			const historyRead = session.getToolDefinition("history_read");
			assert.ok(historyRead);
			const result = await historyRead.execute("direct-read", { entryId: targetId, offset: 0, length: 128 }, undefined, undefined, { sessionManager } as never);
			assert.match(JSON.stringify(result.content), /direct-read-target/);
		} finally {
			manager.getBranch = originalGetBranch;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_search renders only bodies in the selected scope", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, session, sessionManager } = await createFixture(false);
	try {
		const conversationQuery = "guarded-conversation-body-sentinel";
		const toolsQuery = "guarded-tools-result-sentinel";
		const conversationTargetId = sessionManager.appendMessage({ role: "user", content: conversationQuery, timestamp: Date.now() });
		const excludedToolResultId = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "guarded-excluded-call",
			toolName: "ordinary_tool",
			content: [{ type: "text", text: "excluded ordinary tool result body" }],
			isError: false,
			timestamp: Date.now(),
		});
		const assistantId = sessionManager.appendMessage(
			fauxAssistantMessage([
				{ type: "text", text: "assistant conversation body" },
				fauxThinking("assistant thinking body must not be read"),
				fauxToolCall("ordinary_tool", { secret: "assistant tool arguments must not be read" }, { id: "guarded-assistant-call" }),
			]),
		);
		const toolsTargetId = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "guarded-target-call",
			toolName: "ordinary_tool",
			content: [{ type: "text", text: toolsQuery }],
			isError: false,
			timestamp: Date.now(),
		});
		const unrelatedConversationId = sessionManager.appendMessage({ role: "user", content: "unrelated conversation body", timestamp: Date.now() });
		const branch = sessionManager.getBranch();
		const guardContent = (entry: SessionEntry, message = "excluded message body rendered"): SessionEntry => {
			if (entry.type !== "message") return entry;
			const guardedMessage = { ...(entry.message as any) } as Record<string, unknown>;
			Object.defineProperty(guardedMessage, "content", {
				configurable: true,
				get() {
					throw new Error(message);
				},
			});
			return { ...entry, message: guardedMessage } as unknown as SessionEntry;
		};
		const guardAssistantBlocks = (entry: SessionEntry): SessionEntry => {
			if (entry.type !== "message" || entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) return entry;
			const content = entry.message.content.map((block: any) => {
				if (block?.type !== "thinking" && block?.type !== "toolCall") return block;
				const guardedBlock = { ...block } as Record<string, unknown>;
				const property = block.type === "thinking" ? "thinking" : "arguments";
				Object.defineProperty(guardedBlock, property, {
					configurable: true,
					get() {
						throw new Error(`excluded assistant ${property} rendered`);
					},
				});
				return guardedBlock;
			});
			return { ...entry, message: { ...entry.message, content } } as SessionEntry;
		};
		const conversationGuardedBranch = branch.map((entry) => {
			if (entry.id === excludedToolResultId) return guardContent(entry, "excluded ordinary tool result body rendered");
			if (entry.id === assistantId) return guardAssistantBlocks(entry);
			return entry;
		});
		const toolsGuardedBranch = branch.map((entry) => entry.id === unrelatedConversationId ? guardContent(entry, "unrelated conversation body rendered") : entry);
		const manager = sessionManager as unknown as { getBranch: () => SessionEntry[] };
		const originalGetBranch = manager.getBranch.bind(sessionManager);
		const historySearch = session.getToolDefinition("history_search");
		assert.ok(historySearch);
		try {
			manager.getBranch = () => conversationGuardedBranch;
			const conversationResult = await historySearch.execute(
				"guarded-conversation",
				{ query: conversationQuery, filter: { kinds: ["user_input","assistant_text"] } },
				undefined,
				undefined,
				{ sessionManager } as never,
			);
			const conversationHits = (conversationResult as { details: { items: Array<{ entryId: string }> } }).details.items;
			assert.deepEqual(conversationHits.map((hit) => hit.entryId), [conversationTargetId]);

			manager.getBranch = () => toolsGuardedBranch;
			const toolsResult = await historySearch.execute(
				"guarded-tools",
				{ query: toolsQuery, filter: { kinds: ["tool_call","tool_result"] } },
				undefined,
				undefined,
				{ sessionManager } as never,
			);
			const toolsHits = (toolsResult as { details: { items: Array<{ entryId: string }> } }).details.items;
			assert.deepEqual(toolsHits.map((hit) => hit.entryId), [toolsTargetId]);
		} finally {
			manager.getBranch = originalGetBranch;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_read contentIndex returns one normalized image at its original content index", { timeout: 10_000 }, async () => {
	const fixture = await createFixture(true);
	try {
		const { faux, session, sessionManager } = fixture;
		const sourceContent = [
			{ type: "text" as const, text: "image source prefix" },
			{ type: "text" as const, text: "image source gap" },
			{ type: "text" as const, text: "image source third block" },
			{ type: "image" as const, mimeType: "image/png", data: BLUE_3X2_PNG },
		];
		const sourceEntryId = sessionManager.appendMessage({ role: "user", content: sourceContent, timestamp: Date.now() });
		let providerContext: Context | undefined;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: sourceEntryId, contentIndex: 3, view: "image" }), { stopReason: "toolUse" }),
			(context) => {
				providerContext = context;
				return fauxAssistantMessage("image selected");
			},
		]);
		await session.prompt("read the selected image");
		assert.ok(providerContext);
		const result = messageEntries(sessionManager.getBranch()).filter(
			(entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read",
		).at(-1);
		assert.ok(result);
		const resultMessage = result.message as { content: unknown; details?: Record<string, unknown> };
		assert.ok(Array.isArray(resultMessage.content));
		const resultImage = resultMessage.content.find((block) => block && typeof block === "object" && (block as { type?: string }).type === "image") as { type: string; mimeType: string; data: string } | undefined;
		assert.ok(resultImage);
		assert.equal(resultImage.mimeType, "image/png");
		assert.equal(resultMessage.details?.contentIndex, 3);
		assert.equal(resultMessage.details?.reference, "pi://entry/" + sourceEntryId + "/content/3");
		assert.equal(resultMessage.details?.sourceDecodedBytes, Buffer.from(BLUE_3X2_PNG, "base64").length);
		assert.equal("width" in resultMessage.details!, false);
		const providerToolResult = providerContext.messages.find(
			(message) => message.role === "toolResult" && message.toolCallId === (result.message as { toolCallId: string }).toolCallId,
		);
		assert.ok(providerToolResult);
		assert.ok(Array.isArray(providerToolResult.content));
		assert.equal(providerToolResult.content.filter((block) => block.type === "image").length, 1);
		const sourceEntry = sessionManager.getEntry(sourceEntryId);
		assert.ok(sourceEntry?.type === "message");
		assert.deepEqual((sourceEntry.message as { content: unknown }).content, sourceContent);
		const resizedContent = [{ type: "image" as const, mimeType: "image/png", data: highEntropyPng(2_500, 10) }];
		const resizedEntryId = sessionManager.appendMessage({ role: "user", content: resizedContent, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: resizedEntryId, contentIndex: 0, view: "image" })),
			fauxAssistantMessage("resized image complete"),
		]);
		await session.prompt("read resized image");
		const resizedResult = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(resizedResult);
		const resizedImage = (resizedResult.message as any).content.find((block: any) => block.type === "image");
		assert.ok(resizedImage);
		assert.notEqual(resizedImage.data, resizedContent[0].data, "Pi normalizes the result");
		assert.deepEqual((sessionManager.getEntry(resizedEntryId) as { type: "message"; message: { content: unknown } }).message.content, resizedContent);
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

test("history_read image resolves a custom-message payload reference", { timeout: 15_000 }, async () => {
	const fixture = await createFixture(false);
	try {
		const { faux, session, sessionManager } = fixture;
		const customContent = [
			{ type: "text" as const, text: "custom image prefix" },
			{ type: "image" as const, mimeType: "image/png", data: BLUE_3X2_PNG },
			{ type: "text" as const, text: "custom image suffix" },
		];
		const customEntryId = sessionManager.appendCustomMessageEntry("test/custom-image", customContent, false, { source: "fixture" });
		let providerContext: Context | undefined;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: customEntryId, contentIndex: 1, view: "image" })),
			(context) => {
				providerContext = context;
				return fauxAssistantMessage("custom image read complete");
			},
		]);
		await session.prompt("read the custom-message image");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(result);
		const resultMessage = result.message as { content: unknown; details: { entryId: string; contentIndex: number; reference: string; role: string } };
		assert.equal(resultMessage.details.entryId, customEntryId);
		assert.equal(resultMessage.details.contentIndex, 1);
		assert.equal(resultMessage.details.reference, "pi://entry/" + customEntryId + "/content/1");
		assert.equal(resultMessage.details.role, "custom_message");
		assert.ok(Array.isArray(resultMessage.content));
		assert.equal(resultMessage.content.filter((block) => block && typeof block === "object" && (block as { type?: string }).type === "image").length, 1);
		assert.ok(providerContext);
		const providerResult = providerContext.messages.find(
			(message) => message.role === "toolResult" && message.toolCallId === (result.message as { toolCallId: string }).toolCallId,
		);
		assert.ok(providerResult);
		assert.ok(Array.isArray(providerResult.content));
		assert.equal(providerResult.content.filter((block: { type?: string }) => block.type === "image").length, 1);
		const customEntry = sessionManager.getEntry(customEntryId);
		assert.ok(customEntry?.type === "custom_message");
		assert.deepEqual(customEntry.content, customContent);
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

test("history_read image reports an off-branch source reference", { timeout: 15_000 }, async () => {
	const fixture = await createFixture(false);
	try {
		const { faux, session, sessionManager } = fixture;
		const sourceEntryId = sessionManager.appendMessage({
			role: "user",
			content: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }],
			timestamp: Date.now(),
		});
		sessionManager.resetLeaf();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: sourceEntryId, contentIndex: 0, view: "image" })),
			fauxAssistantMessage("off-branch image validation complete"),
		]);
		await session.prompt("read an image from another branch");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(result);
		assert.equal((result.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((result.message as { content: unknown }).content), new RegExp("pi://entry/" + sourceEntryId + "/content/0"));
		assert.equal(JSON.stringify((result.message as { content: unknown }).content).includes('"type":"image"'), false);
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

test("Pi normalizes high-entropy images returned unchanged by history_read", { timeout: 30_000 }, async () => {
	const fixture = await createFixture(true);
	try {
		const { faux, session, sessionManager } = fixture;
		const sourceData = highEntropyPng(1_200, 1_200);
		assert.ok(sourceData.length > 4.5 * 1024 * 1024);
		const sourceContent = [{ type: "image" as const, mimeType: "image/png", data: sourceData }];
		const sourceEntryId = sessionManager.appendMessage({ role: "user", content: sourceContent, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: sourceEntryId, contentIndex: 0, view: "image" })),
			fauxAssistantMessage("high entropy image normalized"),
		]);
		await session.prompt("normalize a high entropy image");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(result);
		const resultMessage = result.message as { content: unknown; details: { normalizedEncodedBytes: number; width: number; height: number } };
		assert.ok(Array.isArray(resultMessage.content));
		assert.ok(resultMessage.content.some((block) => block && typeof block === "object" && (block as { type?: string }).type === "image"), JSON.stringify(resultMessage.content).slice(0, 400));
		const image = resultMessage.content.find((block: any) => block.type === "image") as { data: string };
		assert.ok(image.data.length < sourceData.length);
		const sourceEntry = sessionManager.getEntry(sourceEntryId);
		assert.ok(sourceEntry?.type === "message");
		assert.equal((sourceEntry.message as { content: Array<{ data?: string }> }).content[0].data, sourceData);
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
	}
});

test("history_read image errors remain explicit and source-bearing", { timeout: 15_000 }, async () => {
	const previousReadLimit = process.env.LEDGER_CONTEXT_READ_TOKENS;
	const fixture = await createFixture(false);
	try {
		const { faux, session, sessionManager } = fixture;
		const validContent = [
			{ type: "text" as const, text: "valid image prefix" },
			{ type: "text" as const, text: "valid image gap" },
			{ type: "image" as const, mimeType: "image/png", data: RED_2X2_PNG },
		];
		const validEntryId = sessionManager.appendMessage({ role: "user", content: validContent, timestamp: Date.now() });
		const invalidContent = [
			{ type: "text" as const, text: "invalid image prefix" },
			{ type: "image" as const, mimeType: "image/png", data: "not-valid-base64!" },
		];
		const invalidEntryId = sessionManager.appendMessage({ role: "user", content: invalidContent, timestamp: Date.now() });
		const runRead = async (params: JsonObject, prompt: string) => {
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_read", params)),
				fauxAssistantMessage("image validation complete"),
			]);
			await session.prompt(prompt);
			return messageEntries(sessionManager.getBranch())
				.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
				.at(-1);
		};
		const conflict = await runRead({ entryId: validEntryId, view: "image", contentIndex: 2, offset: 0 }, "read image with conflicting text offset");
		assert.ok(conflict);
		assert.equal((conflict.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((conflict.message as { content: unknown }).content), new RegExp("pi://entry/" + validEntryId + "/content/2"));
		assert.equal(JSON.stringify((conflict.message as { content: unknown }).content).includes('"type":"image"'), false);
		const invalid = await runRead({ entryId: invalidEntryId, view: "image", contentIndex: 1 }, "read invalid image bytes");
		assert.ok(invalid);
		assert.equal((invalid.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((invalid.message as { content: unknown }).content), new RegExp("pi://entry/" + invalidEntryId + "/content/1"));
		assert.equal(JSON.stringify((invalid.message as { content: unknown }).content).includes('"type":"image"'), false);
		const missing = await runRead({ entryId: validEntryId, view: "image", contentIndex: 99 }, "read missing image block");
		assert.ok(missing);
		assert.equal((missing.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((missing.message as { content: unknown }).content), new RegExp("pi://entry/" + validEntryId + "/content/99"));
		process.env.LEDGER_CONTEXT_READ_TOKENS = "256";
		const readLimited = await runRead({ entryId: validEntryId, view: "image", contentIndex: 2 }, "read image over the history output budget");
		assert.ok(readLimited);
		assert.equal((readLimited.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((readLimited.message as { content: unknown }).content), new RegExp("pi://entry/" + validEntryId + "/content/2"));
		assert.equal(JSON.stringify((readLimited.message as { content: unknown }).content).includes('"type":"image"'), false);
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
		if (previousReadLimit === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS;
		else process.env.LEDGER_CONTEXT_READ_TOKENS = previousReadLimit;
	}
	const textFixture = await createFixture(false, [], 70, { modelInput: ["text"] });
	try {
		const { faux, session, sessionManager } = textFixture;
		const sourceContent = [{ type: "image" as const, mimeType: "image/png", data: RED_2X2_PNG }];
		const sourceEntryId = sessionManager.appendMessage({ role: "user", content: sourceContent, timestamp: Date.now() });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: sourceEntryId, contentIndex: 0, view: "image" })),
			fauxAssistantMessage("vision capability validation complete"),
		]);
		await session.prompt("read image without vision input");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(result);
		assert.equal((result.message as { isError: boolean }).isError, true);
		assert.match(JSON.stringify((result.message as { content: unknown }).content), new RegExp("pi://entry/" + sourceEntryId + "/content/0"));
		assert.equal(JSON.stringify((result.message as { content: unknown }).content).includes('"type":"image"'), false);
	} finally {
		rmSync(textFixture.root, { recursive: true, force: true });
	}
});

test("history_read image results preserve every image and the complete mixed tool protocol", { timeout: 15_000 }, async () => {
	const previousReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
	process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "512";
	const largePayload = (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "large_payload",
			label: "Large payload",
			description: "Returns a large ordinary result for mixed image budget coverage.",
			parameters: Type.Object({}),
			executionMode: "parallel",
			execute: async () => ({ content: [{ type: "text", text: "mixed-large-result:" + "m".repeat(60_000) }], details: {} }),
		});
	};
	const fixture = await createFixture(false, [largePayload], 4_096, {
		contextWindow: 4_096,
		maxTokens: 128,
		reserveTokens: 0,
		compactionEnabled: false,
		extraToolNames: ["large_payload"],
	});
	try {
		const { faux, session, sessionManager } = fixture;
		const fixedTokens = conservativeContextTokens({ messages: [], systemPrompt: session.systemPrompt }, session, 512);
		await session.setModel({ ...faux.getModel(), contextWindow: fixedTokens + 2100 });
		const redEntryId = sessionManager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }], timestamp: Date.now() });
		const blueEntryId = sessionManager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: BLUE_3X2_PNG }], timestamp: Date.now() });
		let providerContext: Context | undefined;
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("history_read", { entryId: redEntryId, contentIndex: 0, view: "image" }, { id: "mixed-red-call" }),
				fauxToolCall("history_read", { entryId: blueEntryId, contentIndex: 0, view: "image" }, { id: "mixed-blue-call" }),
				fauxToolCall("large_payload", {}, { id: "mixed-large-call" }),
			], { stopReason: "toolUse" }),
			(context) => {
				providerContext = context;
				return fauxAssistantMessage("mixed image budget complete");
			},
		]);
		const latestUserText = "latest mixed image user: " + "u".repeat(1_200);
		await session.prompt(latestUserText);
		assert.ok(providerContext);
		const messages = providerContext.messages as Array<{ role?: string; toolCallId?: string; content?: unknown; isError?: boolean }>;
		const blocks = (message: { content?: unknown }): Array<{ type?: string }> => Array.isArray(message.content) ? message.content as Array<{ type?: string }> : [];
		const assistantIndex = messages.findIndex(
			(message) => message.role === "assistant" && blocks(message).some((block) => block.type === "toolCall"),
		);
		assert.ok(assistantIndex >= 0);
		const latestUserMessage = messages.find((message) => message.role === "user" && JSON.stringify(message.content).includes("latest mixed image user"));
		assert.ok(latestUserMessage);
		assert.match(JSON.stringify(latestUserMessage.content), /latest mixed image user/);
		const resultMessages = ["mixed-red-call", "mixed-blue-call", "mixed-large-call"].map((toolCallId) => {
			const result = messages.find((message, index) => index > assistantIndex && message.role === "toolResult" && message.toolCallId === toolCallId);
			assert.ok(result);
			return result;
		});
		const imageResults = resultMessages.filter((message) => blocks(message).some((block) => block.type === "image"));
		assert.equal(imageResults.length, 2);
		assert.ok(resultMessages.every((message) => message.isError === false));
		const largeResultMessage = resultMessages.find((message) => message.toolCallId === "mixed-large-call");
		assert.ok(largeResultMessage);
		const sourceResult = messageEntries(sessionManager.getBranch()).find((entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "mixed-large-call");
		assert.ok(sourceResult);
		assert.match(toolResultText(sourceResult), /mixed-large-result/);
		assert.ok(JSON.stringify(largeResultMessage.content).includes("mixed-large-result") || JSON.stringify(largeResultMessage.content).includes(`pi://entry/${sourceResult.id}`));
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
		if (previousReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
		else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = previousReserve;
	}
});

test("history_read image remains in the immediate provider request across native compaction", { timeout: 15_000 }, async () => {
	const previousReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
	const previousSoftReminder = process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
	const previousUrgentReminder = process.env.LEDGER_CONTEXT_URGENT_TOKENS;
	process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "256";
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "2";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "1";
	let firstToolStarted = () => {};
	const firstToolStartedPromise = new Promise<void>((resolve) => {
		firstToolStarted = resolve;
	});
	let releaseFirstTool = () => {};
	const firstToolReleased = new Promise<void>((resolve) => {
		releaseFirstTool = resolve;
	});
	let toolCalls = 0;
	const stagedTool = (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "staged_result",
			label: "Staged result",
			description: "Returns a small first result and a large second result for image compaction coverage.",
			parameters: Type.Object({}),
			executionMode: "sequential",
			execute: async () => {
				toolCalls++;
				if (toolCalls === 1) {
					firstToolStarted();
					await firstToolReleased;
					return { content: [{ type: "text", text: "native-image-first-tool-result" }], details: {} };
				}
				return { content: [{ type: "text", text: "native-image-second-tool-result:" + "x".repeat(8_000) }], details: {} };
			},
		});
	};
	const fixture = await createFixture(true, [stagedTool], 4_000, {
		contextWindow: 8_192,
		maxTokens: 100,
		reserveTokens: 4_192,
		extraToolNames: ["staged_result"],
	});
	try {
		const { faux, session, sessionManager } = fixture;
		const sourceContent = [
			{ type: "text" as const, text: "native image source" },
			{ type: "text" as const, text: "native image gap" },
			{ type: "text" as const, text: "native image third" },
			{ type: "image" as const, mimeType: "image/png", data: RED_2X2_PNG },
		];
		const sourceEntryId = sessionManager.appendMessage({ role: "user", content: sourceContent, timestamp: Date.now() });
		await session.reload();
		const providerContexts: Context[] = [];
		faux.setResponses([
			fauxAssistantMessage("native image old seed:" + "a".repeat(4_000)),
			fauxAssistantMessage("native image recent seed:" + "b".repeat(4_000)),
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage(fauxToolCall("staged_result", {}, { id: "native-image-first-call" }), { stopReason: "toolUse" });
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage([
					fauxToolCall("history_read", { entryId: sourceEntryId, contentIndex: 3, view: "image" }, { id: "native-history-image-call" }),
					fauxToolCall("staged_result", {}, { id: "native-image-second-call" }),
				], { stopReason: "toolUse" });
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage("native image compaction resumed");
			},
		]);
		await session.prompt("native image old seed request");
		await session.prompt("native image recent seed request");
		const promptPromise = session.prompt("native image compaction request");
		await firstToolStartedPromise;
		await session.steer("native image steering correction");
		releaseFirstTool();
		await promptPromise;
		assert.equal(providerContexts.length, 3, "native compaction must make a provider request after the image result");
		const resumedContext = providerContexts.at(-1)!;
		const imageResult = resumedContext.messages.find(
			(message) => message.role === "toolResult" && message.toolCallId === "native-history-image-call",
		);
		assert.ok(imageResult);
		assert.ok(Array.isArray(imageResult.content));
		assert.equal(imageResult.content.filter((block) => block.type === "image").length, 1);
		assert.match(JSON.stringify(imageResult.content), new RegExp("pi://entry/" + sourceEntryId + "/content/3"));
		const branch = sessionManager.getBranch();
		const persistedResult = messageEntries(branch).find(
			(entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "native-history-image-call",
		);
		assert.ok(persistedResult);
		const persistedResultIndex = branch.findIndex((entry) => entry.id === persistedResult.id);
		const compaction = branch.filter((entry) => entry.type === "compaction").find((candidate) => {
			const candidateIndex = branch.findIndex((entry) => entry.id === candidate.id);
			const firstKeptIndex = branch.findIndex((entry) => entry.id === candidate.firstKeptEntryId);
			return candidateIndex > persistedResultIndex && firstKeptIndex >= 0 && persistedResultIndex >= firstKeptIndex;
		});
		assert.ok(compaction, "the image result must be inside a native retained range");
		const sourceEntry = sessionManager.getEntry(sourceEntryId);
		assert.ok(sourceEntry?.type === "message");
		assert.deepEqual((sourceEntry.message as { content: unknown }).content, sourceContent);
	} finally {
		rmSync(fixture.root, { recursive: true, force: true });
		if (previousReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
		else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = previousReserve;
		if (previousSoftReminder === undefined) delete process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
		else process.env.LEDGER_CONTEXT_REMINDER_TOKENS = previousSoftReminder;
		if (previousUrgentReminder === undefined) delete process.env.LEDGER_CONTEXT_URGENT_TOKENS;
		else process.env.LEDGER_CONTEXT_URGENT_TOKENS = previousUrgentReminder;
	}
});

test("history payload references keep image data out of text results", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		faux.setResponses([fauxAssistantMessage("image recorded")]);
		await session.prompt("attach image evidence", {
			images: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }],
		});
		const imageUser = messageEntries(sessionManager.getBranch()).find((entry) => entry.message.role === "user");
		assert.ok(imageUser);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: imageUser.id })),
			fauxAssistantMessage("image history read complete"),
		]);
		await session.prompt("read image metadata");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(result);
		const message = result.message as { content: unknown; details: { payloads: Array<{ mimeType: string; bytes: number; reference: string }> } };
		const storedImage = imageUser.message.role === "user" && Array.isArray(imageUser.message.content) ? imageUser.message.content.find((block) => block.type === "image") : undefined;
		assert.ok(storedImage);
		assert.equal(JSON.stringify(message.content).includes(storedImage.data), false);
		assert.deepEqual(message.details.payloads[0], {
			kind: "image",
			mimeType: "image/png",
			bytes: Buffer.from(storedImage.data, "base64").length,
			reference: `pi://entry/${imageUser.id}/content/1`,
		});
		assert.match(JSON.stringify(message.content), /image\/png/);
		assert.match(JSON.stringify(message.content), /pi:\/\/entry/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_read accepts safe offsets beyond one million on long entries", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const largeText = "x".repeat(1_100_000);
		const largeEntryId = sessionManager.appendMessage({ role: "user", content: largeText, timestamp: Date.now() });
		const offset = 1_050_000;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("history_read", { entryId: largeEntryId, offset, length: 16 })),
			fauxAssistantMessage("large offset read complete"),
		]);
		await session.prompt("read a long history entry");
		const result = messageEntries(sessionManager.getBranch())
			.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
			.at(-1);
		assert.ok(result);
		const details = (result.message as { details: { entryId: string; offset: number; length: number; nextOffset: number | null } }).details;
		assert.equal(details.entryId, largeEntryId);
		assert.equal(details.offset, offset);
		assert.equal(details.length, 16);
		assert.equal(details.nextOffset, offset + 16);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("history_read nextOffset reconstructs the complete rendered entry", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const sourceText = "long-history-fragment-".repeat(400);
		const sourceEntryId = sessionManager.appendMessage({ role: "user", content: sourceText, timestamp: Date.now() });
		const expected = `[entry ${sourceEntryId}] user\n${sourceText}`;
		let offset = 0;
		let reconstructed = "";
		let finished = false;
		for (let page = 0; page < 40; page++) {
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("history_read", { entryId: sourceEntryId, offset, length: 600 })),
				fauxAssistantMessage(`history read page ${page + 1} complete`),
			]);
			await session.prompt(`read rendered entry page ${page + 1}`);
			const result = messageEntries(sessionManager.getBranch())
				.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "history_read")
				.at(-1);
			assert.ok(result);
			const details = (result.message as { details: { entryId: string; offset: number; text: string; nextOffset: number | null; totalLength: number } }).details;
			assert.equal(details.entryId, sourceEntryId);
			assert.equal(details.offset, offset);
			reconstructed += details.text;
			assertHistoryOutputWithinTokens(result);
			if (details.nextOffset === null) {
				assert.equal(offset + details.text.length, details.totalLength);
				finished = true;
				break;
			}
			assert.equal(details.nextOffset, offset + details.text.length);
			offset = details.nextOffset;
		}
		assert.equal(finished, true);
		assert.equal(reconstructed, expected);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("compaction without an agent checkpoint accumulates deltas and preserves the last delta on failure", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, ledgerFaux, session, sessionManager } = await createFixture(true, [], 1, { contextWindow: 16_000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	try {
		faux.setResponses([fauxAssistantMessage("Verified result: operation completed once."), fauxAssistantMessage("Next: inspect the result.")]);
		await session.prompt("Goal: preserve the approved operation.");
		await session.prompt(`Latest constraint: keep Unicode 原文. ${"材料".repeat(3_000)}`);
		const ledger = "Goal: preserve the approved operation. Verified: operation completed once. Next: inspect the result. Skills: none. Earlier omitted evidence needs history_read.";
		ledgerFaux.setResponses([(context, options, _state, model) => {
			const systemPrompt = getCurrentSystemPrompt(context.messages);
			assert.equal(getCurrentTools(context.messages).length, 0);
			assert.ok(options?.timeoutMs && options.timeoutMs > 0, "delta inherits the main request timeout");
			assert.equal(options?.maxRetries, 0);
			assert.match(systemPrompt, /current window/);
			const input = context.messages.reduce((sum, message) => sum + estimateTokens(message), 0) + textTokenEstimate(systemPrompt);
			assert.ok(input + (options?.maxTokens ?? 0) <= model.contextWindow);
			assert.match(JSON.stringify(context.messages), /Latest constraint/);
			assert.match(JSON.stringify(context.messages), /pi:\/\/entry\//);
			return fauxAssistantMessage(ledger);
		}]);
		await session.compact();
		assert.equal(ledgerFaux.state.callCount, 1);
		const checkpoint = latestCompaction(sessionManager.getBranch());
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
		assert.equal(generatedDelta(checkpoint).ledger, ledger);
		assert.equal((checkpoint.details as LedgerCompactionDetails).checkpointEntryId, null);
		assert.match(checkpoint.summary, /^## Changes after the checkpoint\n.*operation completed once/m);
		assert.match(latestCompaction(sessionManager.getBranch()).summary, /operation completed once/);
		const reopened = SessionManager.open(sessionManager.getSessionFile()!);
		assert.equal(latestCompaction(reopened.getBranch()).id, checkpoint.id);
		const position = (checkpoint.details as LedgerCompactionDetails).snapshotPosition;
		const branch = sessionManager.getBranch();
		assert.equal(branch[position.branchDepth - 1].id, position.entryId);
		assert.equal(branch.findIndex((entry) => entry.id === checkpoint.id), position.branchDepth);
		faux.setResponses([fauxAssistantMessage("Verified: final result is now complete.")]);
		await session.prompt("Continue after the generated checkpoint.");
		ledgerFaux.setResponses([(context) => {
			assert.match(JSON.stringify(context.messages), /## Previous delta.*operation completed once/);
			assert.match(JSON.stringify(context.messages), /final result is now complete/);
			assert.match(JSON.stringify(context.messages), /Preserve the final result/);
			return fauxAssistantMessage("Verified: final result complete. Preserve the original constraints.");
		}]);
		await session.compact("Preserve the final result");
		assert.equal(ledgerFaux.state.callCount, 2);
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
		assert.match(latestCompaction(sessionManager.getBranch()).summary, /final result complete/);
		const refreshed = latestCompaction(sessionManager.getBranch());
		const refreshedRecord = JSON.stringify(generatedDelta(refreshed));
		faux.setResponses([fauxAssistantMessage("Later work after the refreshed checkpoint.")]);
		await session.prompt("Continue again.");
		ledgerFaux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "OpenAI API error (503): service unavailable" })));
		await session.compact();
		assert.equal(ledgerFaux.state.callCount, 5);
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
		const fallback = latestCompaction(sessionManager.getBranch());
		assert.match(fallback.summary, /Delta update failed/);
		assert.deepEqual((fallback.details as LedgerCompactionDetails).delta, { status: "stale", sourceCompactionEntryId: refreshed.id });
		assert.equal(JSON.stringify(generatedDelta(refreshed)), refreshedRecord);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("tool images retain Pi's native provider payload", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(false);
	try {
		const image = { type: "input_image", image_url: `data:image/png;base64,${RED_2X2_PNG}`, detail: "auto" };
		const payload = { model: "wire-test", input: [
			{ type: "function_call_output", call_id: "first", output: [{ type: "input_text", text: "evidence" }, image, image] },
			{ type: "function_call_output", call_id: "second", output: "plain result" },
			{ type: "custom_tool_call_output", call_id: "third", output: [image] },
			{ role: "assistant", content: "next message" },
		] };
		const original = structuredClone(payload);
		await session.setModel({ ...faux.getModel(), api: "openai-responses" });
		faux.setResponses([async (_context, options, _state, model) => {
			const rewritten = await options?.onPayload?.(payload, model);
			assert.deepEqual(payload, original);
			assert.deepEqual(rewritten ?? payload, original);
			return fauxAssistantMessage("wire verified");
		}]);
		await session.prompt("Verify the outgoing payload.");
		assert.match(JSON.stringify(sessionManager.getBranch()), /wire verified/);
		await session.setModel(faux.getModel());
		faux.setResponses([async (_context, options, _state, model) => {
			const unchanged = await options?.onPayload?.(payload, model);
			assert.deepEqual(unchanged ?? payload, original, "other APIs retain their native image handling");
			return fauxAssistantMessage("other API verified");
		}]);
		await session.prompt("Verify the other API.");
		assert.match(JSON.stringify(sessionManager.getBranch()), /other API verified/);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("delta inherits the current main model and native request parameters", async (t) => {
	const requests: Array<{ model: any; context: any; options: any }> = [];
	let mainRequestOptions: ModelsSimpleStreamOptions = {
		transport: "sse", thinkingBudgets: { high: 6_000 }, timeoutMs: 45_000,
		websocketConnectTimeoutMs: 8_000, maxRetryDelayMs: 7_000, cacheRetention: "long",
		headers: { "X-Host-Header": "host-value" }, metadata: { user_id: "host-user" },
		transformHeaders: async (headers) => ({ ...headers, "X-Host-Transformed": "transformed-value" }),
		samplingParams: { temperature: 0.6, host_parameter: "inherited" },
	};
	const inspect = (pi: ExtensionAPI) => pi.on("session_start", (_event, ctx) => {
		const stream = ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
		ctx.modelRegistry.streamSimple = (model, context, options) => {
			if (getCurrentSystemPrompt(normalizeContext(context).messages).startsWith("Write the cumulative changes")) requests.push({ model, context, options });
			return stream(model, context, options);
		};
	});
	const fixture = await createFixture(true, [inspect], 64, {
		compactionEnabled: false, maxTokens: 16_384, requestOptionsReader: () => mainRequestOptions,
	});
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, faux, ledgerFaux, sessionManager } = fixture;
	faux.setResponses([fauxAssistantMessage("First result."), fauxAssistantMessage("Second result.")]);
	await session.prompt("First request.");
	await session.prompt(`Second request ${"x".repeat(800)}`);
	for (const level of ["high", "low"] as const) {
		mainRequestOptions = { ...mainRequestOptions, temperature: level === "high" ? 0.3 : 0.2 };
		const model = { ...faux.getModel(), reasoning: true, maxTokens: level === "high" ? 16_384 : 8_192,
			baseUrl: "http://127.0.0.1:1", thinkingLevelMap: { off: null, low: "low", high: "high" },
			samplingParams: { temperature: 0.4, top_p: 0.8, seed: 42, custom_model_parameter: "inherited" },
			compat: { supportsDeveloperRole: false }, headers: { "X-Model-Header": "inherited" } };
		await session.setModel(model);
		session.setThinkingLevel(level);
		faux.setResponses([fauxAssistantMessage("More work completed.")]);
		await session.prompt(`More work ${"y".repeat(800)}`);
		ledgerFaux.setResponses([(_context, options) => {
			assert.equal(options?.headers?.["X-Host-Header"], "host-value");
			assert.equal(options?.headers?.["X-Host-Transformed"], "transformed-value");
			return fauxAssistantMessage("A small cumulative delta.");
		}]);
		await session.compact("Update the delta.");
		const request = requests.at(-1);
		assert.ok(request, "delta must use the same streamSimple parameter normalization as main requests");
		assert.ok(session.model);
		assert.deepEqual(request.model, session.model);
		assert.equal(request.options.reasoning, level);
		for (const [key, value] of Object.entries(mainRequestOptions)) {
			if (key === "cacheRetention") continue;
			assert.deepEqual(request.options[key], value, key);
		}
		assert.equal(request.options.cacheRetention, "none", "standalone summaries must not inherit persistent cache retention");
		assert.notEqual(request.options.sessionId, sessionManager.getSessionId(), "standalone generation must not replace the main request's routing state");
		assert.doesNotMatch(getCurrentSystemPrompt(normalizeContext(request.context).messages), /\bpi\b/i, "delta system prompt must stay product-neutral");
		assert.equal(request.options.maxTokens, undefined, "the delta text budget must not replace the model generation budget");
		let payload: any;
		await streamSimpleResponses({ ...request.model, api: "openai-responses" }, normalizeContext(request.context), {
			...request.options, apiKey: "local-test", onPayload: (value) => { payload = value; throw new Error("captured before HTTP"); },
		}).result();
		assert.equal(payload.reasoning.effort, level);
		assert.equal(payload.max_output_tokens, model.maxTokens);
		assert.equal(payload.temperature, 0.6, "host sampling parameters override the model defaults through the native adapter");
		assert.equal(payload.top_p, 0.8);
		assert.equal(payload.seed, 42);
		assert.equal(payload.custom_model_parameter, "inherited");
		assert.equal(payload.host_parameter, "inherited");
		assert.equal(payload.input[0].role, "system");
		assert.equal(generatedDelta(latestCompaction(sessionManager.getBranch())).ledger, "A small cumulative delta.");
	}
	assert.equal(requests.length, 2);
});

test("a virtual model selection compacts with the delta sized for and sent to the routed physical model of the effective context", async (t) => {
	const requests: Array<{ model: any; options: any }> = [];
	const inspect = (pi: ExtensionAPI) => pi.on("session_start", (_event, ctx) => {
		const stream = ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
		ctx.modelRegistry.streamSimple = (model, context, options) => {
			if (getCurrentSystemPrompt(normalizeContext(context).messages).startsWith("Write the cumulative changes")) requests.push({ model, options });
			return stream(model, context, options);
		};
	});
	// Credentials the host resolved for the selected (virtual) provider.
	const fixture = await createFixture(true, [inspect], 1, {
		compactionEnabled: false,
		requestOptionsReader: () => ({ transport: "sse", apiKey: "router-key", headers: { Authorization: "Bearer router" }, env: { ROUTER_TOKEN: "router" } }),
	});
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, faux, ledgerFaux, sessionManager, modelRuntime } = fixture;
	// Routing requires credentials for the physical provider; the faux provider has none.
	modelRuntime.hasConfiguredAuth = () => true;
	modelRuntime.registerVirtualModel({
		provider: "router", id: "auto", name: "Auto", contextWindow: 64_000, maxTokens: 4_096, thinkingLevels: ["off", "low", "high"],
		route: () => ({ model: faux.getModel(), thinkingLevel: "off" }),
	});
	const virtual = modelRuntime.getModel("router", "auto");
	assert.ok(virtual);
	await session.setModel(virtual);
	session.setThinkingLevel("low");
	const physical = `${faux.getModel().provider}/${faux.getModel().id}`;
	const retiredResponse = () => ({ ...fauxAssistantMessage("retired model answer"), provider: faux.getModel().provider, model: "retired-model", thinkingLevel: "high" as const });
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "virtual-selection ledger" })), fauxAssistantMessage("saved"), fauxAssistantMessage("work done ".repeat(200))]);
	await session.prompt("Save the state.");
	await session.prompt("Do more work.");
	assert.equal(session.getContextUsage()?.contextWindow, faux.getModel().contextWindow, "Pi reports the routed physical model's limits");
	// A later response omitted from the effective context does not choose the limits.
	sessionManager.appendContextEdit(sessionManager.appendMessage(retiredResponse()), null);
	ledgerFaux.setResponses([fauxAssistantMessage("Virtual-selection delta.")]);
	await session.compact();
	const compaction = latestCompaction(sessionManager.getBranch());
	assert.equal(generatedDelta(compaction).ledger, "Virtual-selection delta.");
	assert.match(compaction.summary, /virtual-selection ledger/);
	assert.equal(`${requests[0].model.provider}/${requests[0].model.id}`, physical);
	assert.equal(requests[0].options.transport, "sse");
	assert.deepEqual([requests[0].options.apiKey, requests[0].options.headers, requests[0].options.env], [undefined, undefined, undefined],
		"credentials for the virtual provider stay off the physical provider's request");

	// A latest response whose provider and ID now name a virtual model, not a physical one, leaves the selection and its thinking level in charge.
	modelRuntime.registerVirtualModel({ provider: faux.getModel().provider, id: "retired-model", name: "Retired", route: () => ({ model: faux.getModel(), thinkingLevel: "off" }) });
	faux.setResponses([fauxAssistantMessage("work done ".repeat(200))]);
	await session.prompt("Do further work.");
	sessionManager.appendMessage(retiredResponse());
	ledgerFaux.setResponses([fauxAssistantMessage("Second virtual-selection delta.")]);
	await session.compact();
	assert.equal(generatedDelta(latestCompaction(sessionManager.getBranch())).ledger, "Second virtual-selection delta.");
	assert.equal(`${requests[1].model.provider}/${requests[1].model.id}`, "router/auto");
	assert.equal(requests[1].options.reasoning, "low");
	assert.equal(requests[1].options.apiKey, "router-key");
	assert.equal(requests.length, 2);
});

test("a virtual model without declared limits compacts before its first response and counts every delta attempt's usage", async (t) => {
	const requests: Array<{ model: string; usage?: Usage }> = [];
	const inspect = (pi: ExtensionAPI) => pi.on("session_start", (_event, ctx) => {
		const stream = ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
		ctx.modelRegistry.streamSimple = (model, context, options) => {
			const result = stream(model, context, options);
			if (!getCurrentSystemPrompt(normalizeContext(context).messages).startsWith("Write the cumulative changes")) return result;
			const request: { model: string; usage?: Usage } = { model: `${model.provider}/${model.id}` };
			requests.push(request);
			const read = result.result.bind(result);
			result.result = async () => { const message = await read(); request.usage = message.usage; return message; };
			return result;
		};
	});
	const fixture = await createFixture(true, [inspect], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, faux, ledgerFaux, sessionManager, modelRuntime } = fixture;
	modelRuntime.hasConfiguredAuth = () => true;
	// Pi records the unset limits as 0 until a routed response supplies the physical model's limits.
	modelRuntime.registerVirtualModel({ provider: "router", id: "auto", name: "Auto", route: () => ({ model: faux.getModel(), thinkingLevel: "off" }) });
	await session.setModel(modelRuntime.getModel("router", "auto")!);
	// An imported conversation: user turns only, no response from any model yet.
	for (const text of ["Imported goal: migrate the API.", "Imported detail: " + "d".repeat(4_000), "Imported next step: run tests."]) {
		sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	}
	ledgerFaux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "OpenAI API error (503): service unavailable" }), fauxAssistantMessage("Cold-start delta.")]);
	await session.compact();
	const compaction = latestCompaction(sessionManager.getBranch());
	assert.equal(generatedDelta(compaction).ledger, "Cold-start delta.");
	assert.deepEqual(requests.map((request) => request.model), ["router/auto", "router/auto"], "the delta request goes through the router");
	const [failed, succeeded] = requests.map((request) => request.usage!);
	assert.ok(failed.totalTokens > 0 && succeeded.totalTokens > 0);
	assert.deepEqual(compaction.usage, {
		input: failed.input + succeeded.input, output: failed.output + succeeded.output, cacheRead: failed.cacheRead + succeeded.cacheRead,
		cacheWrite: failed.cacheWrite + succeeded.cacheWrite, totalTokens: failed.totalTokens + succeeded.totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
});

test("delta failure diagnostics persist without entering model recovery or history output", async (t) => {
	const fixture = await createFixture(true, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, faux, ledgerFaux, sessionManager } = fixture;
	faux.setResponses([fauxAssistantMessage("First result."), fauxAssistantMessage("Second result.")]);
	await session.prompt("First request.");
	await session.prompt(`Second request ${"x".repeat(800)}`);
	ledgerFaux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: 'CLIProxy API error (400): invalid_request_error: DIAGNOSTIC_ONLY thinking.type.disabled; Authorization: Bearer secret-credential; api_key="another-secret"' })]);
	await session.compact();
	const entry = latestCompaction(SessionManager.open(sessionManager.getSessionFile()!).getBranch());
	const failures = (entry.details as LedgerCompactionDetails & { generationFailures?: any[] }).generationFailures;
	assert.equal(failures?.length, 1);
	assert.equal(failures[0].attempt, 1);
	assert.equal(failures[0].stage, "provider");
	assert.equal(failures[0].status, 400);
	assert.equal(failures[0].stopReason, "error");
	assert.match(failures[0].message, /DIAGNOSTIC_ONLY thinking.type.disabled/);
	assert.doesNotMatch(JSON.stringify(failures), /secret-credential|another-secret/);
	assert.doesNotMatch(entry.summary, /DIAGNOSTIC_ONLY/);
	assert.doesNotMatch(JSON.stringify(sessionManager.buildSessionProjection().messages), /DIAGNOSTIC_ONLY/);
	for (const args of [{ entryId: entry.id }, { entryId: entry.id, view: "neighbors" }, { view: "many", items: [{ entryId: entry.id }] }]) {
		const result = await inspectHistory(fixture, "history_read", args);
		assert.doesNotMatch(JSON.stringify(result), /DIAGNOSTIC_ONLY/);
	}
});

test("ledger refresh exhausts invalid outputs and transient errors, but stops on permanent failures", { timeout: 25_000 }, async () => {
	for (const { response, attempts } of [
		{ response: () => { throw new Error("generation request failed"); }, attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "OpenAI API error (400): invalid request; retry after fixing the 503 proxy configuration" }), attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 authentication failed" }), attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "Authentication failed: connection rejected" }), attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "403 unsupported parameter" }), attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 insufficient_quota" }), attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "aborted" }), attempts: 1 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "OpenAI API error (503): service unavailable" }), attempts: 3 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded" }), attempts: 3 },
		{ response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error: ECONNRESET" }), attempts: 3 },
		{ response: fauxAssistantMessage(""), attempts: 3 },
		{ response: fauxAssistantMessage("x".repeat(20_000)), attempts: 3 },
		{ response: fauxAssistantMessage("incomplete", { stopReason: "length" }), attempts: 3 },
		{ response: fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "must not execute" })), attempts: 3 },
	]) {
		const { root, faux, ledgerFaux, session, sessionManager } = await createFixture(true, [], 64, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0 });
		try {
			faux.setResponses([fauxAssistantMessage("First result."), fauxAssistantMessage("Second result.")]);
			await session.prompt("First request.");
			await session.prompt(`Second request ${"x".repeat(800)}`);
			ledgerFaux.setResponses([response, response, response, fauxAssistantMessage("must never reach a fourth attempt")]);
			await session.compact();
			assert.equal(ledgerFaux.state.callCount, attempts);
			const failures = (latestCompaction(sessionManager.getBranch()).details as LedgerCompactionDetails).generationFailures!;
			assert.equal(failures.length, attempts);
			assert.deepEqual(failures.map(failure => failure.attempt), Array.from({ length: attempts }, (_, index) => index + 1));
			assert.ok(failures.every(failure => failure.message.length > 0));
			assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
			assert.match(latestCompaction(sessionManager.getBranch()).summary, /No agent checkpoint/);
			assert.match(latestCompaction(sessionManager.getBranch()).summary, /Delta update failed/);
		} finally {
			session.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}
});

test("ledger refresh shares three attempts across transport and validation failures and saves success once", { timeout: TEST_TIMEOUT_MS }, async () => {
	let requests = 0;
	const throwNetworkError = (pi: ExtensionAPI) => pi.on("session_start", (_event, ctx) => {
		const stream = ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
		ctx.modelRegistry.streamSimple = (...args) => {
			requests++;
			assert.equal(args[2]?.maxRetries, 0);
			assert.ok(args[2]?.timeoutMs && args[2].timeoutMs > 0);
			if (requests === 1) throw new TypeError("fetch failed");
			return stream(...args);
		};
	});
	const { root, faux, ledgerFaux, session, sessionManager } = await createFixture(true, [throwNetworkError], 64, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0 });
	try {
		faux.setResponses([fauxAssistantMessage("First result."), fauxAssistantMessage("Second result.")]);
		await session.prompt("First request.");
		await session.prompt(`Second request ${"x".repeat(800)}`);
		ledgerFaux.setResponses([fauxAssistantMessage(""), fauxAssistantMessage("Valid ledger on attempt three."), fauxAssistantMessage("must not run")]);
		await session.compact();
		assert.equal(requests, 3);
		assert.equal(ledgerFaux.state.callCount, 2);
		assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
		assert.match(latestCompaction(sessionManager.getBranch()).summary, /Valid ledger on attempt three/);
		assert.equal(generatedDelta(latestCompaction(sessionManager.getBranch())).ledger, "Valid ledger on attempt three.");
		const failures = (latestCompaction(sessionManager.getBranch()).details as LedgerCompactionDetails).generationFailures!;
		assert.deepEqual(failures.map(({ attempt, stage }) => ({ attempt, stage })), [{ attempt: 1, stage: "request" }, { attempt: 2, stage: "output" }]);
		assert.match(failures[0].message, /fetch failed/);
		assert.match(failures[1].message, /Delta output is empty/);
		assert.equal(checkpointEntries(SessionManager.open(sessionManager.getSessionFile()!).getBranch()).length, 0);
	} finally {
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("missing checkpoint generation cancellation and persistence failures cancel compaction", { timeout: TEST_TIMEOUT_MS }, async () => {
	for (const mode of ["cancel", "retry-cancel", "write-failure"] as const) {
		const { root, faux, ledgerFaux, session, sessionManager } = await createFixture(true, [], 64, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0 });
		try {
			faux.setResponses([fauxAssistantMessage("First result."), fauxAssistantMessage("Second result.")]);
			await session.prompt("First request.");
			await session.prompt(`Second request ${"x".repeat(800)}`);
			const beforeGeneration = readFileSync(sessionManager.getSessionFile()!, "utf8");
			ledgerFaux.setResponses([() => {
				if (mode === "retry-cancel") {
					setTimeout(() => session.abortCompaction(), 20);
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" });
				}
				if (mode === "cancel") {
					session.abortCompaction();
					return new Promise<never>(() => {});
				}
				else {
					const log = sessionManager.getSessionFile()!;
					renameSync(log, `${log}.saved`);
					mkdirSync(log);
				}
				return fauxAssistantMessage("Goal: restore state. Next: verify original evidence. Skills: none.");
			}]);
			await assert.rejects(session.compact(), mode === "write-failure" ? /EISDIR/ : /Compaction cancelled/);
			assert.equal(ledgerFaux.state.callCount, 1);
			if (mode !== "write-failure") {
				assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
				assert.equal(checkpointEntries(sessionManager.getBranch()).length, 0);
				assert.equal(readFileSync(sessionManager.getSessionFile()!, "utf8"), beforeGeneration);
			} else {
				// Pi drops the compaction it could not write; once the log is back, the next compaction succeeds without reopening.
				const log = sessionManager.getSessionFile()!;
				assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
				rmSync(log, { recursive: true, force: true });
				renameSync(`${log}.saved`, log);
				assert.equal(readFileSync(log, "utf8"), beforeGeneration);
				ledgerFaux.setResponses([fauxAssistantMessage("Goal: restore state. Next: verify original evidence. Skills: none.")]);
				await session.compact();
				assert.equal(ledgerFaux.state.callCount, 2);
				assert.equal(SessionManager.open(log).getBranch().filter((entry) => entry.type === "compaction").length, 1);
			}
		} finally {
			session.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}
});


test("failed delta updates expose chronological ranges without changing the checkpoint", { timeout: TEST_TIMEOUT_MS }, async () => {
	const missing = await createFixture(true, [], 64, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0 });
	try {
		missing.faux.setResponses([fauxAssistantMessage("missing checkpoint first completion")]);
		await missing.session.prompt("missing checkpoint first request");
		missing.faux.setResponses([fauxAssistantMessage("missing checkpoint second completion")]);
		await missing.session.prompt(`missing checkpoint second request ${"x".repeat(800)}`);
		const branchBeforeCompaction = missing.sessionManager.getBranch();
		await missing.session.compact();
		const compaction = missing.sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		const details = compaction.details as {
			checkpointEntryId: string | null;
			snapshotPosition: { entryId: string | null };
			sourceBranchTip: string | null;
		};
		assert.equal(details.checkpointEntryId, null);
		assert.equal(details.snapshotPosition.entryId, branchBeforeCompaction.at(-1)!.id);
		const range = laterEvents(compaction.summary);
		assert.equal(range.fromEntryId, branchBeforeCompaction[0].id);
		assert.equal(range.toEntryId, branchBeforeCompaction.at(-1)!.id);
		assert.equal(details.sourceBranchTip, branchBeforeCompaction.at(-1)!.id);
		assert.match(compaction.summary, /No agent checkpoint/);
	} finally {
		rmSync(missing.root, { recursive: true, force: true });
	}

	const stale = await createFixture(true, [], 64, { contextWindow: 32_000, maxTokens: 512, reserveTokens: 0 });
	try {
		stale.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Goal: stale checkpoint range recovery." })),
			fauxAssistantMessage("checkpoint persisted"),
		]);
		await stale.session.prompt("save the stale checkpoint request");
		const checkpoint = checkpointEntries(stale.sessionManager.getBranch()).at(-1);
		assert.ok(checkpoint);
		const checkpointData = checkpoint.data as { requestHistoryPosition: { entryId: string | null } };
		assert.ok(checkpointData.requestHistoryPosition.entryId);

		stale.faux.setResponses([fauxAssistantMessage("work after stale checkpoint")]);
		await stale.session.prompt(`record work after the checkpoint ${"y".repeat(800)}`);
		const branchBeforeCompaction = stale.sessionManager.getBranch();
		const positionIndex = branchBeforeCompaction.findIndex((entry) => entry.id === checkpointData.requestHistoryPosition.entryId);
		assert.ok(positionIndex >= 0);
		const expectedFrom = branchBeforeCompaction[positionIndex + 1]?.id ?? null;
		const expectedTo = branchBeforeCompaction.at(-1)!.id;
		await stale.session.compact();
		const compaction = stale.sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		const details = compaction.details as {
			checkpointEntryId: string | null;
		};
		assert.equal(details.checkpointEntryId, checkpoint.id);
		const range = laterEvents(compaction.summary);
		assert.match(compaction.summary, new RegExp(`^## Checkpoint \\(pi://entry/${checkpoint.id}\\)$`, "m"));
		assert.equal(range.fromEntryId, expectedFrom);
		assert.equal(range.toEntryId, expectedTo);
	} finally {
		rmSync(stale.root, { recursive: true, force: true });
	}
});


test("native same-run compaction retains a persisted steering correction", { timeout: TEST_TIMEOUT_MS }, async () => {
	const previousReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
	const previousSoftReminder = process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
	const previousUrgentReminder = process.env.LEDGER_CONTEXT_URGENT_TOKENS;
	process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "256";
	process.env.LEDGER_CONTEXT_REMINDER_TOKENS = "2";
	process.env.LEDGER_CONTEXT_URGENT_TOKENS = "1";
	let firstToolStarted = () => {};
	const firstToolStartedPromise = new Promise<void>((resolve) => {
		firstToolStarted = resolve;
	});
	let releaseFirstTool = () => {};
	const firstToolReleased = new Promise<void>((resolve) => {
		releaseFirstTool = resolve;
	});
	let toolCalls = 0;
	const stagedTool = (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "staged_result",
			label: "Staged result",
			description: "Returns a small first result and a larger second result for same-run compaction coverage.",
			parameters: Type.Object({}),
			executionMode: "sequential",
			execute: async () => {
				toolCalls++;
				if (toolCalls === 1) {
					firstToolStarted();
					await firstToolReleased;
					return { content: [{ type: "text", text: "same-run-first-tool-result" }], details: {} };
				}
				return { content: [{ type: "text", text: `same-run-second-tool-result:${"x".repeat(12_000)}` }], details: {} };
			},
		});
		pi.on("session_compact", () => {
		});
	};
	// The window holds the recovery summary and Pi's kept tail after the compaction.
	const { root, faux, session, sessionManager } = await createFixture(true, [stagedTool], 4_000, {
		contextWindow: 8_704,
		maxTokens: 100,
		reserveTokens: 4_704,
		extraToolNames: ["staged_result"],
	});
	try {
		faux.setResponses([fauxAssistantMessage("steering compaction seed complete")]);
		await session.prompt("seed the system and tool declarations");
		sessionManager.appendMessage({ role: "user", content: `same-run-discardable-history:${"d".repeat(400)}`, timestamp: Date.now() });
		const prefixId = sessionManager.appendMessage({ role: "user", content: `same-run-prefix:${"p".repeat(4_000)}`, timestamp: Date.now() });
		const optionalIds = Array.from({ length: 6 }, (_, index) =>
			sessionManager.appendMessage({ role: "user", content: `same-run-optional-${index}:${"o".repeat(120)}`, timestamp: Date.now() }),
		);
		const correctionText = `probe-retained-correction:${"c".repeat(700)}`;
		const providerContexts: Context[] = [];
		faux.setResponses([
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage(fauxToolCall("staged_result", {}, { id: "same-run-first-call" }), { stopReason: "toolUse" });
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage(fauxToolCall("staged_result", {}, { id: "same-run-second-call" }), { stopReason: "toolUse" });
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage("same-run correction resumed");
			},
		]);
		let agentStarts = 0;
		session.subscribe((event) => {
			if (event.type === "agent_start") agentStarts++;
		});
		const promptPromise = session.prompt("same-run native compaction start");
		await firstToolStartedPromise;
		await session.steer(correctionText);
		releaseFirstTool();
		await promptPromise;
		assert.equal(agentStarts, 1, "the retry after native compaction must remain in one agent run");
		assert.equal(providerContexts.length, 3, "the staged run must make two tool requests and one resumed request");
		const branch = sessionManager.getBranch();
		const correctionEntry = branch.find((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes(correctionText));
		assert.ok(correctionEntry);
		const correctionIndex = branch.findIndex((entry) => entry.id === correctionEntry.id);
		const compaction = branch.filter((entry) => entry.type === "compaction").find((candidate) => {
			const candidateIndex = branch.findIndex((entry) => entry.id === candidate.id);
			const firstKeptIndex = branch.findIndex((entry) => entry.id === candidate.firstKeptEntryId);
			return correctionIndex >= firstKeptIndex && correctionIndex < candidateIndex;
		});
		assert.ok(compaction, JSON.stringify(branch.map((entry) => ({ id: entry.id, type: entry.type, ...(entry.type === "compaction" ? { firstKept: entry.firstKeptEntryId } : {}) }))));
		const compactionIndex = branch.findIndex((entry) => entry.id === compaction.id);
		const firstKeptIndex = branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		assert.ok(correctionIndex < compactionIndex, "the steering correction must be persisted before compaction");
		assert.ok(correctionIndex >= firstKeptIndex, "the persisted steering correction must be retained by compaction");
		for (const optionalId of optionalIds) {
			const optionalIndex = branch.findIndex((entry) => entry.id === optionalId);
			assert.ok(optionalIndex >= firstKeptIndex && optionalIndex < compactionIndex, "the optional retained entries must remain in the native suffix");
		}
		const resumedContext = providerContexts.at(-1)!;
		const correctionUserMessage = resumedContext.messages.find((message) =>
			message.role === "user" && JSON.stringify(message.content).includes(correctionText),
		);
		assert.ok(correctionUserMessage);
		const correctionUserText = typeof correctionUserMessage.content === "string"
			? correctionUserMessage.content
			: correctionUserMessage.content.map((block) => ("text" in block ? block.text : "")).join("\n");
		assert.equal(correctionUserText, correctionText);
		assert.ok(resumedContext.messages.some((message) => message.role === "toolResult" && message.toolCallId === "same-run-second-call" && message.content.some((block) => block.type === "text" && block.text === `same-run-second-tool-result:${"x".repeat(12_000)}`)));
		assert.ok(prefixId);
	} finally {
		rmSync(root, { recursive: true, force: true });
		if (previousReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
		else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = previousReserve;
		if (previousSoftReminder === undefined) delete process.env.LEDGER_CONTEXT_REMINDER_TOKENS;
		else process.env.LEDGER_CONTEXT_REMINDER_TOKENS = previousSoftReminder;
		if (previousUrgentReminder === undefined) delete process.env.LEDGER_CONTEXT_URGENT_TOKENS;
		else process.env.LEDGER_CONTEXT_URGENT_TOKENS = previousUrgentReminder;
	}
});

test("post-compaction additions remain visible until the next native compaction", { timeout: TEST_TIMEOUT_MS }, async () => {
	const oldSummaryExtension = (pi: ExtensionAPI): void => {
		pi.on("session_compact", () => {
			pi.sendMessage({ customType: "test/old-summary", content: "old-summary-boundary", display: false }, { deliverAs: "nextTurn" });
		});
	};
	const { root, faux, session, sessionManager } = await createFixture(true, [oldSummaryExtension], 1_000, {
		contextWindow: 32_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
	});
	try {
		faux.setResponses([fauxAssistantMessage("pre-compaction prefix")]);
		await session.prompt("seed post-compaction visibility");
		sessionManager.appendMessage({
			role: "user",
			content: `pre-compaction-large:${"p".repeat(8_000)}`,
			timestamp: Date.now(),
		});
		await session.compact();
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 1);

		for (let index = 0; index < 5; index++) {
			faux.setResponses([fauxAssistantMessage(`postcompact-fact-${index}`)]);
			await session.prompt(`postcompact-request-${index}`);
		}
		let latestContext: Context | undefined;
		faux.setResponses([
			(context) => {
				latestContext = context;
				return fauxAssistantMessage("postcompact-fact-5");
			},
		]);
		await session.prompt("postcompact-request-5");
		assert.ok(latestContext);
		const providerText = JSON.stringify(latestContext.messages);
		assert.match(providerText, /old-summary-boundary/);
		assert.match(providerText, /postcompact-request-0/);
		assert.match(providerText, /postcompact-fact-0/);
		assert.match(providerText, /postcompact-request-4/);
		assert.match(providerText, /postcompact-fact-4/);
		assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("non-context custom entries do not split a tool call unit", { timeout: TEST_TIMEOUT_MS }, async () => {
	const { root, faux, session, sessionManager } = await createFixture(true, [], 1, {
		contextWindow: 32_000,
		maxTokens: 512,
		reserveTokens: 0,
	});
	try {
		faux.setResponses([fauxAssistantMessage("custom-unit prefix")]);
		await session.prompt("seed custom unit history");
		const oldId = sessionManager.appendMessage({
			role: "user",
			content: `custom-unit-old:${"o".repeat(8_000)}`,
			timestamp: Date.now(),
		});
		const toolCallId = "custom-unit-call";
		const assistantId = sessionManager.appendMessage(fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "custom-unit" }, { id: toolCallId })));
		const customId = sessionManager.appendCustomEntry("test/non-context-checkpoint", { persisted: true });
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName: "checkpoint",
			content: [{ type: "text", text: "custom-unit-result" }],
			isError: false,
			timestamp: Date.now(),
		});
		assert.ok(oldId);
		await session.compact();
		const compaction = sessionManager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		assert.ok(compaction);
		assert.equal(compaction.firstKeptEntryId, assistantId);
		assert.ok(sessionManager.getEntry(customId));

		let resumedContext: Context | undefined;
		faux.setResponses([
			(context) => {
				resumedContext = context;
				return fauxAssistantMessage("custom unit resumed");
			},
		]);
		await session.prompt("resume custom unit");
		assert.ok(resumedContext);
		const callIndex = resumedContext.messages.findIndex(
			(message) => message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
		);
		const resultIndex = resumedContext.messages.findIndex(
			(message) => message.role === "toolResult" && message.toolCallId === toolCallId,
		);
		assert.ok(callIndex >= 0);
		assert.ok(resultIndex > callIndex);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("duplicate tool call IDs keep corrected provider order in bounded context", { timeout: TEST_TIMEOUT_MS }, async () => {
	const duplicateTool = (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "duplicate_id_tool",
			label: "Duplicate ID tool",
			description: "Returns a small result for duplicate tool ID ordering coverage.",
			parameters: Type.Object({ value: Type.String() }),
			executionMode: "sequential",
			execute: async (_toolCallId, params) => ({
				content: [{ type: "text", text: `tool-result:${params.value}` }],
				details: {},
			}),
		});
	};
	const { root, faux, session } = await createFixture(false, [duplicateTool], 2_000, {
		contextWindow: 32_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
		extraToolNames: ["duplicate_id_tool"],
	});
	try {
		const repeatedId = "duplicate-provider-call-id";
		const providerContexts: Context[] = [];
		faux.setResponses([
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage(
					fauxToolCall("duplicate_id_tool", { value: "first" }, { id: repeatedId }),
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage("first assistant completion");
			},
		]);
		await session.prompt("first assistant request");

		faux.setResponses([
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage(
					fauxToolCall("duplicate_id_tool", { value: "corrected" }, { id: repeatedId }),
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage("corrected assistant completion");
			},
		]);
		await session.prompt("user correction: use the corrected value");

		const context = providerContexts.at(-1);
		assert.ok(context);
		const messages = context.messages;
		const callIndices = messages.flatMap((message, index) =>
			message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.id === repeatedId)
				? [index]
				: [],
		);
		const resultIndices = messages.flatMap((message, index) =>
			message.role === "toolResult" && message.toolCallId === repeatedId ? [index] : [],
		);
		const correctionIndex = messages.findIndex(
			(message) => message.role === "user" && JSON.stringify(message.content).includes("user correction: use the corrected value"),
		);
		const firstCompletionIndex = messages.findIndex(
			(message) => message.role === "assistant" && JSON.stringify(message.content).includes("first assistant completion"),
		);
		const firstRequestIndex = messages.findIndex(
			(message) => message.role === "user" && JSON.stringify(message.content).includes("first assistant request"),
		);
		assert.deepEqual(callIndices.length, 2);
		assert.deepEqual(resultIndices.length, 2);
		assert.ok(firstCompletionIndex >= 0);
		assert.ok(firstRequestIndex >= 0);
		assert.ok(correctionIndex > firstCompletionIndex);
		assert.ok(callIndices[0] < resultIndices[0]);
		assert.ok(resultIndices[0] < correctionIndex);
		assert.ok(correctionIndex < callIndices[1]);
		assert.ok(callIndices[1] < resultIndices[1]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});


test("main context preserves large multimodal tool units and protocol fields", { timeout: TEST_TIMEOUT_MS }, async () => {
	const payload = `structured-payload-sentinel:${"p".repeat(40_000)}`;
	const toolText = `large-tool-text-sentinel:${"t".repeat(40_000)}`;
	const largeTool = (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "large_payload",
			label: "Large payload",
			description: "Returns a large multimodal result for context display coverage.",
			parameters: Type.Object({ payload: Type.String() }),
			executionMode: "sequential",
			execute: async () => ({
				content: [
					{ type: "text", text: toolText },
					{ type: "image", mimeType: "image/png", data: "aGVsbG8=" },
				],
				details: {},
			}),
		});
	};
	const { root, faux, session } = await createFixture(false, [largeTool], 2_000, {
		contextWindow: 32_000,
		maxTokens: 512,
		reserveTokens: 0,
		compactionEnabled: false,
		extraToolNames: ["large_payload"],
	});
	try {
		const providerContexts: Context[] = [];
		const toolCallId = "large-payload-call";
		const signedText = { type: "text" as const, text: `signed-text-sentinel:${"s".repeat(8_000)}`, textSignature: "signed-text-signature" };
		const signedThinking = { ...fauxThinking("signed-thinking-sentinel"), thinkingSignature: "signed-thinking-signature" };
		const signedToolCall = {
			...fauxToolCall("large_payload", { payload: "signed-argument-sentinel" }, { id: "signed-tool-call" }),
			thoughtSignature: "signed-tool-signature",
			namespace: "signed-tools",
		};
		faux.setResponses([
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage(
					[signedText, signedThinking, fauxToolCall("large_payload", { payload }, { id: toolCallId }), signedToolCall],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				providerContexts.push(context);
				return fauxAssistantMessage("large context display completed");
			},
		]);
		await session.prompt(`large-user-sentinel:${"u".repeat(40_000)}`, {
			images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
		});

		assert.equal(providerContexts.length, 2);
		const messages = providerContexts[1].messages;
		const assistantIndex = messages.findIndex(
			(message) =>
				message.role === "assistant" &&
				message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
		);
		const resultIndex = messages.findIndex(
			(message, index) => index > assistantIndex && message.role === "toolResult" && message.toolCallId === toolCallId,
		);
		assert.ok(assistantIndex >= 0);
		assert.ok(resultIndex > assistantIndex);
		const toolCall = messages[assistantIndex];
		if (toolCall.role !== "assistant") throw new Error("missing assistant tool call");
		const toolCallBlock = toolCall.content.find((block) => block.type === "toolCall" && block.id === toolCallId);
		if (!toolCallBlock || toolCallBlock.type !== "toolCall") throw new Error("missing tool call block");
		assert.equal(typeof toolCallBlock.name, "string");
		assert.equal(typeof toolCallBlock.arguments, "object");
		assert.deepEqual(toolCallBlock.arguments, { payload });
		const thinkingBlock = toolCall.content.find((block) => block.type === "thinking");
		assert.deepEqual(thinkingBlock, signedThinking);
		const signedTextBlock = toolCall.content.find((block) => block.type === "text" && block.textSignature === signedText.textSignature);
		assert.deepEqual(signedTextBlock, signedText);
		const signedToolCallBlock = toolCall.content.find((block) => block.type === "toolCall" && block.id === signedToolCall.id);
		assert.deepEqual(signedToolCallBlock, signedToolCall);
		assert.match(JSON.stringify(messages), /structured-payload-sentinel/);
		assert.match(JSON.stringify(messages), /large-tool-text-sentinel/);
		assert.match(JSON.stringify(messages), /aGVsbG8=/);
		assert.doesNotMatch(JSON.stringify(messages), /image payload omitted/);
		assert.ok(messages.some((message) => message.role === "toolResult" && message.content.some((block) => block.type === "text" && block.text === toolText)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

async function navigationCall(fixture: Awaited<ReturnType<typeof createFixture>>, name: string, args: JsonObject) {
	await fixture.session.reload();
	fixture.session.refreshContext();
	fixture.faux.setResponses([
		fauxAssistantMessage(fauxToolCall(name, args)),
		fauxAssistantMessage("navigation complete"),
	]);
	await fixture.session.prompt("inspect history");
	const result = messageEntries(fixture.sessionManager.getBranch())
		.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === name).at(-1);
	assert.ok(result);
	assertHistoryOutputWithinTokens(result);
	return result;
}

test("history tools accept the null-filled arguments of strict function calling", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const source = fixture.sessionManager.appendMessage({ role: "user", content: "Compaction cancelled during the probe.", timestamp: Date.now() });
	// Argument shapes a model sent through an endpoint that enforces strict function calling: every parameter present, unused ones null.
	const noFilter = { kinds: null, excludeKinds: null, toolNames: null, statuses: null, windowIds: null, afterEntryId: null, beforeEntryId: null, hasImage: null, includeMaintenance: null };
	const calls: Array<[string, JsonObject, RegExp]> = [
		["history_search", { truncate: true, cursor: null, limit: 20, order: "oldest", filter: { ...noFilter, includeMaintenance: true }, projection: "all", maxChars: 1000, query: "Compaction cancelled", queries: null, caseSensitive: false }, new RegExp(`entry: ${source}`)],
		["history_read", { items: null, snapshotThrough: null, entryId: source, view: "entry", contentIndex: null, projection: "all", offset: null, length: null, before: null, after: null, truncate: false, cursor: null, limit: null, order: null }, /Compaction cancelled during the probe\./],
		["history_list_items", { truncate: false, cursor: null, limit: 100, order: "newest", filter: { ...noFilter, kinds: ["user_input"] }, projection: "all", maxChars: 1000 }, new RegExp(`entry: ${source}`)],
		["history_list_windows", { truncate: null, cursor: null, limit: null, order: null, filter: null }, /1 window/],
	];
	for (const [name, args, expected] of calls) {
		const result = await navigationCall(fixture, name, args);
		assert.notEqual((result.message as { isError?: boolean }).isError, true, `${name}: ${toolResultText(result)}`);
		assert.match(toolResultText(result), expected, name);
	}
	// Pi coerces a malformed "", 0 or false toward null for a nullable parameter; such a value stays an error, as does null on an undeclared key.
	for (const args of [{ filter: { kinds: 0 } }, { limit: "" }, { filter: { hasImage: "" } }, { unknownField: null }, { filter: { unknownField: null } }] as JsonObject[]) {
		const result = await navigationCall(fixture, "history_list_items", args);
		assert.equal((result.message as { isError?: boolean }).isError, true, JSON.stringify(args));
	}
	// A null list item is rejected with its position.
	assert.match(toolResultText(await navigationCall(fixture, "history_search", { queries: [null] })), /queries\[0\] cannot be null/);
});

test("history navigation discovers checkpoint versions independently of recovery capacity", async (t) => {
	const previous = process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
	process.env.LEDGER_CONTEXT_LEDGER_TOKENS = "64";
	t.after(() => {
		if (previous === undefined) delete process.env.LEDGER_CONTEXT_LEDGER_TOKENS;
		else process.env.LEDGER_CONTEXT_LEDGER_TOKENS = previous;
	});
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const { sessionManager } = fixture;
	const data = { schemaVersion: 6, kind: "agent-checkpoint", sourceReferences: [], sourceWindowId: "metadata-only-key", requestHistoryPosition: { entryId: null, branchDepth: 0 }, inputCoverage: UNMEASURED_INPUT_RECORD };
	const first = sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, { ...data, ledger: "historic constraint" });
	const second = sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, { ...data, ledger: `historic oversized ${"x".repeat(2_000)}` });
	const listed = await navigationCall(fixture, "history_list_items", { limit: 1, filter: { kinds: ["checkpoint"] } });
	assert.equal((listed.message as { isError?: boolean }).isError, false);
	const firstPage = (listed.message as { details: { items: Array<Record<string, any>>; nextCursor: string } }).details;
	assert.equal(firstPage.items[0].entryId, second);
	assert.equal(firstPage.items[0].previousCheckpointEntryId, first);
	assert.equal(firstPage.items[0].sourceWindowId, "metadata-only-key");
	assert.equal(firstPage.items[0].fitsCurrentLedgerBudget, false);
	assert.match(firstPage.items[0].recoveryIssue, /estimated tokens/);
	assert.equal(firstPage.items[0].active, true, "the latest checkpoint retains its identity even when its budget shrinks");
	assert.ok(firstPage.nextCursor);
	sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, { ...data, ledger: "historic newer" });
	const continued = await navigationCall(fixture, "history_list_items", { limit: 1, cursor: firstPage.nextCursor, filter: { kinds: ["checkpoint"] } });
	const next = (continued.message as { details: { items: Array<Record<string, any>>; nextCursor: null } }).details;
	assert.equal(next.items[0].entryId, first);
	assert.equal(next.items[0].fitsCurrentLedgerBudget, true);
	assert.equal(next.items[0].active, false, "active status belongs to the cursor snapshot, whose latest ledger exceeds the budget");
	assert.equal(next.nextCursor, null);
	const found = await navigationCall(fixture, "history_search", { query: "historic", filter: { kinds: ["checkpoint"] } });
	assert.equal((found.message as { details: { items: unknown[] } }).details.items.length, 3);
	const metadata = await navigationCall(fixture, "history_search", { query: "metadata-only-key", filter: { kinds: ["checkpoint"] } });
	assert.deepEqual((metadata.message as { details: { items: unknown[] } }).details.items, []);
	const read = await navigationCall(fixture, "history_read", { entryId: second, length: 500 });
	assert.match(toolResultText(read), /historic oversized/);
	const mismatched = await navigationCall(fixture, "history_list_items", { cursor: firstPage.nextCursor, filter: { includeMaintenance: true } });
	assert.match(toolResultText(mismatched), /history_cursor_invalid/);
	const crossTool = await navigationCall(fixture, "history_search", { query: "historic", cursor: firstPage.nextCursor, filter: { kinds: ["checkpoint"] } });
	assert.match(toolResultText(crossTool), /history_cursor_invalid/);
});

test("history navigation lists image-only entries and exposes tool pairing without payload bytes", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const image = fixture.sessionManager.appendMessage({ role: "user", content: [{ type: "image", data: RED_2X2_PNG, mimeType: "image/png" }], timestamp: Date.now() });
	const older = fixture.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "image evidence" }, { type: "image", data: BLUE_3X2_PNG, mimeType: "image/png" }], timestamp: Date.now() });
	const listed = await navigationCall(fixture, "history_list_items", { limit: 1, filter: { kinds: ["user_input"], hasImage: true } });
	const page = (listed.message as { details: { items: Array<{ entryId: string; payloads: Array<{ reference: string }> }>; nextCursor: string } }).details;
	assert.equal(page.items[0].entryId, older);
	assert.equal(page.items[0].payloads[0].reference, `pi://entry/${older}/content/1`);
	assert.ok(page.nextCursor);
	const continued = await navigationCall(fixture, "history_list_items", { cursor: page.nextCursor, filter: { kinds: ["user_input"], hasImage: true } });
	assert.equal((continued.message as { details: { items: Array<{ entryId: string }> } }).details.items[0].entryId, image);
	assert.equal(toolResultText(continued).includes(RED_2X2_PNG), false);
	const mismatch = await navigationCall(fixture, "history_list_items", { cursor: page.nextCursor, filter: { kinds: ["user_input"], hasImage: false } });
	assert.match(toolResultText(mismatch), /history_cursor_invalid/);
	const search = await navigationCall(fixture, "history_search", { query: "image evidence", filter: { kinds: ["user_input","assistant_text"], hasImage: true } });
	assert.deepEqual((search.message as { details: { items: Array<{ entryId: string }> } }).details.items.map((hit) => hit.entryId), [older]);
	const call = fixture.sessionManager.appendMessage(fauxAssistantMessage(fauxToolCall("ordinary_tool", { value: "pairing" }, { id: "pairing-call" })));
	const result = fixture.sessionManager.appendMessage({ role: "toolResult", toolCallId: "pairing-call", toolName: "ordinary_tool", content: [{ type: "text", text: "pairing result" }], isError: false, timestamp: Date.now() });
	const tools = await navigationCall(fixture, "history_list_items", { filter: { kinds: ["tool_call","tool_result"] } });
	const items = (tools.message as { details: { items: Array<Record<string, any>> } }).details.items;
	assert.deepEqual(items.map((item) => item.entryId), [result, call]);
	assert.equal(items[0].toolCallId, "pairing-call");
	assert.equal(items[1].toolCalls[0].id, "pairing-call");
	const invalid = await navigationCall(fixture, "history_list_items", { filter: { includeMaintenance: true, hasImage: "yes" } });
	assert.equal((invalid.message as { isError?: boolean }).isError, true);
});

test("history navigation freezes windows and item pages across later compaction", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_windows", "history_list_items"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const { sessionManager } = fixture;
	const initial = `window:${sessionManager.getSessionId()}:initial`;
	const seed = sessionManager.appendMessage({ role: "user", content: "window seed", timestamp: Date.now() });
	const details = (windowId: string, sourceWindowId: string) => ({ schemaVersion: 6, kind: "ledger-context", windowId, sourceWindowId, checkpointEntryId: null, sourceBranchTip: sessionManager.getLeafId(), firstKeptEntryId: seed, snapshotPosition: { entryId: seed, branchDepth: sessionManager.getBranch().findIndex((entry) => entry.id === seed) + 1 }, delta: { status: "empty" } });
	sessionManager.appendCompaction("first window", seed, 100, details("window:first", initial), true);
	const before = await navigationCall(fixture, "history_list_windows", { limit: 1 });
	const page = (before.message as { details: { windows: Array<Record<string, any>>; nextCursor: string } }).details;
	assert.equal(page.windows[0].windowId, "window:first");
	assert.equal(page.windows[0].active, true);
	assert.ok(page.nextCursor);
	const listed = await navigationCall(fixture, "history_list_items", { limit: 1, filter: { kinds: ["user_input"], includeMaintenance: true, windowIds: ["window:first"] } });
	const itemPage = (listed.message as { details: { nextCursor: string } }).details;
	assert.ok(itemPage.nextCursor);
	sessionManager.appendCompaction("second window", seed, 200, details("window:second", "window:first"), true);
	const remaining = await navigationCall(fixture, "history_list_windows", { cursor: page.nextCursor });
	const windows = (remaining.message as { details: { windows: Array<Record<string, any>> } }).details.windows;
	assert.equal(windows.length, 1);
	assert.equal(windows[0].windowId, initial);
	assert.equal(windows[0].entryCount, sessionManager.getBranch().findIndex((entry) => entry.id === seed));
	const nextItems = await navigationCall(fixture, "history_list_items", { cursor: itemPage.nextCursor, filter: { kinds: ["user_input"], includeMaintenance: true, windowIds: ["window:first"] } });
	assert.ok((nextItems.message as { details: { items: Array<{ entryId: string }> } }).details.items.some((item) => item.entryId === seed));
	const empty = await navigationCall(fixture, "history_list_items", { filter: { includeMaintenance: true, windowIds: ["window:first"] } });
	assert.deepEqual((empty.message as { details: { items: unknown[] } }).details.items, []);
	const current = await navigationCall(fixture, "history_list_windows", {});
	assert.deepEqual((current.message as { details: { windows: Array<{ windowId: string }> } }).details.windows.map((window) => window.windowId), ["window:second", "window:first", initial]);
	assert.equal((current.message as { details: { windows: Array<{ entryCount: number }> } }).details.windows[1].entryCount, 0);
	sessionManager.branch(seed);
	const offBranch = await navigationCall(fixture, "history_list_windows", { cursor: page.nextCursor });
	assert.match(toolResultText(offBranch), /history_cursor_invalid/);
});

test("history navigation reports remaining capacity without changing checkpoints or windows", async (t) => {
	for (const enabled of [true, false]) {
		const fixture = await createFixture(false, [], 70, { contextWindow: 500_000, reserveTokens: 27_200, compactionEnabled: enabled, extraToolNames: ["get_context_remaining", "history_list_items"] });
		t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
		const before = checkpointEntries(fixture.sessionManager.getBranch()).length;
		const result = await navigationCall(fixture, "get_context_remaining", {});
		const data = (result.message as { details: Record<string, any> }).details;
		assert.equal(data.contextWindowTokens, 500_000);
		assert.equal(data.modelRemainingTokens, Math.max(0, 500_000 - data.usedTokens));
		assert.equal(data.effectiveBoundaryTokens, enabled ? 472_800 : 483_616);
		assert.equal(data.tokensUntilBoundary, Math.max(0, data.effectiveBoundaryTokens - data.usedTokens));
		assert.equal(data.nativeCompactionMode, enabled ? "native" : "disabled");
		assert.equal(data.usageKind, "pi-context-usage");
		assert.equal(checkpointEntries(fixture.sessionManager.getBranch()).length, before);
		assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "compaction"), false);
		const ordinary = await navigationCall(fixture, "history_list_items", { filter: { kinds: ["tool_call","tool_result"] } });
		assert.deepEqual((ordinary.message as { details: { items: unknown[] } }).details.items, []);
	}
});

test("history navigation handles estimated and unavailable capacity and bounded list errors", async (t) => {
	const fixture = await createFixture(false, [], 70, {
		compactionEnabled: false,
		extraToolNames: ["get_context_remaining", "history_list_items", "history_list_windows"],
		settingsReader: () => ({ error: "settings unavailable" }),
	});
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const budget = fixture.session.getToolDefinition("get_context_remaining");
	assert.ok(budget);
	const context = { sessionManager: fixture.sessionManager, model: fixture.faux.getModel(), getContextUsage: () => undefined, getSystemPrompt: () => "" };
	const estimated = await budget.execute("estimate", {}, undefined, undefined, context as never);
	const details = estimated.details as { usageKind: string; usedTokens: number; nativeCompactionMode: string; effectiveBoundaryTokens: number };
	assert.equal(details.usageKind, "projected-content-estimate");
	assert.ok(details.usedTokens > 0);
	assert.equal(details.nativeCompactionMode, "unknown");
	assert.equal(details.effectiveBoundaryTokens, 115_200);
	const unavailable = await budget.execute("unknown", {}, undefined, undefined, { ...context, model: undefined } as never);
	assert.equal((unavailable.details as { usageKind: string }).usageKind, "unavailable");
	assert.equal((unavailable.details as { modelRemainingTokens: null }).modelRemainingTokens, null);
	const previous = process.env.LEDGER_CONTEXT_READ_TOKENS;
	process.env.LEDGER_CONTEXT_READ_TOKENS = "1";
	try {
		for (const name of ["history_list_items", "history_list_windows"]) {
			const tool = fixture.session.getToolDefinition(name);
			assert.ok(tool);
			await assert.rejects(() => tool.execute("small-budget", {}, undefined, undefined, context as never), /history_output_capacity/);
		}
	} finally {
		if (previous === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS;
		else process.env.LEDGER_CONTEXT_READ_TOKENS = previous;
	}
	const invalid = await navigationCall(fixture, "history_list_windows", { limit: 0 });
	assert.equal((invalid.message as { isError?: boolean }).isError, true);
});

test("history navigation bounds pairing metadata and continues past large tool batches", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const olderId = fixture.sessionManager.appendMessage(fauxAssistantMessage("constraint before the batch"));
	const batchId = fixture.sessionManager.appendMessage(fauxAssistantMessage([
		{ type: "text", text: "constraint in the batch" },
		...Array.from({ length: 100 }, (_, index) => fauxToolCall("ordinary_tool", { index }, { id: `batch-${index}-${"x".repeat(48)}` })),
	]));
	for (const name of ["history_search", "history_list_items"]) {
		const tool = fixture.session.getToolDefinition(name);
		assert.ok(tool);
		const params = name === "history_search" ? { query: "constraint", limit: 1, filter: { includeMaintenance: true } } : { limit: 1, filter: { includeMaintenance: true } };
		const first = await tool.execute("batch-navigation", params, undefined, undefined, { sessionManager: fixture.sessionManager } as never);
		const details = first.details as { items: Array<Record<string, any>>; nextCursor: string };
		const hit = details.items[0];
		assert.equal(hit.entryId, batchId);
		assert.match(hit.snippet, /constraint/);
		assert.ok(hit.omittedToolCalls > 0);
		assert.equal(hit.toolCalls.length + hit.omittedToolCalls, 100);
		assert.equal(hit.reference, `pi://entry/${batchId}`);
		const text = first.content.map((block) => block.type === "text" ? block.text : "").join("\n");
		assert.ok(textTokenEstimate(text) <= 2_048);
		assert.ok(details.nextCursor);
		const second = await tool.execute("batch-next-page", { ...params, cursor: details.nextCursor }, undefined, undefined, { sessionManager: fixture.sessionManager } as never);
		const next = second.details as { items: Array<{ entryId: string }> };
		assert.equal(next.items[0].entryId, olderId);
	}
});

test("history window listing shrinks optional previews before rejecting mandatory metadata", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_windows"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const initial = `window:${fixture.sessionManager.getSessionId()}:initial`;
	const checkpointId = fixture.sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, {
		schemaVersion: 6, kind: "agent-checkpoint", sourceReferences: [], sourceWindowId: initial,
		requestHistoryPosition: { entryId: null, branchDepth: 0 }, ledger: "A".repeat(256),
		inputCoverage: UNMEASURED_INPUT_RECORD,
	});
	const tool = fixture.session.getToolDefinition("history_list_windows");
	assert.ok(tool);
	const read = () => tool.execute("preview-capacity", {}, undefined, undefined, { sessionManager: fixture.sessionManager } as never);
	const full = await read();
	const fullText = full.content.map((block) => block.type === "text" ? block.text : "").join("\n");
	assert.ok(fullText.includes("A".repeat(256)));
	const bareTokens = textTokenEstimate(fullText.replace("A".repeat(256), " [excerpt]"));
	const tokenLimit = Math.floor((bareTokens + textTokenEstimate(fullText)) / 2);
	const previous = process.env.LEDGER_CONTEXT_READ_TOKENS;
	try {
		process.env.LEDGER_CONTEXT_READ_TOKENS = String(tokenLimit);
		const bounded = await read();
		const text = bounded.content.map((block) => block.type === "text" ? block.text : "").join("\n");
		assert.ok(textTokenEstimate(text) <= tokenLimit);
		const window = (bounded.details as { windows: Array<{ latestCheckpointEntryId: string; checkpointPreview: string; checkpointCount: number }> }).windows[0];
		assert.equal(window.latestCheckpointEntryId, checkpointId);
		assert.equal(window.checkpointCount, 1);
		assert.ok(window.checkpointPreview.length > 0 && window.checkpointPreview.length < 256);
		process.env.LEDGER_CONTEXT_READ_TOKENS = "1";
		await assert.rejects(read, (error: Error) => {
			assert.ok(error.message.startsWith("history_output_capacity: "));
			assert.equal(Number(/needs about (\d+) tokens/.exec(error.message)?.[1]), bareTokens);
			return true;
		});
	} finally {
		if (previous === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS;
		else process.env.LEDGER_CONTEXT_READ_TOKENS = previous;
	}
});

test("history window active flags match restored state after non-ledger compaction", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_windows", "get_context_remaining"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const { sessionManager } = fixture;
	const initial = `window:${sessionManager.getSessionId()}:initial`;
	const seed = sessionManager.appendMessage({ role: "user", content: "window source", timestamp: Date.now() });
	sessionManager.appendCompaction("ledger summary", seed, 100, {
		schemaVersion: 6, kind: "ledger-context", windowId: "window:tracked", sourceWindowId: initial,
		checkpointEntryId: null, sourceBranchTip: seed, firstKeptEntryId: seed,
		snapshotPosition: { entryId: seed, branchDepth: sessionManager.getBranch().findIndex((entry) => entry.id === seed) + 1 }, delta: { status: "empty" },
	}, true);
	sessionManager.appendCompaction("native summary", seed, 100);
	await fixture.session.reload();
	const list = fixture.session.getToolDefinition("history_list_windows");
	const budget = fixture.session.getToolDefinition("get_context_remaining");
	assert.ok(list && budget);
	const context = { sessionManager, model: fixture.faux.getModel(), getContextUsage: () => undefined, getSystemPrompt: () => "" };
	const listed = await list.execute("restored-windows", {}, undefined, undefined, context as never);
	const remaining = await budget.execute("restored-budget", {}, undefined, undefined, context as never);
	const windows = (listed.details as { windows: Array<{ windowId: string; active: boolean; entryCount: number }> }).windows;
	assert.deepEqual(windows.filter((window) => window.active).map((window) => window.windowId), [initial]);
	assert.equal((remaining.details as { windowId: string }).windowId, initial);
	assert.ok(windows.find((window) => window.windowId === "window:tracked")!.entryCount > 0);
});

async function inspectHistory(fixture: Awaited<ReturnType<typeof createFixture>>, name: string, params: Record<string, unknown>) {
	const tool = fixture.session.getToolDefinition(name);
	assert.ok(tool);
	return tool.execute("direct-history-inspection", params, undefined, undefined, { sessionManager: fixture.sessionManager } as never);
}

test("unified history filters separate record selection, matching, and returned content", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const manager = fixture.sessionManager;
	const user = manager.appendMessage({ role: "user", content: [{ type: "text", text: "precision requirement" }, { type: "image", mimeType: "image/png", data: RED_2X2_PNG }], timestamp: Date.now() });
	const pureCall = manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", { command: "precision hidden args" }, { id: "pure-call" })));
	const mixed = manager.appendMessage(fauxAssistantMessage([{ type: "text", text: "precision explanation" }, fauxToolCall("bash", { command: "private-argument" }, { id: "mixed-call" })]));
	const failed = manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "mixed-call", isError: true,
		content: [{ type: "text", text: "timeout while testing" }, { type: "image", mimeType: "image/png", data: BLUE_3X2_PNG }], timestamp: Date.now() });
	const success = manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "pure-call", isError: false, content: [{ type: "text", text: "timeout recovered" }], timestamp: Date.now() });
	const filter = { kinds: ["tool_result"], toolNames: ["bash"], statuses: ["failed"], hasImage: true, afterEntryId: user, beforeEntryId: success };
	const listed = await inspectHistory(fixture, "history_list_items", { filter, projection: "text" });
	const searched = await inspectHistory(fixture, "history_search", { filter, projection: "text", query: "timeout" });
	for (const result of [listed, searched]) {
		const details = result.details as { items: Array<Record<string, any>>; totalMatches: number };
		assert.equal(details.totalMatches, 1);
		assert.equal(details.items[0].entryId, failed);
		assert.equal(details.items[0].hasImage, true);
		assert.deepEqual(details.items[0].payloads, []);
		assert.match(details.items[0].snippet, /timeout/);
	}
	assert.equal((searched.details as { items: Array<{ match: { contentIndex: number; kind: string; offset: number } }> }).items[0].match.contentIndex, 0);
	const overview = await inspectHistory(fixture, "history_list_windows", { filter });
	const windows = (overview.details as { windows: Array<Record<string, any>> }).windows;
	assert.equal(windows.reduce((sum, window) => sum + window.matchedEntryCount, 0), 1);
	assert.equal(windows[0].failedToolResults, 1);
	assert.equal(windows[0].imageCount, 1);
	const dialogue = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["assistant_text", "tool_call"], excludeKinds: ["tool_call"] } });
	const dialogueItems = (dialogue.details as { items: Array<Record<string, any>> }).items;
	assert.deepEqual(dialogueItems.map((item) => item.entryId), [mixed]);
	assert.equal(dialogueItems[0].toolCalls, undefined);
	assert.equal(JSON.stringify(dialogue.content).includes("private-argument"), false);
	assert.equal(dialogueItems.some((item) => item.entryId === pureCall), false);
	const text = await inspectHistory(fixture, "history_read", { entryId: user, projection: "text" });
	assert.match((text.details as { text: string }).text, /precision requirement/);
	assert.equal(JSON.stringify(text.content).includes("[image"), false);
	const images = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["user_input"], hasImage: true }, projection: "images" });
	const imageItem = (images.details as { items: Array<Record<string, any>> }).items[0];
	assert.equal(imageItem.snippet, undefined);
	assert.equal(imageItem.payloads[0].reference, `pi://entry/${user}/content/1`);
	assert.equal(JSON.stringify(images).includes(RED_2X2_PNG), false);
});

test("unified history order, ranges, and filter fingerprints remain stable across new work", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const ids = ["first", "second", "third"].map((content) => fixture.sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	const params = { filter: { kinds: ["user_input", "assistant_text"] }, order: "oldest", limit: 1, projection: "references" };
	const first = await inspectHistory(fixture, "history_list_items", params);
	const firstDetails = first.details as { items: Array<{ entryId: string }>; nextCursor: string; totalMatches: number };
	assert.equal(firstDetails.items[0].entryId, ids[0]);
	assert.equal(firstDetails.totalMatches, 3);
	fixture.sessionManager.appendMessage({ role: "user", content: "fourth", timestamp: Date.now() });
	const second = await inspectHistory(fixture, "history_list_items", { ...params, filter: { kinds: ["assistant_text", "user_input"] }, cursor: firstDetails.nextCursor });
	assert.equal((second.details as { items: Array<{ entryId: string }> }).items[0].entryId, ids[1]);
	assert.equal((second.details as { totalMatches: number }).totalMatches, 3);
	const bounded = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["user_input"], afterEntryId: ids[0], beforeEntryId: ids[2] } });
	assert.deepEqual((bounded.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), [ids[1]]);
	const resized = await inspectHistory(fixture, "history_list_items", { ...params, cursor: firstDetails.nextCursor, projection: "text", maxChars: 450, limit: 40 });
	assert.deepEqual((resized.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), ids.slice(1));
	for (const changed of [{ order: "newest" }, { filter: { kinds: ["tool_result"] } }]) {
		await assert.rejects(() => inspectHistory(fixture, "history_list_items", { ...params, ...changed, cursor: firstDetails.nextCursor }), /history_cursor_invalid/);
	}
	for (const invalid of [{ scope: "all" }, { filter: { roles: ["user"] } }, { filter: { statuses: ["suceeded"] } }, { filter: { afterEntryId: ids[2], beforeEntryId: ids[0] } }, { filter: { beforeEntryId: "missing" } }]) {
		await assert.rejects(() => inspectHistory(fixture, "history_list_items", invalid), /history validation failed/);
	}
	const oldCursor = JSON.stringify({ ...JSON.parse(firstDetails.nextCursor), version: 2 });
	await assert.rejects(() => inspectHistory(fixture, "history_list_items", { ...params, cursor: oldCursor }), /history_cursor_invalid/);
});

test("history exchange reads preserve repeated call IDs, multiple results, and unresolved calls", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const manager = fixture.sessionManager;
	const call = manager.appendMessage(fauxAssistantMessage([{ type: "text", text: "run both" },
		fauxToolCall("bash", { command: "first-command" }, { id: "repeated" }), fauxToolCall("read", { path: "second-path" }, { id: "other" })]));
	const result = (id: string, text: string) => manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: id, content: [{ type: "text", text }], isError: false, timestamp: Date.now() });
	const firstResult = result("repeated", "first result");
	manager.appendCustomEntry("intervening-metadata", { marker: true });
	const correctedResult = result("repeated", "corrected result");
	const otherResult = result("other", "other result");
	manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", { command: "new-command" }, { id: "repeated" })));
	const laterResult = result("repeated", "later batch result");
	const exchange = await inspectHistory(fixture, "history_read", { entryId: firstResult, view: "exchange" });
	const details = exchange.details as { items: Array<Record<string, any>>; relation: Record<string, any> };
	assert.deepEqual(details.items.map((item) => item.entryId), [call, firstResult, correctedResult]);
	assert.equal(details.relation.missingResultCount, 0);
	assert.equal(details.items[0].toolCalls.length, 1);
	assert.equal(details.items[0].toolCalls[0].contentIndex, 1);
	assert.equal(JSON.stringify(exchange).includes("second-path"), false);
	assert.equal(details.items.some((item) => item.entryId === laterResult), false);
	const selected = await inspectHistory(fixture, "history_read", { entryId: call, view: "exchange", contentIndex: 2 });
	assert.deepEqual((selected.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), [call, otherResult]);
	const block = await inspectHistory(fixture, "history_read", { entryId: call, contentIndex: 1, projection: "text" });
	assert.match((block.details as { text: string }).text, /first-command/);
	assert.equal(JSON.stringify(block.content).includes("second-path"), false);
	const incomplete = manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", {}, { id: "pending" })));
	const pending = await inspectHistory(fixture, "history_read", { entryId: incomplete, view: "exchange" });
	assert.equal((pending.details as { relation: { missingResultCount: number } }).relation.missingResultCount, 1);
	const orphan = result("missing-call", "orphan result");
	const missing = await inspectHistory(fixture, "history_read", { entryId: orphan, view: "exchange" });
	assert.equal((missing.details as { relation: { missingCall: boolean } }).relation.missingCall, true);
});

test("history related-view pagination freezes neighborhoods and rejects mixed read modes", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const ids = ["before", "anchor", "after"].map((content) => fixture.sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	const params = { entryId: ids[1], view: "neighbors", before: 1, after: 2, projection: "references", limit: 1 };
	const first = await inspectHistory(fixture, "history_read", params);
	const data = first.details as { items: Array<{ entryId: string }>; nextCursor: string; totalMatches: number };
	assert.equal(data.items[0].entryId, ids[0]);
	assert.equal(data.totalMatches, 3);
	fixture.sessionManager.appendMessage({ role: "user", content: "new after", timestamp: Date.now() });
	const second = await inspectHistory(fixture, "history_read", { ...params, cursor: data.nextCursor });
	assert.equal((second.details as { items: Array<{ entryId: string }> }).items[0].entryId, ids[1]);
	assert.equal((second.details as { totalMatches: number }).totalMatches, 3);
	for (const invalid of [{ ...params, offset: 0 }, { entryId: ids[1], view: "entry", cursor: data.nextCursor }, { ...params, contentIndex: 0 }, { ...params, before: 21 }]) {
		await assert.rejects(() => inspectHistory(fixture, "history_read", invalid), /history validation failed/);
	}
	await assert.rejects(() => inspectHistory(fixture, "history_read", { ...params, after: 1, cursor: data.nextCursor }), (error: Error) => error.message.startsWith("history_cursor_invalid:"));
});

test("history preserves empty assistant failures as metadata and neighborhood anchors", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const id = fixture.sessionManager.appendMessage(fauxAssistantMessage([], { stopReason: "error", errorMessage: "provider timeout evidence" }));
	const listed = await inspectHistory(fixture, "history_list_items", { filter: { statuses: ["failed"] } });
	const details = listed.details as { items: Array<{ entryId: string; kinds: string[]; snippet: string }> };
	assert.equal(details.items[0].entryId, id);
	assert.deepEqual(details.items[0].kinds, ["metadata"]);
	assert.match(details.items[0].snippet, /provider timeout evidence/);
	const neighbors = await inspectHistory(fixture, "history_read", { entryId: id, view: "neighbors", before: 0, after: 0 });
	assert.equal((neighbors.details as { totalMatches: number }).totalMatches, 1);
	assert.equal((neighbors.details as { items: Array<{ entryId: string }> }).items[0].entryId, id);
	const textOnly = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["assistant_text"] } });
	assert.deepEqual((textOnly.details as { items: unknown[] }).items, []);
	const read = await inspectHistory(fixture, "history_read", { entryId: id });
	assert.match((read.details as { text: string }).text, /provider timeout evidence/);
});

test("history search block coordinates round-trip through exact UTF-16 reads", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const result = fixture.sessionManager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "coordinate-call", isError: false,
		content: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }, { type: "text", text: "前缀 🐱 target 尾部" }], timestamp: Date.now() });
	const call = fixture.sessionManager.appendMessage(fauxAssistantMessage([{ type: "text", text: "calling" }, fauxToolCall("bash", { command: "run --mode fast" }, { id: "coordinate-invocation" })]));
	for (const [query, expectedId, kind] of [["target", result, "tool_result"], ["image/png", result, "tool_result"], ["--mode", call, "tool_call"]]) {
		const searched = await inspectHistory(fixture, "history_search", { query, filter: { kinds: [kind] } });
		const item = (searched.details as { items: Array<{ entryId: string; match: { contentIndex: number; offset: number } }> }).items[0];
		assert.equal(item.entryId, expectedId);
		const read = await inspectHistory(fixture, "history_read", { entryId: item.entryId, contentIndex: item.match.contentIndex, offset: item.match.offset, length: query.length });
		assert.equal((read.details as { text: string }).text, query);
	}
	fixture.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "cross" }, { type: "text", text: "boundary" }], timestamp: Date.now() });
	const spanning = await inspectHistory(fixture, "history_search", { query: "cross\nboundary", filter: { kinds: ["user_input"] } });
	assert.equal((spanning.details as { items: Array<{ match: { spansBlocks: boolean } }> }).items[0].match.spansBlocks, true);
});

test("history read explains view conflicts and supplies exact bounded continuation", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const id = fixture.sessionManager.appendMessage({ role: "user", content: "A".repeat(1000), timestamp: Date.now() });
	for (const limit of [1, 5]) await assert.rejects(() => inspectHistory(fixture, "history_read", { entryId: id, view: "entry", projection: "text", limit }), (error: Error) => {
		assert.match(error.message, /limit/);
		assert.match(error.message, /length/);
		return true;
	});
	for (const view of ["exchange", "neighbors"]) await assert.rejects(() => inspectHistory(fixture, "history_read", { entryId: id, view, offset: 0, length: 20 }), (error: Error) => {
		assert.match(error.message, /offset.*length/);
		assert.match(error.message, /Remove.*limit/);
		return true;
	});
	const first = await inspectHistory(fixture, "history_read", { entryId: id, projection: "text", length: 20 });
	const details = first.details as { nextRead: Record<string, unknown>; pageEnd: string; length: number };
	assert.equal(details.pageEnd, "length");
	assert.equal(details.length, 20);
	const second = await inspectHistory(fixture, "history_read", details.nextRead);
	assert.equal((second.details as { offset: number }).offset, 20);
	assert.match(JSON.stringify(first.content), /More text: call history_read with/);
});


test("unmeasured input records expose no invented coverage and reject mixed formats", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
	const data = { schemaVersion: 6, kind: "agent-checkpoint", ledger: "Saved by the agent.", sourceReferences: [], sourceWindowId: "initial", requestHistoryPosition: { entryId: null, branchDepth: 0 }, inputCoverage: UNMEASURED_INPUT_RECORD };
	for (const invalid of [
		{ ...data, inputCoverage: { ...UNMEASURED_INPUT_RECORD, omittedRanges: [] } },
		{ ...data, inputCoverage: { ...UNMEASURED_INPUT_RECORD, baseCheckpointEntryId: "invented-basis" } },
		{ ...data, schemaVersion: 2 },
	]) {
		const entryId = fixture.sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, invalid);
		const read = await inspectHistory(fixture, "history_read", { entryId, projection: "references" });
		assert.equal((read.details as any).fitsCurrentLedgerBudget, false);
		assert.deepEqual((read.details as any).inputRecord, { measurement: "unavailable" });
	}
	const entryId = fixture.sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, data);
	const read = await inspectHistory(fixture, "history_read", { entryId });
	assert.deepEqual((read.details as any).inputRecord, { measurement: "unmeasured", source: "agent-context", recoveryBasis: null });
	assert.doesNotMatch((read.details as any).text, /omittedRanges|Input record browse calls/);
});

test("unchanged compactions reuse the delta owner and custom instructions request a new cumulative delta", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage("Executed once; source is available."), fauxAssistantMessage("Ready for recovery.")]);
	await session.prompt("Track this operation. " + "source material ".repeat(80));
	await session.prompt("Prepare the recovery summary. " + "current request ".repeat(80));
	ledgerFaux.setResponses([fauxAssistantMessage("Operation completed once; first-delta.")]);
	await session.compact();
	const first = latestCompaction(manager.getBranch());
	for (let index = 0; index < 2; index++) {
		manager.appendCustomMessageEntry(REMINDER_MESSAGE_TYPE, "checkpoint budget reminder ".repeat(20), false);
		await session.compact();
		assert.deepEqual((latestCompaction(manager.getBranch()).details as LedgerCompactionDetails).delta, { status: "reused", sourceCompactionEntryId: first.id });
	}
	assert.equal(ledgerFaux.state.callCount, 1);
	assert.equal(checkpointEntries(manager.getBranch()).length, 0);
	const latest = manager.appendCustomMessageEntry(REMINDER_MESSAGE_TYPE, "checkpoint budget reminder ".repeat(20), false);
	ledgerFaux.setResponses([(context) => {
		assert.match(JSON.stringify(context.messages), /first-delta/);
		assert.match(JSON.stringify(context.messages), /Focus on verification/);
		assert.doesNotMatch(getCurrentSystemPrompt(context.messages), /Write a recovery ledger/);
		return fauxAssistantMessage("Operation completed; verification pending. second-delta.");
	}]);
	await session.compact("Focus on verification");
	const second = latestCompaction(manager.getBranch());
	const record = generatedDelta(second);
	assert.equal(record.scope.afterEntryId, null);
	assert.equal(record.scope.throughEntryId, latest);
	assert.equal(record.inputCoverage.baseDeltaCompactionEntryId, first.id);
	assert.equal(record.inputCoverage.historyScope.afterEntryId, generatedDelta(first).scope.throughEntryId);
	const listed = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["compaction_delta"] }, order: "oldest" });
	assert.deepEqual((listed.details as any).items.map((item: any) => item.entryId), [first.id, second.id]);
	assert.deepEqual((listed.details as any).items.map((item: any) => item.active), [false, true]);
	const checkpoints = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["checkpoint"] } });
	assert.deepEqual((checkpoints.details as any).items, []);
	const windows = await inspectHistory(fixture, "history_list_windows", { limit: 1 });
	assert.equal((windows.details as any).windows[0].deltaCompactionEntryId, second.id);
	assert.equal((windows.details as any).windows[0].checkpointCount, 0);
});

test("delta selection distinguishes maintenance, filtered messages and recovered history evidence", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, ledgerFaux } = fixture;
	manager.appendMessage({ role: "user", content: "Track the changes. " + "source material ".repeat(80), timestamp: Date.now() });
	const mixed = manager.appendMessage(fauxAssistantMessage([{ type: "text", text: "Observed new decision." }, fauxToolCall("checkpoint", { ledger: "excluded-checkpoint-argument" }, { id: "maintenance-call" })]));
	const receipt = manager.appendMessage({ role: "toolResult", toolName: "checkpoint", toolCallId: "maintenance-call", isError: false, content: [{ type: "text", text: "excluded-checkpoint-receipt" }], timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage(fauxToolCall("history_read", { entryId: mixed }, { id: "history-evidence" })));
	const evidence = manager.appendMessage({ role: "toolResult", toolName: "history_read", toolCallId: "history-evidence", isError: false, content: [{ type: "text", text: "Recovered user correction: only staging." }], timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "Continue with the corrected target. " + "current request ".repeat(80), timestamp: Date.now() });
	ledgerFaux.setResponses([(context) => {
		const text = JSON.stringify(context.messages);
		assert.match(text, /Observed new decision/);
		assert.match(text, /Recovered user correction: only staging/);
		assert.doesNotMatch(text, /excluded-checkpoint/);
		return fauxAssistantMessage("User corrected the target to staging.");
	}]);
	await session.compact();
	const coverage = generatedDelta(latestCompaction(manager.getBranch())).inputCoverage;
	assert.equal(coverage.projections.find((part) => part.entryId === mixed)?.kind, "filtered-entry");
	assert.ok(coverage.excludedRanges.some((range) => range.reason === "maintenance" && range.fromEntryId === receipt && range.toEntryId === receipt));
	const entries = manager.getBranch();
	const evidenceIndex = entries.findIndex((entry) => entry.id === evidence);
	assert.ok(coverage.fullRanges.some((range) => entries.findIndex((entry) => entry.id === range.fromEntryId) <= evidenceIndex && entries.findIndex((entry) => entry.id === range.toEntryId) >= evidenceIndex));
});

test("oversized windows summarize history before Pi's retained tail with truncated tool results", async (t) => {
	const fixture = await createFixture(false, [], 64, { contextWindow: 16_000, maxTokens: 1_024, compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, ledgerFaux } = fixture;
	manager.appendMessage({ role: "user", content: "Inspect the build log.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", { command: "make" }, { id: "large-call" })));
	const large = manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "large-call", isError: false, content: [{ type: "text", text: "build log line ".repeat(6_000) }], timestamp: Date.now() });
	const observed = manager.appendMessage(fauxAssistantMessage("The build failed at link time."));
	manager.appendMessage({ role: "user", content: "TAIL-MARKER " + "tail request ".repeat(40), timestamp: Date.now() });
	ledgerFaux.setResponses([(context) => {
		const text = JSON.stringify(context.messages);
		assert.match(text, /\[\.\.\. \d+ more characters\]/);
		assert.doesNotMatch(text, /TAIL-MARKER/);
		return fauxAssistantMessage("Build failed at link time.");
	}]);
	await session.compact();
	const first = latestCompaction(manager.getBranch());
	const record = generatedDelta(first);
	const branch = manager.getBranch();
	assert.equal(record.scope.throughEntryId, branch[branch.findIndex((entry) => entry.id === first.firstKeptEntryId) - 1].id);
	assert.equal(record.scope.throughEntryId, observed);
	const truncated = record.inputCoverage.projections.find((part) => part.entryId === large);
	assert.equal(truncated?.kind, "truncated-entry");
	assert.ok(truncated.providedChars < truncated.totalChars);

	manager.appendMessage(fauxAssistantMessage("Handled the tail request."));
	manager.appendMessage({ role: "user", content: "next request ".repeat(40), timestamp: Date.now() });
	ledgerFaux.setResponses([(context) => {
		assert.match(JSON.stringify(context.messages), /TAIL-MARKER/);
		return fauxAssistantMessage("Tail request handled.");
	}]);
	await session.compact();
	const second = generatedDelta(latestCompaction(manager.getBranch()));
	assert.equal(second.inputCoverage.historyScope.afterEntryId, observed);
	assert.equal(ledgerFaux.state.callCount, 2);
});

test("oversized windows apply tail context edits to earlier delta evidence", async (t) => {
	const fixture = await createFixture(false, [], 64, { contextWindow: 16_000, maxTokens: 1_024, compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, ledgerFaux } = fixture;
	const original = manager.appendMessage({ role: "user", content: "ORIGINAL-SENTINEL", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", { command: "make" }, { id: "large-call" })));
	manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "large-call", isError: false, content: [{ type: "text", text: "build log line ".repeat(6_000) }], timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("Observed link failure."));
	manager.appendMessage({ role: "user", content: "tail request ".repeat(40), timestamp: Date.now() });
	manager.appendContextEdit(original, { content: "REPLACEMENT-SENTINEL" });
	ledgerFaux.setResponses([(context) => {
		const text = JSON.stringify(context.messages);
		assert.doesNotMatch(text, /ORIGINAL-SENTINEL/);
		assert.match(text, /REPLACEMENT-SENTINEL/);
		return fauxAssistantMessage("Link failed.");
	}]);
	await session.compact();
	generatedDelta(latestCompaction(manager.getBranch()));
});

test("oversized windows keep an inherited delta owner when Pi's tail starts inside the previous tail", async (t) => {
	const fixture = await createFixture(false, [], 20_000, { contextWindow: 32_000, maxTokens: 1_024, compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, ledgerFaux } = fixture;
	manager.appendMessage({ role: "user", content: "Inspect the old log.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", { command: "make" }, { id: "old-call" })));
	manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "old-call", isError: false, content: [{ type: "text", text: "old log ".repeat(15_000) }], timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("Old observed result."));
	for (let index = 0; index < 3; index++) manager.appendMessage({ role: "user", content: `TAIL-${index} ` + "x".repeat(28_000), timestamp: Date.now() });
	ledgerFaux.setResponses([fauxAssistantMessage("Old log summarized."), fauxAssistantMessage("Tail and new log summarized.")]);
	await session.compact();
	const first = latestCompaction(manager.getBranch());
	generatedDelta(first);
	manager.appendMessage({ role: "user", content: "Check the new log.", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage(fauxToolCall("bash", { command: "check" }, { id: "new-call" })));
	manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "new-call", isError: false, content: [{ type: "text", text: "new log ".repeat(7_500) }], timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("New log observed."));
	await session.compact();
	const second = latestCompaction(manager.getBranch());
	const branch = manager.getBranch();
	assert.ok(branch.findIndex((entry) => entry.id === second.firstKeptEntryId) < branch.findIndex((entry) => entry.id === first.id), "Pi's tail starts inside the previous retained tail");
	const record = generatedDelta(second);
	assert.equal(record.inputCoverage.baseDeltaCompactionEntryId, first.id);
	assert.ok(record.inputCoverage.projections.some((part) => part.kind === "truncated-entry"));
});

test("older schemas and corrupt recovery sources stop resume instead of falling back", async (t) => {
	for (const source of ["older-schema", "missing-source", "wrong-kind"] as const) {
		const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
		faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Valid initial baseline." })), fauxAssistantMessage("saved")]);
		await session.prompt("Save working state.");
		const original = checkpointEntries(manager.getBranch()).at(-1)!;
		const data = structuredClone(original.data) as Record<string, any>;
		if (source === "older-schema") data.schemaVersion = 4;
		if (source === "missing-source") {
			data.requestHistoryPosition.entryId = "off-branch-source";
			data.inputCoverage.snapshotThrough = "off-branch-source";
		}
		if (source === "wrong-kind") data.kind = "compaction-delta";
		manager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, data);
		await session.reload();
		let called = false;
		faux.setResponses([() => { called = true; return fauxAssistantMessage("must not receive an older baseline"); }]);
		const errorsBefore = extensionErrors.length;
		await session.prompt("Resume the current baseline.");
		assert.equal(called, false);
		const errors = extensionErrors.splice(errorsBefore);
		assert.ok(errors.length > 0);
		assert.ok(errors.every((error) => /incompatible|invalid schema|not an ancestor/.test(error.error)));
		await assert.rejects(session.compact(), /Compaction cancelled/);
		assert.equal(ledgerFaux.state.callCount, 0);
	}
});

test("compaction provenance must match its native owner even when corrupted IDs are ancestors", async (t) => {
	for (const field of ["firstKeptEntryId", "sourceBranchTip"] as const) {
		const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
		faux.setResponses([fauxAssistantMessage("First result."), fauxAssistantMessage("Second result.")]);
		await session.prompt("First task.");
		await session.prompt("Current task " + "evidence ".repeat(80));
		ledgerFaux.setResponses([fauxAssistantMessage("Observed subsequent results.")]);
		await session.compact();
		const owner = latestCompaction(manager.getBranch());
		const details = owner.details as LedgerCompactionDetails;
		const other = manager.getBranch().find((entry) => entry.type === "message" && entry.id !== details[field])!;
		details[field] = other.id;
		let called = false;
		faux.setResponses([() => { called = true; return fauxAssistantMessage("must not use corrupt recovery"); }]);
		const errorsBefore = extensionErrors.length;
		await session.prompt("Resume.");
		assert.equal(called, false);
		const errors = extensionErrors.splice(errorsBefore);
		assert.ok(errors.length > 0);
		assert.ok(errors.every((error) => /provenance disagrees/.test(error.error)));
	}
});

test("committed compaction restarts the work count beyond retained history across reload", async (t) => {
	// A 28800-token boundary with a 6400-token soft lead time gives a 7466-token interval.
	const fixture = await createFixture(true, [], 5000, { contextWindow: 32000, maxTokens: 512, reserveTokens: 0, compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Preserve the task state." })), fauxAssistantMessage("Saved.")]);
	await session.prompt("Save the baseline.");
	const checkpoint = checkpointEntries(manager.getBranch()).at(-1)!;
	const original = JSON.stringify(checkpoint.data);
	manager.appendMessage({ role: "user", content: "Earlier work " + "x".repeat(30000), timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "Retained work " + "r".repeat(40000), timestamp: Date.now() });
	ledgerFaux.setResponses([fauxAssistantMessage("Subsequent work remains available in history.")]);
	await session.compact();
	const compact = latestCompaction(manager.getBranch());
	const entries = manager.getBranch();
	const compactIndex = entries.findIndex((entry) => entry.id === compact.id);
	const retained = entries.slice(entries.findIndex((entry) => entry.id === compact.firstKeptEntryId), compactIndex).flatMap(sessionEntryToContextMessages);
	assert.ok(retained.reduce((total, message) => total + estimateTokens(message), 0) >= 7466);
	const notices = () => manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER_MESSAGE_TYPE);
	for (const reload of [false, true]) {
		if (reload) await session.reload();
		await toolBatchPrompt(session, faux, "Resume.");
		assert.equal(notices().length, 0, "retained pre-compaction work must not bring a checkpoint request");
	}
	manager.appendMessage({ role: "user", content: "New work " + "n".repeat(30000), timestamp: Date.now() });
	await toolBatchPrompt(session, faux, "Continue.");
	assert.equal(notices().length, 1);
	const notice = notices()[0];
	assert.equal(notice.type, "custom_message");
	if (notice.type === "custom_message") {
		const details = notice.details as { windowId: string; checkpointEntryId: string; fromEntryId: string };
		assert.equal(details.windowId, (compact.details as LedgerCompactionDetails).windowId);
		assert.equal(details.checkpointEntryId, checkpoint.id);
		assert.ok(manager.getBranch().findIndex((entry) => entry.id === details.fromEntryId) > compactIndex);
	}
	assert.equal(JSON.stringify(checkpoint.data), original);
});

test("a new edit to retained earlier evidence is supplied to the next cumulative delta", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage("old-fact-sentinel")]);
	await session.prompt("first task " + "x".repeat(4000));
	const fact = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant")!;
	ledgerFaux.setResponses([fauxAssistantMessage("neutral first delta")]);
	await session.compact();
	assert.ok(manager.buildSessionProjection().entries.some((entry) => entry.sourceEntry.id === fact.id && entry.messages.length > 0));
	const first = latestCompaction(manager.getBranch());
	const original = JSON.stringify(first.details);
	const edit = manager.appendContextEdit(fact.id, { content: "corrected-fact-sentinel" });
	manager.appendMessage({ role: "user", content: "subsequent work " + "y".repeat(4000), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("later tail"));
	let input = "";
	ledgerFaux.setResponses([(context) => { input = JSON.stringify(context.messages); return fauxAssistantMessage("corrected cumulative delta"); }]);
	await session.compact();
	assert.match(input, /corrected-fact-sentinel/);
	assert.doesNotMatch(input, /old-fact-sentinel/);
	assert.match(input, new RegExp(`pi://entry/${edit}`));
	assert.ok(generatedDelta(latestCompaction(manager.getBranch())).inputCoverage.projections.some((part) => part.entryId === fact.id && part.editEntryId === edit));
	assert.equal(JSON.stringify(first.details), original);
});

test("edits after compaction preserve the saved recovery text and expose changes through history", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Keep source evidence available.", sourceQuotes: ["raw-task-secret-sentinel"] })), fauxAssistantMessage("neutral result")]);
	await session.prompt("raw-task-secret-sentinel " + "x".repeat(1000));
	const task = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!;
	ledgerFaux.setResponses([fauxAssistantMessage("neutral delta")]);
	await session.compact("retain verification focus");
	const owner = latestCompaction(manager.getBranch());
	const original = JSON.stringify(owner);
	for (const replacement of [{ content: "corrected-task-sentinel" }, null]) {
		manager.appendContextEdit(task.id, replacement);
		await session.reload();
		let request = "";
		faux.setResponses([(context) => {
			request = JSON.stringify(context.messages);
			return fauxAssistantMessage("neutral continuation");
		}]);
		await session.prompt("continue");
		assert.ok(request.includes(JSON.stringify(owner.summary).slice(1, -1)));
		assert.match(request, /retain verification focus/);
		const edited = await inspectHistory(fixture, "history_read", { entryId: manager.getBranch().filter(e => e.type === "context_edit").at(-1)!.id });
		if (replacement) assert.match(JSON.stringify(edited.content), /corrected-task-sentinel/);
		assert.equal(JSON.stringify(owner), original);
	}
});

test("native compaction declines a small session without generating a delta or changing the branch", async (t) => {
	const fixture = await createFixture(false, [], 20_000, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	fixture.faux.setResponses([fauxAssistantMessage("short answer")]);
	await fixture.session.prompt("short request");
	const before = structuredClone(fixture.sessionManager.getBranch());
	await assert.rejects(fixture.session.compact("refresh the ledger"), /Nothing to compact/);
	assert.deepEqual(fixture.sessionManager.getBranch(), before);
	assert.equal(fixture.ledgerFaux.state.callCount, 0);
});

test("context edit history exposes replacement image references and pixels", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const anchor = manager.appendMessage({ role: "user", content: "original task text", timestamp: Date.now() });
	const taskEdit = manager.appendContextEdit(anchor, { content: [{ type: "image", mimeType: "image/png", data: BLUE_3X2_PNG }] });
	const target = manager.appendCustomMessageEntry("edited-image", "original custom text", false);
	const edit = manager.appendContextEdit(target, { content: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }] });
	manager.appendMessage(fauxAssistantMessage("recent evidence ".repeat(100)));
	let deltaInput = "";
	ledgerFaux.setResponses([(context) => { deltaInput = JSON.stringify(context.messages); return fauxAssistantMessage(`neutral image delta\n<source-references>${JSON.stringify([{ entryId: anchor }])}</source-references>`); }]);
	await session.compact();
	assert.match(deltaInput, new RegExp(`pi://entry/${taskEdit}/content/0`));
	assert.match(deltaInput, new RegExp(`pi://entry/${edit}/content/0`));
	assert.doesNotMatch(deltaInput, new RegExp(`pi://entry/(${target}|${anchor})/content/0`));
	assert.match(latestCompaction(manager.getBranch()).summary, new RegExp(taskEdit));
	const history = await inspectHistory(fixture, "history_read", { entryId: edit });
	assert.match(JSON.stringify(history.content), new RegExp(`pi://entry/${edit}/content/0`));
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("history_read", { entryId: edit, view: "image", contentIndex: 0 })),
		fauxAssistantMessage("replacement image read"),
	]);
	await session.prompt("read the replacement image");
	const result = messageEntries(manager.getBranch()).find((entry) => entry.message.role === "toolResult")!;
	assert.ok(result && result.message.role === "toolResult");
	assert.equal(result.message.isError, false);
	assert.ok(result.message.content.some((block) => block.type === "image"));
	assert.match(toolResultText(result), new RegExp(`pi://entry/${edit}/content/0`));
});

test("text-only history views exclude image metadata from context replacements", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const target = fixture.sessionManager.appendCustomMessageEntry("replaced", "original", false);
	const edit = fixture.sessionManager.appendContextEdit(target, { content: [
		{ type: "text", text: "replacement-text-sentinel" },
		{ type: "image", mimeType: "image/png", data: RED_2X2_PNG },
	] });
	for (const [tool, args] of [
		["history_read", { entryId: edit }],
		["history_list_items", { filter: { kinds: ["metadata"] } }],
		["history_search", { query: "replacement-text-sentinel", filter: { kinds: ["metadata"] } }],
	] as const) {
		const result = await inspectHistory(fixture, tool, { ...args, projection: "text" });
		assert.match(JSON.stringify(result.content), /replacement-text-sentinel/);
		assert.doesNotMatch(JSON.stringify(result.content), /image\/png|\[image|\/content\/1/);
	}
});

test("Pi context edits retain complete source text across reload and branch navigation", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	const source = manager.appendMessage({ role: "user", content: "original-anchor " + "x".repeat(4000), timestamp: Date.now() });
	const originalLeaf = manager.appendMessage(fauxAssistantMessage("original branch boundary"));
	manager.appendContextEdit(source, { content: "first-edit " + "y".repeat(4000) });
	manager.appendContextEdit(source, { content: "latest-edit " + "z".repeat(4000) });
	await session.reload();
	let request = "";
	faux.setResponses([(context) => {
		request = JSON.stringify(context.messages);
		return fauxAssistantMessage("edited input verified");
	}]);
	await session.prompt("continue after replacement");
	assert.match(request, /latest-edit/);
	assert.ok(request.includes("latest-edit " + "z".repeat(4000)));
	assert.doesNotMatch(request, /original-anchor|first-edit/);
	await session.navigateTree(originalLeaf, { summarize: false });
	request = "";
	faux.setResponses([(context) => {
		request = JSON.stringify(context.messages);
		return fauxAssistantMessage("original branch verified");
	}]);
	await session.prompt("continue from the original branch");
	assert.match(request, /original-anchor/);
	assert.doesNotMatch(request, /latest-edit|first-edit/);
});

test("history image provenance describes the model-normalized result persisted by Pi", async (t) => {
	const fixture = await createFixture(false, [], 70, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	await session.setModel({ ...faux.getModel(), inputLimits: { images: { resize: { maxWidth: 1, maxHeight: 1 } } } });
	const source = manager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: RED_2X2_PNG }], timestamp: Date.now() });
	let request: Context | undefined;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("history_read", { entryId: source, view: "image", contentIndex: 0 })),
		(context) => {
			request = context;
			return fauxAssistantMessage("image verified");
		},
	]);
	await session.prompt("read the source image");
	assert.ok(request);
	const providerResult = request.messages.find((message) => message.role === "toolResult");
	assert.ok(providerResult && providerResult.role === "toolResult");
	const providerImage = providerResult.content.find((block) => block.type === "image");
	assert.ok(providerImage);
	assert.equal(Buffer.from(providerImage.data, "base64").readUInt32BE(16), 1);
	const result = messageEntries(manager.getBranch()).find((entry) => entry.message.role === "toolResult")!;
	assert.ok(result && result.message.role === "toolResult");
	const details = result.message.details as { sourceDecodedBytes: number };
	assert.equal(details.sourceDecodedBytes, Buffer.from(RED_2X2_PNG, "base64").length);
	assert.equal("normalizedEncodedBytes" in details, false);
	assert.match(toolResultText(result), /^Image pi:\/\/entry\/.+ \(image\/png, \d+ bytes\)\./);
	assert.ok(result.message.content.length >= 2);

});

test("canonical context edits govern delta, task recovery and source mapping while history retains originals", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const omitted = manager.appendMessage({ role: "user", content: "omitted-user-sentinel", timestamp: Date.now() });
	const replaced = manager.appendMessage({ role: "user", content: "original-user-sentinel", timestamp: Date.now() });
	const abandoned = manager.appendMessage(fauxAssistantMessage("abandoned-assistant-sentinel"));
	manager.appendContextEdit(omitted, null);
	manager.appendContextEdit(abandoned, null);
	const editId = manager.appendContextEdit(replaced, { content: "effective-user-sentinel" });
	manager.appendMessage(fauxAssistantMessage("subsequent evidence ".repeat(100)));
	manager.appendMessage({ role: "user", content: "current task", timestamp: Date.now() });
	let deltaInput = "";
	ledgerFaux.setResponses([(context) => {
		deltaInput = JSON.stringify(context.messages);
		return fauxAssistantMessage("Observed effective input.");
	}]);
	await session.compact();
	assert.match(deltaInput, /effective-user-sentinel/);
	assert.doesNotMatch(deltaInput, /omitted-user-sentinel|original-user-sentinel|abandoned-assistant-sentinel/);
	const owner = latestCompaction(manager.getBranch());
	assert.doesNotMatch(owner.summary, /omitted-user-sentinel|original-user-sentinel|abandoned-assistant-sentinel/);
	const coverage = generatedDelta(owner).inputCoverage;
	assert.ok(coverage.projections.some((part) => part.entryId === replaced && part.kind === "context-edit" && part.editEntryId === editId));
	assert.ok(coverage.excludedRanges.some((range) => range.reason === "context-omitted" && range.fromEntryId === omitted));
	const raw = await inspectHistory(fixture, "history_read", { entryId: replaced });
	assert.match(JSON.stringify(raw.content), /original-user-sentinel/);
	assert.match(JSON.stringify(raw.content), new RegExp(editId));
	const edit = await inspectHistory(fixture, "history_read", { entryId: editId });
	assert.match(JSON.stringify(edit.content), /effective-user-sentinel/);
	assert.match(JSON.stringify(edit.content), new RegExp(replaced));
	await session.reload();
	let request = "";
	faux.setResponses([(context) => {
		request = JSON.stringify(context.messages);
		return fauxAssistantMessage("resumed");
	}]);
	await session.prompt("continue");
	assert.ok(request);
	assert.doesNotMatch(request, /omitted-user-sentinel|original-user-sentinel|abandoned-assistant-sentinel/);
});

test("fixed recovery and native tails survive repeated checkpoints, delta failures and compactions", async (t) => {
	const preparations: string[] = [];
	const observer = (pi: ExtensionAPI) => { pi.on("session_before_compact", async event => { preparations.push(event.preparation.firstKeptEntryId); }); };
	const fixture = await createFixture(true, [observer], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage("initial evidence")]);
	await session.prompt("Original constraint. " + "seed ".repeat(300));
	const owners: Array<{ entry: Extract<SessionEntry, { type: "compaction" }>; serialized: string }> = [];
	for (let cycle = 0; cycle < 5; cycle++) {
		const before = JSON.stringify(manager.getBranch());
		ledgerFaux.setResponses([(context) => {
			assert.equal(JSON.stringify(manager.getBranch()), before, "delta request must not change the main transcript");
			assert.doesNotMatch(JSON.stringify(context.messages), /# Ledger Context Recovery|\[truncated; complete entry/);
			return cycle === 3 ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid api key" }) : fauxAssistantMessage(`cumulative-delta-${cycle}`);
		}]);
		await session.compact();
		const owner = latestCompaction(manager.getBranch());
		assert.equal(owner.firstKeptEntryId, preparations.at(-1));
		assert.doesNotMatch(owner.summary, /<recent-interaction>|<source-recovery>/);
		if (cycle === 3) assert.equal((owner.details as LedgerCompactionDetails).delta.status, "stale");
		owners.push({ entry: owner, serialized: JSON.stringify(owner) });
		const contexts: Context[] = [];
		for (let step = 0; step < 3; step++) {
			faux.setResponses([
				(context) => { contexts.push(structuredClone(context)); return cycle === 1 || cycle === 3 ? fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: `baseline-${cycle}-${step}` })) : fauxAssistantMessage("Continue work."); },
				(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Checkpoint saved."); },
			]);
			await session.prompt(`cycle ${cycle} work ${step} ` + "evidence ".repeat(40));
		}
		await assertAppendOnlyRequests(contexts, faux);
		for (const saved of owners) assert.equal(JSON.stringify(saved.entry), saved.serialized);
		await session.reload();
	}
});

test("delta supplies complete current-window text, inherits its baseline and declines oversized input", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false, contextWindow: 32000, maxTokens: 512, reserveTokens: 0 });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const raw = "window-one-only " + "准确🐱内容-".repeat(300);
	manager.appendMessage({ role: "user", content: raw, timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("recent tail"));
	ledgerFaux.setResponses([(context) => { assert.ok(JSON.stringify(context.messages).includes(raw)); return fauxAssistantMessage("inherited-first-delta"); }]);
	await session.compact();
	const first = latestCompaction(manager.getBranch());
	const original = JSON.stringify(first);
	manager.appendMessage({ role: "user", content: "new-window-evidence " + "next ".repeat(200), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("second tail"));
	ledgerFaux.setResponses([(context) => {
		const input = JSON.stringify(context.messages);
		assert.match(input, /inherited-first-delta/);
		assert.match(input, /new-window-evidence/);
		assert.doesNotMatch(input, /window-one-only|# Ledger Context Recovery/);
		return fauxAssistantMessage("inherited-second-delta");
	}]);
	await session.compact();
	const second = latestCompaction(manager.getBranch());
	assert.equal(generatedDelta(second).inputCoverage.baseDeltaCompactionEntryId, first.id);
	assert.equal(generatedDelta(second).scope.afterEntryId, null);
	assert.equal(JSON.stringify(first), original);
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "new-baseline" })), fauxAssistantMessage("saved")]);
	await session.prompt("Save the reconstructed state.");
	const base = checkpointEntries(manager.getBranch()).at(-1)!;
	const whole = "whole post-checkpoint text " + "z".repeat(10000);
	manager.appendMessage({ role: "user", content: whole, timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("third tail"));
	ledgerFaux.setResponses([(context) => {
		const input = JSON.stringify(context.messages);
		assert.ok(input.includes(whole));
		assert.match(input, /new-baseline/);
		assert.doesNotMatch(input, /inherited-second-delta/);
		return fauxAssistantMessage("new-baseline-delta");
	}]);
	await session.compact();
	const third = latestCompaction(manager.getBranch());
	assert.equal(generatedDelta(third).baseCheckpointEntryId, base.id);
	assert.equal(generatedDelta(third).inputCoverage.baseDeltaCompactionEntryId, null);
	const calls = ledgerFaux.state.callCount;
	manager.appendMessage({ role: "user", content: "too-large-".repeat(50000), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("fourth tail"));
	await session.compact();
	assert.equal(ledgerFaux.state.callCount, calls, "oversized input must not be silently clipped and sent");
	assert.deepEqual((latestCompaction(manager.getBranch()).details as LedgerCompactionDetails).delta, { status: "stale", sourceCompactionEntryId: third.id });
});


test("history many paginates one snapshot and exact reads preserve requested text and metadata", async (t) => {
	const previous = process.env.LEDGER_CONTEXT_READ_TOKENS;
	process.env.LEDGER_CONTEXT_READ_TOKENS = "800";
	t.after(() => { if (previous === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS; else process.env.LEDGER_CONTEXT_READ_TOKENS = previous; });
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { sessionManager: manager } = fixture;
	const body = "exact\t空格\r\n" + "body".repeat(4000);
	const first = manager.appendMessage({ role: "user", content: body, timestamp: Date.now() });
	const second = manager.appendMessage({ role: "user", content: "second body", timestamp: Date.now() });
	const partial = await inspectHistory(fixture, "history_read", { entryId: first });
	assert.ok((partial.details as any).nextRead);
	const exact = await inspectHistory(fixture, "history_read", { entryId: first, truncate: false });
	assert.equal((exact.details as any).text, `[entry ${first}] user\n${body}`);
	assert.equal((exact.details as any).nextRead, null);
	const slice = await inspectHistory(fixture, "history_read", { entryId: first, offset: 4, length: 9000, truncate: false });
	assert.equal((slice.details as any).text, (`[entry ${first}] user\n${body}`).slice(4, 9004));
	const requested = [{ entryId: first }, { entryId: "missing" }, { entryId: second }];
	const all = await inspectHistory(fixture, "history_read", { view: "many", items: requested, truncate: false });
	assert.deepEqual((all.details as any).items.map((item: any) => [item.entryId, item.status]), [[first, "ok"], ["missing", "error"], [second, "ok"]]);
	assert.equal((all.details as any).nextRead, null);
	const selected = await inspectHistory(fixture, "history_read", { view: "many", truncate: false, items: [{ entryId: first, offset: 5, length: 10 }, { entryId: second }] });
	assert.equal((selected.details as any).items.length, 2);
	assert.equal((selected.details as any).items[0].text, (`[entry ${first}] user\n${body}`).slice(5, 15));
	assert.equal((selected.details as any).pageEnd, "complete");
	assert.equal((selected.details as any).nextRead, null);
	let next: Record<string, unknown> | null = { view: "many", items: [{ entryId: first, offset: 5, length: 8000 }, { entryId: second }] };
	const text = new Map<string, string>();
	let snapshot: string | undefined;
	for (let page = 0; next; page++) {
		assert.ok(page < 100);
		const result = await inspectHistory(fixture, "history_read", next);
		const details = result.details as any;
		assert.ok(textTokenEstimate(result.content.map((block: any) => block.text).join("\n")) <= 800);
		snapshot ??= details.snapshotThrough;
		assert.equal(details.snapshotThrough, snapshot);
		for (const item of details.items) text.set(item.entryId, (text.get(item.entryId) ?? "") + item.text);
		next = details.nextRead;
		if (page === 0) manager.appendMessage({ role: "user", content: "later work", timestamp: Date.now() });
	}
	assert.equal(text.get(first), (`[entry ${first}] user\n${body}`).slice(5, 8005));
	assert.equal(text.get(second), `[entry ${second}] user\nsecond body`);
	for (const tool of ["history_list_items", "history_search"]) {
		const result = await inspectHistory(fixture, tool, { filter: { afterEntryId: first }, truncate: false, ...(tool === "history_search" ? { query: "body" } : {}) });
		assert.ok((result.details as any).items.every((item: any) => !item.truncated));
	}
	const windows = await inspectHistory(fixture, "history_list_windows", { truncate: false });
	assert.ok((windows.details as any).windows.every((window: any) => !window.latestUserPreviewTruncated));
	await assert.rejects(inspectHistory(fixture, "history_read", { entryId: first, truncate: "no" }), /truncate must be a boolean/);
	manager.branch(first);
	await assert.rejects(inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: first }], snapshotThrough: second }), /snapshot is not on/);
});


test("many image reads use Pi's model profile and preserve subsequent provider prefixes", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	await session.setModel({ ...faux.getModel(), inputLimits: { images: { resize: { maxWidth: 3000, maxHeight: 100 } } } });
	const data = highEntropyPng(2500, 10);
	const source = manager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data }], timestamp: Date.now() });
	const wording = manager.appendMessage({ role: "user", content: "Exact evidence\twith spacing.", timestamp: Date.now() });
	const contexts: Context[] = [];
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("history_read", { view: "many", items: [{ entryId: source, view: "image", contentIndex: 0 }, { entryId: wording }], truncate: false })),
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Evidence read."); },
	]);
	await session.prompt("Read both sources.");
	const result = messageEntries(manager.getBranch()).find(entry => entry.message.role === "toolResult" && entry.message.toolName === "history_read")!;
	assert.ok(result && result.message.role === "toolResult");
	const image = result.message.content.find(block => block.type === "image");
	assert.ok(image);
	assert.equal(Buffer.from(image.data, "base64").readUInt32BE(16), 2500, "the extension must not impose its former 2000-pixel cap");
	const saved = JSON.stringify(result);
	faux.setResponses([
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Evidence recorded." })); },
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("Saved."); },
	]);
	await session.prompt("Save and continue.");
	await assertAppendOnlyRequests(contexts, faux);
	assert.equal(JSON.stringify(result), saved);
});

type MultiSearchPage = {
	queries: string[];
	items: Array<{ entryId: string; matchedQueryIndexes: number[]; matchOffset: number; match: { contentIndex?: number; offset: number; spansBlocks?: boolean }; snippet?: string; truncated?: boolean }>;
	totalMatches: number;
	nextCursor: string | null;
	snapshotThrough: string;
};

test("multi-query search unions literal matches and reports query indexes once per entry", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const manager = fixture.sessionManager;
	const firstText = "前缀 🐱 [A+B]. first";
	const first = manager.appendMessage({ role: "user", content: [{ type: "text", text: firstText }], timestamp: Date.now() });
	const second = manager.appendMessage({ role: "user", content: "second FAILURE", timestamp: Date.now() });
	const both = manager.appendMessage({ role: "user", content: "[a+b]. and failure", timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "AABx is not a regex match", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("[A+B]. failure excluded by kind"));
	const queries = ["[A+B].", "failure"];
	const params = { queries, filter: { kinds: ["user_input"] }, order: "oldest" };
	const result = await inspectHistory(fixture, "history_search", params);
	const page = result.details as MultiSearchPage;
	assert.deepEqual(page.queries, queries);
	assert.equal(page.totalMatches, 3);
	assert.deepEqual(page.items.map(item => [item.entryId, item.matchedQueryIndexes]), [[first, [0]], [second, [1]], [both, [0, 1]]]);
	assert.match(JSON.stringify(result.content), /matched query indexes: 0, 1/);
	assert.equal(page.items[0].matchOffset, firstText.indexOf(queries[0]));
	const match = page.items[0].match;
	const read = await inspectHistory(fixture, "history_read", { entryId: first, contentIndex: match.contentIndex, offset: match.offset, length: queries[0].length });
	assert.equal((read.details as { text: string }).text, queries[0]);
	const strict = await inspectHistory(fixture, "history_search", { ...params, caseSensitive: true });
	assert.deepEqual((strict.details as MultiSearchPage).items.map(item => [item.entryId, item.matchedQueryIndexes]), [[first, [0]], [both, [1]]]);
	const duplicate = await inspectHistory(fixture, "history_search", { ...params, queries: ["failure", "failure"] });
	assert.equal((duplicate.details as MultiSearchPage).totalMatches, 2);
	assert.ok((duplicate.details as MultiSearchPage).items.every(item => item.matchedQueryIndexes.join() === "0,1"));
});

test("multi-query pagination binds all queries and preserves its snapshot across compaction", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { sessionManager: manager, session, ledgerFaux } = fixture;
	const ids = ["red", "blue", "red blue"].map(content => manager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	manager.appendMessage(fauxAssistantMessage("retained tail"));
	const params = { queries: ["red", "blue"], filter: { kinds: ["user_input"] }, order: "oldest", limit: 1 };
	const first = (await inspectHistory(fixture, "history_search", params)).details as MultiSearchPage;
	assert.equal(first.items[0].entryId, ids[0]);
	assert.ok(first.nextCursor);
	manager.appendMessage({ role: "user", content: "late red blue", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("another retained tail"));
	ledgerFaux.setResponses([fauxAssistantMessage("Saved colors and later work.")]);
	await session.compact();
	const rest = (await inspectHistory(fixture, "history_search", { ...params, cursor: first.nextCursor, limit: 100, projection: "references", truncate: false })).details as MultiSearchPage;
	assert.equal(rest.snapshotThrough, first.snapshotThrough);
	assert.equal(rest.totalMatches, 3);
	assert.deepEqual(rest.items.map(item => item.entryId), ids.slice(1));
	assert.deepEqual(rest.items[1].matchedQueryIndexes, [0, 1]);
	for (const changed of [{ queries: ["red"] }, { queries: ["blue", "red"] }, { queries: ["red", "green"] }, { caseSensitive: true }, { filter: { kinds: ["assistant_text"] } }]) {
		await assert.rejects(inspectHistory(fixture, "history_search", { ...params, ...changed, cursor: first.nextCursor }), /history_cursor_invalid/);
	}
	manager.branch(ids[0]);
	await assert.rejects(inspectHistory(fixture, "history_search", { ...params, cursor: first.nextCursor }), /history_cursor_invalid/);
});

test("multi-query search shares output protection, supports exact output and validates the input set", async (t) => {
	const previous = process.env.LEDGER_CONTEXT_READ_TOKENS;
	process.env.LEDGER_CONTEXT_READ_TOKENS = "900";
	t.after(() => { if (previous === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS; else process.env.LEDGER_CONTEXT_READ_TOKENS = previous; });
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const bodies = Array.from({ length: 5 }, (_, index) => `${index} red blue ` + "x".repeat(6000));
	const ids = bodies.map(content => fixture.sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	const params = { queries: ["red", "blue"], order: "oldest", limit: 100 };
	const seen: string[] = [];
	let cursor: string | null = null;
	do {
		const result = await inspectHistory(fixture, "history_search", { ...params, ...(cursor ? { cursor } : {}) });
		assert.ok(textTokenEstimate(result.content.map(block => block.type === "text" ? block.text : "").join("\n")) <= 900);
		const page = result.details as MultiSearchPage;
		assert.equal(page.totalMatches, 5);
		assert.ok(page.items.every(item => item.truncated && item.matchedQueryIndexes.join() === "0,1"));
		seen.push(...page.items.map(item => item.entryId));
		assert.ok(seen.length <= 5);
		cursor = page.nextCursor;
	} while (cursor);
	assert.deepEqual(seen, ids);
	const exact = (await inspectHistory(fixture, "history_search", { ...params, truncate: false })).details as MultiSearchPage;
	assert.deepEqual(exact.items.map(item => item.snippet), bodies);
	assert.ok(exact.items.every(item => item.truncated === false));
	for (const invalid of [{}, { query: "red", queries: ["blue"] }, { queries: [] }, { queries: "red" }, { queries: [""] }, { queries: [1] }, { queries: Array(33).fill("red") }, { queries: ["é".repeat(2100), "é".repeat(2100)] }]) {
		await assert.rejects(inspectHistory(fixture, "history_search", invalid), /history validation failed/);
	}
});

test("multi-query tool results preserve recovery and provider prefixes across later checkpoints", async (t) => {
	const fixture = await createFixture(false, [], 1, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Retain the two anchors." })), fauxAssistantMessage("saved")]);
	await session.prompt("red anchor and blue anchor " + "evidence ".repeat(100));
	ledgerFaux.setResponses([fauxAssistantMessage("No new changes.")]);
	await session.compact();
	const recovery = structuredClone(latestCompaction(manager.getBranch()));
	const contexts: Context[] = [];
	faux.setResponses([
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage(fauxToolCall("history_search", { queries: ["red anchor", "blue anchor"], filter: { kinds: ["user_input"] } })); },
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Both sources verified." })); },
		(context) => { contexts.push(structuredClone(context)); return fauxAssistantMessage("continued"); },
	]);
	await session.prompt("Find the original evidence and save the result.");
	const result = messageEntries(manager.getBranch()).find(entry => entry.message.role === "toolResult" && entry.message.toolName === "history_search");
	assert.ok(result && result.message.role === "toolResult");
	assert.equal(result.message.isError, false);
	assert.deepEqual((result.message.details as MultiSearchPage).items.map(item => item.matchedQueryIndexes), [[0, 1]]);
	await assertAppendOnlyRequests(contexts, faux);
	assert.deepEqual(latestCompaction(manager.getBranch()), recovery);
});

test("complete history outputs fit a budget equal to their own size", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const id = fixture.sessionManager.appendMessage({ role: "user", content: "short entry", timestamp: Date.now() });
	const previous = process.env.LEDGER_CONTEXT_READ_TOKENS;
	t.after(() => { if (previous === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS; else process.env.LEDGER_CONTEXT_READ_TOKENS = previous; });
	for (const [tool, params] of [["history_read", { entryId: id }], ["history_search", { query: "absent phrase" }]] as const) {
		delete process.env.LEDGER_CONTEXT_READ_TOKENS;
		const full = await inspectHistory(fixture, tool, params);
		process.env.LEDGER_CONTEXT_READ_TOKENS = String(textTokenEstimate((full.content as Array<{ text: string }>)[0].text));
		const bounded = await inspectHistory(fixture, tool, params);
		assert.deepEqual(bounded.content, full.content);
	}
});

function checkpointCallEntry(entries: SessionEntry[]): Extract<SessionEntry, { type: "message" }> {
	const entry = messageEntries(entries).filter((candidate) => candidate.message.role === "assistant" &&
		candidate.message.content.some((block) => block.type === "toolCall" && block.name === "checkpoint")).at(-1);
	assert.ok(entry);
	return entry;
}

function checkpointReceipts(entries: SessionEntry[]): Array<Extract<SessionEntry, { type: "message" }>> {
	return messageEntries(entries).filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "checkpoint");
}

function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

test("checkpoint compact continue with keepRecentTokens 0 drops the call and receipt, keeps working and survives reload", async (t) => {
	// An extension that appends during the boundary moves the leaf before Pi commits the compaction.
	const probe = (pi: ExtensionAPI) => pi.on("turn_end", async () => { pi.appendEntry("boundary-probe", {}); });
	const fixture = await createFixture(true, [probe], 0, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("old answer"));
	let nextContext = "";
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff: finish the parser task.", compact: "continue" })),
		(context) => { nextContext = JSON.stringify(context.messages); return fauxAssistantMessage("continued after compaction"); },
	]);
	await session.prompt("Hand off and keep working.");
	const branch = manager.getBranch();
	const compaction = latestCompaction(branch);
	const call = checkpointCallEntry(branch);
	const receipt = checkpointReceipts(branch).at(-1)!;
	// A call alone in its message leaves with its result: the compaction keeps no earlier entry.
	assert.equal(compaction.firstKeptEntryId, compaction.id);
	assert.equal((compaction.details as LedgerCompactionDetails).firstKeptEntryId, null);
	assert.ok(branch.indexOf(call) < branch.indexOf(compaction));
	assert.equal((compaction.details as LedgerCompactionDetails).delta.status, "empty");
	assert.equal((compaction.details as LedgerCompactionDetails).checkpointEntryId, checkpointEntries(branch).at(-1)!.id);
	assert.notEqual(compaction.parentId, (compaction.details as LedgerCompactionDetails).sourceBranchTip);
	assert.match(compaction.summary, /Handoff: finish the parser task\./);
	assert.match(toolResultText(receipt), /Compaction scheduled: .*right after this tool batch/);
	assert.deepEqual((receipt.message as any).details.compaction, { mode: "continue", status: "scheduled" });
	assert.ok(branch.indexOf(receipt) < branch.indexOf(compaction));
	assert.equal(messageEntries(branch).at(-1)!.message.role, "assistant");
	assert.ok(branch.indexOf(compaction) < branch.indexOf(messageEntries(branch).at(-1)!));
	assert.equal(ledgerFaux.state.callCount, 0);
	assert.equal(faux.state.callCount, 2);
	assert.match(nextContext, /Ledger Context Recovery/);
	assert.match(nextContext, /Your checkpoint call asked for this compaction right after its tool batch/);
	assert.doesNotMatch(nextContext, /Compaction scheduled/);
	assert.equal(occurrences(nextContext, "Handoff: finish the parser task."), 1, "the ledger reaches the new window once");
	assert.doesNotMatch(nextContext, /old evidence/);
	await session.reload();
	const errorsBefore = extensionErrors.length;
	faux.setResponses([fauxAssistantMessage("resumed")]);
	await session.prompt("Continue.");
	assert.deepEqual(extensionErrors.slice(errorsBefore), []);
	assert.match(JSON.stringify(messageEntries(manager.getBranch()).at(-1)!.message), /"resumed"/);
	// The next delta does not count the checkpoint call and receipt the compaction dropped as missing evidence.
	faux.setResponses([fauxAssistantMessage("noted")]);
	await session.prompt("new evidence ".repeat(400));
	let deltaRequest = "";
	ledgerFaux.setResponses([(context) => { deltaRequest = JSON.stringify(context.messages); return fauxAssistantMessage("New evidence arrived."); }]);
	await session.compact();
	assert.match(deltaRequest, /new evidence/);
	// Only the probe's own entry, which the boundary dropped too, may count as missing.
	const missing = deltaRequest.match(/## Missing from this evidence(.*?)## Evidence/)?.[1] ?? "";
	for (const id of [call.id, receipt.id]) assert.ok(!missing.includes(id), missing);
});

test("checkpoint compact stop with keepRecentTokens 0 compacts after the final reply and ends the run", async (t) => {
	const fixture = await createFixture(false, [], 0, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("old answer"));
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff: wait for review.", compact: "stop" })),
		fauxAssistantMessage("final reply before compaction"),
	]);
	await session.prompt("Hand off and stop.");
	const branch = manager.getBranch();
	const compaction = latestCompaction(branch);
	assert.equal(branch.at(-1), compaction);
	const receipt = checkpointReceipts(branch).at(-1)!;
	assert.equal(compaction.firstKeptEntryId, branch[branch.indexOf(receipt) + 1].id, "the branch is kept from the entry after the call's result");
	assert.equal((compaction.details as LedgerCompactionDetails).delta.status, "empty");
	assert.match(toolResultText(receipt), /Compaction scheduled: .*when you end your turn/);
	assert.equal(faux.state.callCount, 2);
	assert.equal(ledgerFaux.state.callCount, 0);
	let nextContext = "";
	faux.setResponses([(context) => { nextContext = JSON.stringify(context.messages); return fauxAssistantMessage("next run"); }]);
	await session.prompt("Review is done.");
	assert.equal(occurrences(nextContext, "Handoff: wait for review."), 1);
	assert.match(nextContext, /Your checkpoint call asked for this compaction when you ended your turn/);
	assert.match(nextContext, /final reply before compaction/);
	assert.doesNotMatch(nextContext, /old evidence/);
});

test("checkpoint compact keeps the branch from the call's message when other calls share it", async (t) => {
	const fixture = await createFixture(false, [], 0, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("old answer"));
	let nextContext = "";
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("history_search", { query: "answer" }), fauxToolCall("checkpoint", { ledger: "Handoff beside a search.", compact: "continue" })]),
		(context) => { nextContext = JSON.stringify(context.messages); return fauxAssistantMessage("continued"); },
	]);
	await session.prompt("Search and hand off.");
	const branch = manager.getBranch();
	assert.equal(latestCompaction(branch).firstKeptEntryId, checkpointCallEntry(branch).id);
	assert.match(nextContext, /"toolName":"history_search"/, "the other call keeps its result");
	assert.doesNotMatch(nextContext, /old evidence/);
});

test("checkpoint compact counts only the conversation before the call toward the small-session floor", async (t) => {
	// The system prompt alone exceeds this keepRecentTokens, and it stays after compaction.
	const fixture = await createFixture(false, [], 8, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	fixture.faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Small.", compact: "continue" })), fauxAssistantMessage("done")]);
	await fixture.session.prompt("x");
	assert.match(toolResultText(checkpointReceipts(fixture.sessionManager.getBranch()).at(-1)!), /Nothing to compact \(session too small\)/);
	assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "compaction"), false);
});

test("a failed append of a checkpoint compaction keeps the durable checkpoint, and the next request continues without reopening", async (t) => {
	let log = "";
	// Replacing the session file with a directory makes Pi's append of the compaction entry fail.
	const breakLog = (pi: ExtensionAPI) => pi.on("turn_end", (event) => {
		if (!event.entries.some((draft) => draft.type === "compaction")) return;
		log = fixture.sessionManager.getSessionFile()!;
		renameSync(log, `${log}.saved`);
		mkdirSync(log);
	});
	const fixture = await createFixture(true, [breakLog], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("old answer"));
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Durable handoff.", compact: "continue" })), fauxAssistantMessage("unreachable")]);
	const errorsBefore = extensionErrors.length;
	await session.prompt("Hand off.").catch(() => undefined);
	// The run-end note about the dropped compaction cannot be written while the log is a directory either.
	assert.deepEqual(extensionErrors.splice(errorsBefore).map((error) => [error.event, /EISDIR/.test(error.error)]), [["send_message", true]]);
	assert.ok(log);
	rmSync(log, { recursive: true, force: true });
	renameSync(`${log}.saved`, log);
	// Pi drops the compaction it could not write, so the session in memory matches the log.
	assert.equal(manager.getBranch().some((entry) => entry.type === "compaction"), false);
	assert.deepEqual(manager.getBranch().map((entry) => entry.id), SessionManager.open(log).getBranch().map((entry) => entry.id));
	const calls = faux.state.callCount;
	faux.setResponses([fauxAssistantMessage("resumed")]);
	await session.prompt("Resume without reopening.");
	assert.equal(faux.state.callCount, calls + 1);
	const durable = SessionManager.open(log).getBranch();
	assert.match(JSON.stringify(durable.at(-1)), /resumed/);
	assert.equal(durable.some((entry) => entry.type === "compaction"), false);
	assert.equal((checkpointEntries(durable).at(-1)!.data as any).ledger, "Durable handoff.");
});

test("checkpoint compact declines when the messages kept from the checkpoint call on do not fit", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false, contextWindow: 30_000 });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "stop" })),
		fauxAssistantMessage("long final reply ".repeat(8_000)),
	]);
	await session.prompt("Hand off.");
	const branch = manager.getBranch();
	assert.equal(branch.some((entry) => entry.type === "compaction"), false);
	assert.match(JSON.stringify(branch.at(-1)), /the recovery summary and the kept messages need \d+ tokens, above the \d+-token budget/);
});

test("native compaction fits its delta beside the messages Pi keeps, and cancels when they leave no room", async (t) => {
	const compactWith = async (tail: string, deltas: string[]) => {
		const fixture = await createFixture(false, [], 1_000, { compactionEnabled: false, contextWindow: 30_000 });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, ledgerFaux } = fixture;
		ledgerFaux.setResponses(deltas.map((delta) => fauxAssistantMessage(delta)));
		for (let i = 0; i < 3; i++) {
			manager.appendMessage({ role: "user", content: `old evidence ${i} `.repeat(400), timestamp: Date.now() });
			manager.appendMessage(fauxAssistantMessage(`old answer ${i}`));
		}
		manager.appendMessage({ role: "user", content: "Recent request", timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage(tail));
		const compacted = await session.compact().then(() => true, (error) => {
			assert.match(String(error), /Compaction cancelled/);
			return false;
		});
		const compaction = manager.getBranch().filter((entry) => entry.type === "compaction").at(-1);
		return { compacted, deltaRequests: ledgerFaux.state.callCount, ledger: compaction && generatedDelta(compaction).ledger };
	};
	const long = `Long delta: ${"d".repeat(6_000)}`;
	assert.deepEqual(await compactWith("short recent reply", [long]), { compacted: true, deltaRequests: 1, ledger: long });
	// Pi keeps the recent reply verbatim, which leaves room for a short delta only: the long one is refused, not committed and cancelled.
	assert.deepEqual(await compactWith("long recent reply ".repeat(5_008), [long, "Short delta."]), { compacted: true, deltaRequests: 2, ledger: "Short delta." });
	// With the summary, the kept reply alone overflows the window: no delta is requested.
	assert.deepEqual(await compactWith("long recent reply ".repeat(8_000), [long]), { compacted: false, deltaRequests: 0, ledger: undefined });
});

test("checkpoint compact skips small sessions, needs new state, follows the latest save and yields to later history edits", async (t) => {
	const small = await createFixture(false, [], 20_000, { compactionEnabled: false });
	t.after(() => { small.session.dispose(); rmSync(small.root, { recursive: true, force: true }); });
	small.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Small state.", compact: "continue" })),
		fauxAssistantMessage(fauxToolCall("checkpoint", { sourceQuotes: ["Small"], compact: "stop" })),
		fauxAssistantMessage("done"),
	]);
	await small.session.prompt("Small task.");
	const [skipped, rejected] = checkpointReceipts(small.sessionManager.getBranch());
	assert.match(toolResultText(skipped), /Compaction skipped: Nothing to compact \(session too small\)\./);
	assert.deepEqual((skipped.message as any).details.compaction, { mode: "continue", status: "session-too-small" });
	assert.equal((rejected.message as any).isError, true);
	assert.match(toolResultText(rejected), /compact needs a ledger or edits/);
	assert.equal(small.sessionManager.getBranch().some((entry) => entry.type === "compaction"), false);

	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const old = manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("old answer"));
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "First handoff.", compact: "stop" })),
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Second state, no handoff." })),
		fauxAssistantMessage("kept working"),
	]);
	await session.prompt("Change of plan.");
	assert.equal(manager.getBranch().some((entry) => entry.type === "compaction"), false);

	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Third handoff.", compact: "stop" })),
		() => { manager.appendContextEdit(old, null); return fauxAssistantMessage("final reply"); },
	]);
	await session.prompt("Hand off.");
	const branch = manager.getBranch();
	assert.equal(branch.some((entry) => entry.type === "compaction"), false);
	const note = branch.at(-1)!;
	assert.equal(note.type === "custom_message" && note.customType, COMPACTION_NOTE_TYPE);
	assert.match(JSON.stringify(note), /did not compact onto your checkpoint: a context edit after the checkpoint call/);
	assert.equal(ledgerFaux.state.callCount, 0);
});

function compactionNotes(entries: SessionEntry[]) {
	return entries.filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> => entry.type === "custom_message" && entry.customType === COMPACTION_NOTE_TYPE);
}

/** Another extension's boundary messages: one after the first tool batch, and one before settling that continues the run once. */
function boundaryMessages(pi: ExtensionAPI) {
	let turn = false;
	let settle = false;
	const message = (content: string) => ({ type: "custom_message" as const, customType: "other-extension", content, display: true });
	pi.on("turn_end", async (event) => {
		if (turn || !event.toolResults.length) return;
		turn = true;
		return { entries: [...event.entries, message("other extension turn message")] };
	});
	pi.on("agent_before_settle", async (event) => {
		if (settle) return;
		settle = true;
		return { entries: [...event.entries, message("other extension settle message")], continue: true };
	});
}

for (const order of ["before", "after"] as const) {
	for (const mode of ["continue", "stop"] as const) {
		test(`checkpoint compact ${mode} keeps boundary messages of an extension loaded ${order} it`, async (t) => {
			const fixture = await createFixture(true, order === "after" ? [boundaryMessages] : [], 64, {
				compactionEnabled: false,
				earlierExtensions: order === "before" ? [boundaryMessages] : [],
			});
			t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
			const { session, sessionManager: manager, faux } = fixture;
			manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
			manager.appendMessage(fauxAssistantMessage("old answer"));
			const contexts: string[] = [];
			const capture = (text: string) => (context: Context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage(text); };
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff with other messages.", compact: mode })),
				capture("reply after the tool batch"),
				capture("reply after the settle message"),
			]);
			const errorsBefore = extensionErrors.length;
			await session.prompt("Hand off.");
			const branch = manager.getBranch();
			const compaction = latestCompaction(branch);
			assert.ok(branch.indexOf(compaction) > branch.indexOf(checkpointCallEntry(branch)));
			assert.notEqual(compaction.firstKeptEntryId, checkpointCallEntry(branch).id);
			assert.deepEqual(compactionNotes(branch), []);
			const last = contexts.at(-1)!;
			assert.match(last, /Ledger Context Recovery/);
			assert.match(last, /other extension turn message/);
			assert.match(last, /other extension settle message/);
			assert.doesNotMatch(last, /old evidence/);
			await session.reload();
			faux.setResponses([fauxAssistantMessage("resumed")]);
			await session.prompt("Continue.");
			assert.deepEqual(extensionErrors.slice(errorsBefore), []);
		});
	}
}

// A draft that targets no entry makes Pi drop every draft of that boundary.
const invalidDraft = { type: "context_edit" as const, targetId: "missing-entry", replacement: null };

for (const answer of ["compaction", "note"] as const) {
	test(`a checkpoint compaction whose ${answer} draft a later handler drops gets one note when the run settles`, async (t) => {
		const drop = async (event: { entries: SessionBoundaryDraft[] }) => {
			if (!event.entries.some((draft) => draft.type === "compaction" || (draft.type === "custom_message" && draft.customType === COMPACTION_NOTE_TYPE))) return;
			return { entries: [...event.entries, invalidDraft] };
		};
		const dropBatch = (pi: ExtensionAPI) => answer === "compaction" ? pi.on("turn_end", drop) : pi.on("agent_before_settle", drop);
		// The note case: the final reply leaves no room for the kept messages, so Ledger Context answers with a note.
		const fixture = await createFixture(false, [dropBatch], 64, { compactionEnabled: false, ...(answer === "note" ? { contextWindow: 30_000 } : {}) });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, faux } = fixture;
		manager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage("old answer"));
		faux.setResponses(answer === "compaction"
			? [fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "continue" })), fauxAssistantMessage("kept working")]
			: [fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "stop" })), fauxAssistantMessage("long final reply ".repeat(8_000))]);
		const errorsBefore = extensionErrors.length;
		await session.prompt("Hand off.");
		assert.deepEqual(extensionErrors.splice(errorsBefore).map((error) => error.error), ["Invalid boundary entries: Entry missing-entry not found"]);
		const branch = manager.getBranch();
		assert.equal(branch.some((entry) => entry.type === "compaction"), false);
		const notes = compactionNotes(branch);
		assert.equal(notes.length, 1);
		assert.equal(branch.at(-1), notes[0]);
		assert.match(String(notes[0].content), /did not compact onto your checkpoint: the boundary entries that carried it were dropped/);
		assert.equal((notes[0].details as { toolCallId?: string }).toolCallId, (checkpointReceipts(branch).at(-1)!.message as any).toolCallId);
	});
}

test("a checkpoint compaction the run never reaches, or that another extension stops at its boundary, gets a note", async (t) => {
	// Loaded first, so Ledger Context finds the run stopped at the same boundary.
	const stopAtBoundary = (pi: ExtensionAPI) => pi.on("turn_end", async (event, ctx) => { if (event.toolResults.length) ctx.abort(); });
	const stopped = await createFixture(false, [], 64, { compactionEnabled: false, earlierExtensions: [stopAtBoundary] });
	t.after(() => { stopped.session.dispose(); rmSync(stopped.root, { recursive: true, force: true }); });
	stopped.sessionManager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	stopped.faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "continue" })), fauxAssistantMessage("unreachable")]);
	await stopped.session.prompt("Hand off.");
	const stoppedBranch = stopped.sessionManager.getBranch();
	assert.equal(stoppedBranch.some((entry) => entry.type === "compaction"), false);
	assert.deepEqual(compactionNotes(stoppedBranch).map((note) => note.content), ["Ledger Context did not compact onto your checkpoint: the run was stopped at this boundary."]);

	// A stop-mode compaction waits for the run to settle; an abort after the tool batch skips that boundary.
	const aborted = await createFixture(false, [stopAtBoundary], 64, { compactionEnabled: false });
	t.after(() => { aborted.session.dispose(); rmSync(aborted.root, { recursive: true, force: true }); });
	aborted.sessionManager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	aborted.faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "stop" })), fauxAssistantMessage("unreachable")]);
	await aborted.session.prompt("Hand off.");
	const abortedBranch = aborted.sessionManager.getBranch();
	assert.equal(abortedBranch.some((entry) => entry.type === "compaction"), false);
	assert.deepEqual(compactionNotes(abortedBranch).map((note) => note.content), ["Ledger Context did not compact onto your checkpoint: the run ended before its compaction point."]);
	assert.equal(abortedBranch.at(-1)!.type, "custom_message");
});

test("a stop compaction commits when another extension aborts the run before it settles, and a failed final reply gets a note", async (t) => {
	// Pi commits the drafts of agent_before_settle before it honours an abort requested there.
	const abortAtSettle = (pi: ExtensionAPI) => pi.on("agent_before_settle", async (_event, ctx) => { ctx.abort(); });
	for (const order of ["before", "after"] as const) {
		const fixture = await createFixture(false, order === "after" ? [abortAtSettle] : [], 0, {
			compactionEnabled: false,
			earlierExtensions: order === "before" ? [abortAtSettle] : [],
		});
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		fixture.sessionManager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
		fixture.faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "stop" })), fauxAssistantMessage("final reply")]);
		await fixture.session.prompt("Hand off.");
		const branch = fixture.sessionManager.getBranch();
		const receipt = checkpointReceipts(branch).at(-1)!;
		assert.equal(latestCompaction(branch).firstKeptEntryId, branch[branch.indexOf(receipt) + 1].id, order);
		assert.deepEqual(compactionNotes(branch), [], order);
	}

	const failing = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { failing.session.dispose(); rmSync(failing.root, { recursive: true, force: true }); });
	failing.sessionManager.appendMessage({ role: "user", content: "old evidence ".repeat(400), timestamp: Date.now() });
	failing.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Handoff.", compact: "stop" })),
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 authentication failed" }),
	]);
	await failing.session.prompt("Hand off.").catch(() => undefined);
	const branch = failing.sessionManager.getBranch();
	assert.equal(branch.some((entry) => entry.type === "compaction"), false);
	assert.deepEqual(compactionNotes(branch).map((note) => note.content), ["Ledger Context did not compact onto your checkpoint: the model request failed."]);
});

test("usage notices report each new step of the model window once per window, and an environment variable sets or disables the step", async (t) => {
	const work = (pi: ExtensionAPI) => pi.registerTool({ name: "usage_work", label: "Work", description: "Do ordinary work.", parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "work done" }], details: {} }) });
	const fixture = await createFixture(false, [work], 1, { contextWindow: 20_000, compactionEnabled: false, extraToolNames: ["usage_work", "get_context_remaining"] });
	const previous = process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT;
	const previousNudge = process.env.LEDGER_CONTEXT_RECOVERY_NUDGE;
	delete process.env.LEDGER_CONTEXT_RECOVERY_NUDGE;
	t.after(() => {
		if (previous === undefined) delete process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT;
		else process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT = previous;
		if (previousNudge === undefined) delete process.env.LEDGER_CONTEXT_RECOVERY_NUDGE;
		else process.env.LEDGER_CONTEXT_RECOVERY_NUDGE = previousNudge;
		fixture.session.dispose();
		rmSync(fixture.root, { recursive: true, force: true });
	});
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	let usedTokens = 500;
	session.getContextUsage = () => ({ tokens: usedTokens, contextWindow: 20_000, percent: usedTokens / 200 });
	const contexts: string[] = [];
	const step = async (used: number, tool = "usage_work") => {
		usedTokens = used;
		faux.setResponses([fauxAssistantMessage(fauxToolCall(tool, {})), (context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage("done"); }]);
		await session.prompt(`work at ${used}`);
	};
	const notices = () => manager.getBranch().filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
		entry.type === "custom_message" && entry.customType === USAGE_MESSAGE_TYPE);
	const used = () => notices().map((entry) => (entry.details as { usedTokens: number }).usedTokens);

	await step(500);
	await step(1_100);
	await step(1_500);
	await step(3_200);
	assert.deepEqual(used(), [1_100, 3_200], "one notice per new 5% step, and one for a jump over several");
	assert.match(String(notices()[1].content), /^Ledger Context usage: 3200 of 20000 tokens \(16%\); \d+ until the compaction boundary; \d+ tokens of new work since your last checkpoint or compaction\.$/);
	assert.ok(contexts.at(-1)!.includes(String(notices()[1].content)), "the notice reaches the next request");
	await step(4_100, "get_context_remaining");
	assert.deepEqual(used(), [1_100, 3_200], "get_context_remaining already showed the new step");

	ledgerFaux.setResponses([fauxAssistantMessage("No new changes.")]);
	await session.compact();
	await step(1_200);
	assert.deepEqual(used(), [1_100, 3_200, 1_200], "a new window reports its steps again");

	process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT = "10";
	await step(1_900);
	await step(2_100);
	assert.deepEqual(used(), [1_100, 3_200, 1_200, 2_100]);
	process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT = "0";
	await step(9_000);
	assert.equal(notices().length, 4, "0 turns usage notices off");
});

test("tool prompt text names its tool, stays within the static budget, declares null for omitted parameters, and keeps the tools out of script calls", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows", "get_context_remaining"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const names = ["checkpoint", "history_read", "history_search", "history_list_items", "history_list_windows", "get_context_remaining"];
	const tools = fixture.session.getAllTools().filter((tool) => names.includes(tool.name));
	assert.equal(tools.length, names.length);
	let chars = 0;
	for (const tool of tools) {
		// Pi merges every tool's guidelines into one system-prompt list, so each must name its tool.
		for (const guideline of tool.promptGuidelines ?? []) assert.ok(guideline.startsWith(`${tool.name}: `), guideline);
		chars += tool.description.length + (tool.promptGuidelines ?? []).join("").length + JSON.stringify(tool.parameters).length;
	}
	assert.ok(chars <= 15_500, `static tool prompt text grew to ${chars} characters`);
	// Strict function calling requires every parameter; a model can leave one out only if its schema admits null.
	const rejectsNull: string[] = [];
	const visit = (schema: any, path: string, optional: boolean) => {
		if (optional && !(schema.type.includes("null") && (!schema.enum || schema.enum.includes(null)))) rejectsNull.push(path);
		for (const [key, property] of Object.entries(schema.properties ?? {})) visit(property, `${path}.${key}`, !(schema.required ?? []).includes(key));
		if (schema.items) visit(schema.items, `${path}[]`, false);
	};
	for (const tool of tools) visit(tool.parameters, tool.name, false);
	assert.deepEqual(rejectsNull, []);
	// Maintenance detection reads model-issued calls, so scripts such as codemode cannot call these tools.
	assert.deepEqual(names.filter((name) => fixture.session.getCallableToolNames().includes(name)), []);
	assert.deepEqual(names.filter((name) => !fixture.session.getActiveToolNames().includes(name)), []);
});

test("checkpoint compact retains up to keepRecentTokens before the call, avoids toolResult cuts, shrinks under tight windows, and ignores prior compaction summaries", async (t) => {
	const work = (pi: ExtensionAPI) => pi.registerTool({
		name: "tail_work",
		label: "Tail work",
		description: "Return work output.",
		parameters: Type.Object({ tag: Type.String() }),
		execute: async (_id, params) => ({ content: [{ type: "text" as const, text: `result:${params.tag.slice(0, 12)}` }], details: {} }),
	});

	// 1. keepRecentTokens > 0 keeps pre-cut entries + call + receipt, and never cuts on a toolResult.
	{
		const fixture = await createFixture(true, [work], 100, { compactionEnabled: false, extraToolNames: ["tail_work"] });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, faux } = fixture;
		manager.appendMessage({ role: "user", content: "dropped-ancient " + "a".repeat(2_000), timestamp: Date.now() });
		const oldCall = manager.appendMessage(fauxAssistantMessage(fauxToolCall("tail_work", { tag: "large-call" }, { id: "c-tail-1" })));
		const oldResult = manager.appendMessage({ role: "toolResult", toolName: "tail_work", toolCallId: "c-tail-1", isError: false, content: [{ type: "text", text: "dropped-tool-result " + "t".repeat(1_200) }], timestamp: Date.now() });
		const keptTurn = manager.appendMessage({ role: "user", content: "kept-recent-user-turn", timestamp: Date.now() });
		const keptReply = manager.appendMessage(fauxAssistantMessage("kept-recent-assistant-reply"));
		let nextContext = "";
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Retain recent tail.", compact: "continue" })),
			(context) => { nextContext = JSON.stringify(context.messages); return fauxAssistantMessage("done"); },
		]);
		await session.prompt("Recent handoff request.");
		const branch = manager.getBranch();
		const compaction = latestCompaction(branch);
		assert.equal(compaction.firstKeptEntryId, keptTurn, "must cut at keptTurn, skipping oldCall/oldResult without orphaning oldResult");
		assert.notEqual(compaction.firstKeptEntryId, oldCall);
		assert.notEqual(compaction.firstKeptEntryId, oldResult);
		assert.ok(branch.findIndex((entry) => entry.id === keptReply) > branch.findIndex((entry) => entry.id === keptTurn));
		assert.match(nextContext, /kept-recent-user-turn/);
		assert.match(nextContext, /kept-recent-assistant-reply/);
		assert.match(nextContext, /Recent handoff request\./);
		assert.match(nextContext, /Retain recent tail\./);
		assert.doesNotMatch(nextContext, /dropped-ancient/);
		assert.doesNotMatch(nextContext, /dropped-tool-result/);
		await session.reload();
		faux.setResponses([fauxAssistantMessage("after reload")]);
		await session.prompt("Next step.");
	}

	// 2. When preCutCap allows only a toolResult (not its toolCall) with no valid entry before cut, fall back to noPreCutFirstKeptId.
	{
		const fixture = await createFixture(false, [work], 90, { compactionEnabled: false, extraToolNames: ["tail_work"] });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, faux } = fixture;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("tail_work", { tag: "x".repeat(400) }, { id: "c-only-tr" })),
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Fallback past toolResult.", compact: "stop" })),
			fauxAssistantMessage("final reply"),
		]);
		await session.prompt("Seed prompt ".repeat(40));
		const branch = manager.getBranch();
		const compaction = latestCompaction(branch);
		const receipt = checkpointReceipts(branch).at(-1)!;
		const call = messageEntries(branch).find((entry) => entry.message.role === "assistant" && entry.message.content.some((block) => block.type === "toolCall" && block.name === "tail_work"))!;
		const toolRes = messageEntries(branch).find((entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "c-only-tr")!;
		assert.notEqual(compaction.firstKeptEntryId, toolRes.id);
		assert.notEqual(compaction.firstKeptEntryId, call.id);
		assert.equal(compaction.firstKeptEntryId, branch[branch.indexOf(receipt) + 1].id);
	}

	// 3. Smooth shrinking under tight contextWindow and cutting inside a prior compaction's retained tail.
	{
		const prevReserve = process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;
		t.after(() => { if (prevReserve === undefined) delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS; else process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = prevReserve; });
		const fixture = await createFixture(false, [], 5_000, { compactionEnabled: false, contextWindow: 10_000, maxTokens: 2_048 });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
		// First compaction keeps a retained tail of two turns inside the 10K window and generates a ~1,800-token prior delta.
		manager.appendMessage({ role: "user", content: "oldest-dropped " + "o".repeat(8_000), timestamp: Date.now() });
		const tailFirst = manager.appendMessage({ role: "user", content: "tail-first " + "f".repeat(1_200), timestamp: Date.now() });
		const tailSecond = manager.appendMessage({ role: "user", content: "tail-second " + "s".repeat(1_200), timestamp: Date.now() });
		const tailThird = manager.appendMessage({ role: "user", content: "tail-third-short", timestamp: Date.now() });
		const nativeSettings = fixture.settingsManager.getCompactionSettings(faux.getModel());
		const tailTokens = [tailFirst, tailSecond, tailThird].map((id) => manager.getBranch().find((e) => e.id === id)!).flatMap(sessionEntryToContextMessages).reduce((sum, m) => sum + estimateTokens(m), 0);
		fixture.settingsManager.getCompactionSettings = () => ({ ...nativeSettings, keepRecentTokens: tailTokens - 10 });
		const bigDeltaText = "Prior delta summary ".repeat(360).trim();
		ledgerFaux.setResponses([fauxAssistantMessage(bigDeltaText)]);
		await session.compact();
		const firstCompaction = latestCompaction(manager.getBranch());
		assert.equal(firstCompaction.firstKeptEntryId, tailFirst);
		assert.equal(generatedDelta(firstCompaction).ledger, bigDeltaText);

		// Tighten outputReserveTokens so availableTokens (~1,200) sits strictly between actual kept+summary (~330)
		// and actual+old-summary (~2,130); double-counting the old ~1,800-token summary would falsely overflow.
		process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS = "4750";
		const shortTurnTokens = estimateTokens(sessionEntryToContextMessages(manager.getBranch().find((e) => e.id === tailThird)!)[0]);
		fixture.settingsManager.getCompactionSettings = () => ({ ...nativeSettings, keepRecentTokens: shortTurnTokens + 40 });
		let nextContext = "";
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Second handoff inside prior tail.", compact: "continue" })),
			(context) => { nextContext = JSON.stringify(context.messages); return fauxAssistantMessage("continued"); },
		]);
		await session.prompt("Trigger tight tail cut.");
		const secondCompaction = latestCompaction(manager.getBranch());
		assert.equal(secondCompaction.firstKeptEntryId, tailThird);
		assert.match(nextContext, /tail-third-short/);
		assert.doesNotMatch(nextContext, /tail-first|tail-second/);
		delete process.env.LEDGER_CONTEXT_OUTPUT_RESERVE_TOKENS;

		// Shrink preCutCap via tight contextWindow so keepRecentTokens (10_000) exceeds pre-cut tokens (>10_000 total)
		// while contextWindow caps preCutCap below heavyTurn, dropping heavyTurn and retaining lightTurn.
		const smallWindowFixture = await createFixture(false, [], 10_000, { compactionEnabled: false, contextWindow: 10_000, maxTokens: 512 });
		t.after(() => { smallWindowFixture.session.dispose(); rmSync(smallWindowFixture.root, { recursive: true, force: true }); });
		const { session: smallSession, sessionManager: smallMgr, faux: smallFaux } = smallWindowFixture;
		smallMgr.appendMessage({ role: "user", content: "ancient-turn-0 " + "a".repeat(22_000), timestamp: Date.now() });
		smallMgr.appendMessage({ role: "user", content: "heavy-turn-1 " + "h".repeat(22_000), timestamp: Date.now() });
		const lightTurn = smallMgr.appendMessage({ role: "user", content: "light-turn-2", timestamp: Date.now() });
		smallFaux.setResponses([
			fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Tight window handoff.", compact: "continue" })),
			fauxAssistantMessage("ok"),
		]);
		await smallSession.prompt("Tight prompt.");
		const tightCompaction = latestCompaction(smallMgr.getBranch());
		assert.equal(tightCompaction.firstKeptEntryId, lightTurn, "tight contextWindow shrinks preCutCap below heavy-turn-1 while retaining light-turn-2");
	}
});

test("recovery bootstrap, receipts, and tool guidelines enforce unconditional history rebuild", async (t) => {
	const fixture = await createFixture(false, [], 0, { compactionEnabled: false, extraToolNames: ["history_list_items"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux } = fixture;
	const checkpointTool = session.getAllTools().find((tool) => tool.name === "checkpoint")!;
	const listTool = session.getAllTools().find((tool) => tool.name === "history_list_items")!;
	assert.match(checkpointTool.description, /the recovery summary shows the latest checkpoint and a summary of later changes/);
	assert.doesNotMatch(checkpointTool.description, /resume from the latest checkpoint/);
	assert.match((listTool.promptGuidelines ?? []).join("\n"), /history_list_items: after every compaction, before your next step, rebuild the user's intent by listing filter\.kinds=\["user_input"\]/);

	manager.appendMessage({ role: "user", content: "old context ".repeat(400), timestamp: Date.now() });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Continue handoff.", compact: "continue" })),
		fauxAssistantMessage("done continue"),
	]);
	await session.prompt("Compact continue.");
	const continueReceipt = checkpointReceipts(manager.getBranch()).at(-1)!;
	assert.match(toolResultText(continueReceipt), /after the compaction, rebuild the user's intent from history before you continue\./);
	const continueSummary = latestCompaction(manager.getBranch()).summary;
	assert.match(continueSummary, /taking over from the agent that wrote the checkpoint below/);
	assert.match(continueSummary, /so you MUST rebuild the user's intent from history before your next step \(see "Before you continue"\)/);
	assert.match(continueSummary, /## Before you continue/);
	assert.match(continueSummary, /Your checkpoint call asked for this compaction right after its tool batch\./);
	assert.doesNotMatch(continueSummary, /continue the task from the checkpoint/);
	assert.match(continueSummary, /Compare those original user requests with the checkpoint and changes above/);
	assert.match(continueSummary, /Find other evidence with history_search, read entries or tool exchanges with history_read, and inspect window summaries with history_list_windows\./);
	assert.doesNotMatch(continueSummary, /## How to use this/);

	manager.appendMessage({ role: "user", content: "more old context ".repeat(400), timestamp: Date.now() });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Stop handoff.", compact: "stop" })),
		fauxAssistantMessage("final reply"),
	]);
	await session.prompt("Compact stop.");
	const stopReceipt = checkpointReceipts(manager.getBranch()).at(-1)!;
	assert.match(toolResultText(stopReceipt), /After the compaction, rebuild the user's intent from history before your next step\./);
	assert.match(latestCompaction(manager.getBranch()).summary, /Your checkpoint call asked for this compaction when you ended your turn\./);
});

test("LEDGER_CONTEXT_RECOVERY_NUDGE defaults off, rejects invalid values cleanly, and steers once per compacted window when no history tool ran", async (t) => {
	const work = (pi: ExtensionAPI) => pi.registerTool({
		name: "ordinary_step",
		label: "Ordinary step",
		description: "Do non-maintenance work.",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "step done" }], details: {} }),
	});
	const prevNudge = process.env.LEDGER_CONTEXT_RECOVERY_NUDGE;
	const prevUsage = process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT;
	t.after(() => {
		if (prevNudge === undefined) delete process.env.LEDGER_CONTEXT_RECOVERY_NUDGE;
		else process.env.LEDGER_CONTEXT_RECOVERY_NUDGE = prevNudge;
		if (prevUsage === undefined) delete process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT;
		else process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT = prevUsage;
	});
	const nudges = (entries: SessionEntry[]) => entries.filter((entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
		entry.type === "custom_message" && entry.customType === RECOVERY_NUDGE_MESSAGE_TYPE);

	// 1. Default unset and "0" send no nudge; invalid value notifies error without breaking runs.
	for (const setting of [undefined, "0", "2"] as const) {
		if (setting === undefined) delete process.env.LEDGER_CONTEXT_RECOVERY_NUDGE;
		else process.env.LEDGER_CONTEXT_RECOVERY_NUDGE = setting;
		const notifications: Array<{ message: string; type: string }> = [];
		const fixture = await createFixture(false, [work], 1, { compactionEnabled: false, extraToolNames: ["ordinary_step"] });
		t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
		fixture.session.extensionRunner.onError(collectExtensionError);
		await fixture.session.bindExtensions({ mode: "print", uiContext: { notify: (message: string, type: string) => notifications.push({ message, type }) } as never, onError: collectExtensionError });
		fixture.sessionManager.appendMessage({ role: "user", content: "old seed ".repeat(400), timestamp: Date.now() });
		fixture.sessionManager.appendMessage({ role: "user", content: "recent seed ".repeat(20), timestamp: Date.now() });
		fixture.ledgerFaux.setResponses([fauxAssistantMessage("No changes.")]);
		await fixture.session.compact();
		fixture.faux.setResponses([fauxAssistantMessage(fauxToolCall("ordinary_step", {})), fauxAssistantMessage("done")]);
		await fixture.session.prompt("Continue.");
		assert.deepEqual(nudges(fixture.sessionManager.getBranch()), []);
		if (setting === "2") assert.ok(notifications.some((n) => n.type === "error" && /LEDGER_CONTEXT_RECOVERY_NUDGE must be 0 or 1/.test(n.message)));
	}

	// 2. "1" triggers once per compaction window after non-maintenance work, ignores kept-tail pre-compaction history calls,
	// stays out of newWorkTokens/deltas/sourceQuotes, survives reload, and yields to usageNotice on the next batch.
	process.env.LEDGER_CONTEXT_RECOVERY_NUDGE = "1";
	process.env.LEDGER_CONTEXT_USAGE_NOTICE_PERCENT = "5";
	const fixture = await createFixture(true, [work], 1_000, {
		contextWindow: 20_000,
		compactionEnabled: false,
		extraToolNames: ["ordinary_step", "history_list_items", "get_context_remaining"],
	});
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	let usedTokens = 200;
	session.getContextUsage = () => ({ tokens: usedTokens, contextWindow: 20_000, percent: usedTokens / 200 });
	manager.appendMessage({ role: "user", content: "old seed ".repeat(1_200), timestamp: Date.now() });
	// Pre-compaction history_search stays in kept tail and must NOT satisfy post-compaction history rebuild.
	faux.setResponses([fauxAssistantMessage(fauxToolCall("history_search", { query: "seed" })), fauxAssistantMessage("searched before compact")]);
	await session.prompt("Search before compaction.");
	ledgerFaux.setResponses([fauxAssistantMessage("Seed work.")]);
	await session.compact();
	const firstCompaction = latestCompaction(manager.getBranch());

	// Maintenance-only tool batch after compaction waits (no nudge).
	faux.setResponses([fauxAssistantMessage(fauxToolCall("get_context_remaining", {})), fauxAssistantMessage("checked budget")]);
	await session.prompt("Check budget.");
	assert.equal(nudges(manager.getBranch()).length, 0);

	// First non-maintenance batch crosses 5% usage too: recovery nudge wins this batch without swallowing usage notice on the next batch.
	usedTokens = 1_200;
	const contexts: string[] = [];
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("ordinary_step", {})),
		(context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage(fauxToolCall("ordinary_step", {})); },
		(context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage("both batches done"); },
	]);
	await session.prompt("Run work.");
	const firstWindowNudges = nudges(manager.getBranch());
	assert.equal(firstWindowNudges.length, 1);
	const nudge = firstWindowNudges[0];
	assert.equal(nudge.display, false);
	assert.equal(nudge.content, `Ledger Context notice: your context was compacted (pi://entry/${firstCompaction.id}) and you have not rebuilt the user's intent from history in this window. Call history_list_items with filter.kinds=["user_input"], then read the needed messages in full with history_read and compare them with your checkpoint before your next step. Leave this notice out of the ledger and sourceQuotes.`);
	assert.deepEqual(nudge.details, { schemaVersion: 6, windowId: (firstCompaction.details as LedgerCompactionDetails).windowId, compactionEntryId: firstCompaction.id });
	assert.ok(contexts[0].includes(JSON.stringify(String(nudge.content))), "nudge steered into next model turn");
	const usageNotices = manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === USAGE_MESSAGE_TYPE);
	assert.equal(usageNotices.length, 1, "usage notice fires on the following batch without being swallowed");
	assert.ok(contexts[1].includes("Ledger Context usage:"));

	// Reloading preserves at-most-once guarantee for firstCompaction.
	await session.reload();
	faux.setResponses([fauxAssistantMessage(fauxToolCall("ordinary_step", {})), fauxAssistantMessage("still one nudge")]);
	await session.prompt("Work after reload.");
	assert.equal(nudges(manager.getBranch()).length, 1);

	// Excluded from newWorkTokens, compaction deltas (with nudge directly in delta scope), and sourceQuotes.
	faux.setResponses([fauxAssistantMessage(fauxToolCall("get_context_remaining", {})), fauxAssistantMessage("budget after nudge")]);
	await session.prompt("Check work tokens after nudge.");
	const afterNudgeReceipt = messageEntries(manager.getBranch())
		.filter((entry) => entry.message.role === "toolResult" && entry.message.toolName === "get_context_remaining")
		.at(-1)!;
	const workAfterNudge = ((afterNudgeReceipt.message as { details?: { newWorkTokens?: number } }).details!).newWorkTokens!;
	const nudgeTokens = estimateTokens(sessionEntryToContextMessages(nudge)[0]);
	assert.ok(nudgeTokens > 50);
	const afterCompactionEntries = manager.getBranch().slice(manager.getBranch().indexOf(firstCompaction) + 1, manager.getBranch().indexOf(afterNudgeReceipt));
	const expectedNonNudgeTokens = afterCompactionEntries
		.filter((entry) => entry.type === "message" &&
			!(entry.message.role === "toolResult" && ["checkpoint", "get_context_remaining", "history_read", "history_search", "history_list_items", "history_list_windows"].includes(entry.message.toolName)) &&
			!(entry.message.role === "assistant" && Array.isArray(entry.message.content) && entry.message.content.every((block) => block.type === "toolCall" && ["checkpoint", "get_context_remaining", "history_read", "history_search", "history_list_items", "history_list_windows"].includes(block.name))))
		.flatMap(sessionEntryToContextMessages)
		.reduce((sum, message) => sum + estimateTokens(message), 0);
	assert.equal(workAfterNudge, expectedNonNudgeTokens, "newWorkTokens must match non-maintenance work and exclude the recovery nudge");
	assert.ok(workAfterNudge < expectedNonNudgeTokens + nudgeTokens);

	// Append enough new work to exceed keepRecentTokens (1000) while keeping the nudge directly inside the delta's scope.
	manager.appendMessage({ role: "user", content: "delta tail filler ".repeat(600), timestamp: Date.now() });
	let deltaPrompt = "";
	ledgerFaux.setResponses([(context) => { deltaPrompt = JSON.stringify(context.messages); return fauxAssistantMessage("Second window."); }]);
	await session.compact();
	assert.match(deltaPrompt, /both batches done/, "ordinary work after firstCompaction is in delta scope");
	assert.doesNotMatch(deltaPrompt, /you have not rebuilt the user's intent/, "recovery nudge in delta scope is excluded from delta input");
	const secondCompaction = latestCompaction(manager.getBranch());

	// sourceQuotes also excludes the recovery nudge (searching across earlier branch entries).
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Check quotes.", sourceQuotes: ["you have not rebuilt the user's intent"] })),
		fauxAssistantMessage("saved"),
	]);
	await session.prompt("Check quote exclusion.");
	const cpData = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.equal(cpData.sourceReferences[0].matchCount, 0, "recovery nudge is excluded from sourceQuotes");

	// In second compaction window, calling history_list_items (even in same batch as ordinary_step) suppresses the nudge.
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("history_list_items", { filter: { kinds: ["user_input"] } }), fauxToolCall("ordinary_step", {})]),
		fauxAssistantMessage("rebuilt and worked"),
	]);
	await session.prompt("Rebuild and continue.");
	assert.equal(nudges(manager.getBranch()).filter((n) => (n.details as { compactionEntryId: string }).compactionEntryId === secondCompaction.id).length, 0);

	// Third compaction without history_* allows one nudge for thirdCompaction.
	manager.appendMessage({ role: "user", content: "more work ".repeat(400), timestamp: Date.now() });
	ledgerFaux.setResponses([fauxAssistantMessage("Third window.")]);
	await session.compact();
	const thirdCompaction = latestCompaction(manager.getBranch());
	faux.setResponses([fauxAssistantMessage(fauxToolCall("ordinary_step", {})), fauxAssistantMessage("nudged again")]);
	await session.prompt("Work in third window.");
	assert.equal(nudges(manager.getBranch()).filter((n) => (n.details as { compactionEntryId: string }).compactionEntryId === thirdCompaction.id).length, 1);
});

test("history many completes equal-budget single reads and large reference batches under the default budget", async (t) => {
	const previous = process.env.LEDGER_CONTEXT_READ_TOKENS;
	t.after(() => { if (previous === undefined) delete process.env.LEDGER_CONTEXT_READ_TOKENS; else process.env.LEDGER_CONTEXT_READ_TOKENS = previous; });
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const manager = fixture.sessionManager;
	const id = manager.appendMessage({ role: "user", content: "short many entry", timestamp: Date.now() });

	delete process.env.LEDGER_CONTEXT_READ_TOKENS;
	const full = await inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: id }] });
	const exactTokens = Math.max(
		(full.content as Array<{ type: string; text?: string }>).reduce((sum, block) => sum + (block.type === "text" ? textTokenEstimate(block.text) : 0), 0),
		textTokenEstimate(toolResultText({ message: { content: full.content } } as any)),
		estimateTokens({ role: "toolResult", toolCallId: "history", toolName: "history_read", content: full.content as any, isError: false, timestamp: 0 }),
	);
	process.env.LEDGER_CONTEXT_READ_TOKENS = String(exactTokens);
	const equalBudget = await inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: id }] });
	assert.deepEqual(equalBudget.content, full.content);
	assert.equal((equalBudget.details as any).pageEnd, "complete");
	assert.equal((equalBudget.details as any).nextRead, null);

	// Two-item non-additive joined-text rounding boundary: block0.length % 4 === 0 and block1.length % 4 === 1.
	delete process.env.LEDGER_CONTEXT_READ_TOKENS;
	const probeId = manager.appendMessage({ role: "user", content: "x".repeat(12), timestamp: Date.now() });
	const probeRes = await inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: probeId }] });
	const probeLen = (probeRes.content[1] as { text: string }).text.length;
	const pad0 = (4 - (probeLen % 4)) % 4;
	const pad1 = (5 - (probeLen % 4)) % 4;
	const pairId0 = manager.appendMessage({ role: "user", content: "a".repeat(12 + pad0), timestamp: Date.now() });
	const pairId1 = manager.appendMessage({ role: "user", content: "b".repeat(12 + pad1), timestamp: Date.now() });
	const pairFull = await inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: pairId0 }, { entryId: pairId1 }] });
	assert.equal((pairFull.content[1] as { text: string }).text.length % 4, 0);
	assert.equal((pairFull.content[2] as { text: string }).text.length % 4, 1);
	const exactPairTokens = Math.max(
		(pairFull.content as Array<{ type: string; text?: string }>).reduce((sum, block) => sum + (block.type === "text" ? textTokenEstimate(block.text) : 0), 0),
		textTokenEstimate(toolResultText({ message: { content: pairFull.content } } as any)),
		estimateTokens({ role: "toolResult", toolCallId: "history", toolName: "history_read", content: pairFull.content as any, isError: false, timestamp: 0 }),
	);
	process.env.LEDGER_CONTEXT_READ_TOKENS = String(exactPairTokens);
	const pairEqual = await inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: pairId0 }, { entryId: pairId1 }] });
	assert.deepEqual(pairEqual.content, pairFull.content);
	assert.equal((pairEqual.details as any).pageEnd, "complete");
	assert.equal((pairEqual.details as any).items.length, 2);
	assert.equal((pairEqual.details as any).nextRead, null);

	// Short projection="references" batches complete under default 2048 budget, and 100-item batches paginate cleanly without throwing history_output_capacity.
	delete process.env.LEDGER_CONTEXT_READ_TOKENS;
	const batchIds = Array.from({ length: 100 }, (_, index) => {
		const created = manager.appendMessage({ role: "user", content: `item ${index} ` + "x".repeat(400), timestamp: Date.now() });
		return created;
	});
	const refItems = batchIds.map((entryId) => ({ entryId, projection: "references" as const }));
	const completeRefs = await inspectHistory(fixture, "history_read", { view: "many", items: refItems.slice(0, 75) });
	assert.equal((completeRefs.details as any).pageEnd, "complete");
	assert.equal((completeRefs.details as any).items.length, 75);
	assert.equal((completeRefs.details as any).nextRead, null);

	let refPageInput: Record<string, unknown> | null = { view: "many", items: refItems };
	let totalRefItemsRead = 0;
	for (let page = 0; refPageInput; page++) {
		assert.ok(page < 10);
		const res = await inspectHistory(fixture, "history_read", refPageInput);
		assertHistoryOutputWithinTokens({ message: { content: res.content, toolName: "history_read" } } as any);
		totalRefItemsRead += (res.details as any).items.length;
		refPageInput = (res.details as any).nextRead;
	}
	assert.equal(totalRefItemsRead, 100);

	// 100 text items exceeding 2048 tokens paginate cleanly with nextRead until completion.
	const fullItems = batchIds.map((entryId) => ({ entryId, projection: "text" as const }));
	let pageInput: Record<string, unknown> | null = { view: "many", items: fullItems };
	let totalItemsRead = 0;
	for (let page = 0; pageInput; page++) {
		assert.ok(page < 100);
		const res = await inspectHistory(fixture, "history_read", pageInput);
		assertHistoryOutputWithinTokens({ message: { content: res.content, toolName: "history_read" } } as any);
		totalItemsRead += (res.details as any).items.length;
		pageInput = (res.details as any).nextRead;
	}
	assert.ok(totalItemsRead >= 100);
});

test("history search coordinates round-trip through history_read for string-content entries and omit offsets for checkpoints and deltas", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const userId = manager.appendMessage({ role: "user", content: "prefix needle suffix", timestamp: Date.now() });

	const searchedUser = await inspectHistory(fixture, "history_search", { query: "needle", filter: { kinds: ["user_input"] } });
	const userHit = (searchedUser.details as { items: Array<{ entryId: string; matchOffset: number; match: { contentIndex?: number; offset?: number } }> }).items[0];
	assert.equal(userHit.entryId, userId);
	assert.equal(userHit.matchOffset, "prefix ".length);
	assert.equal(userHit.match.contentIndex, undefined);
	assert.ok(typeof userHit.match.offset === "number");
	const readUser = await inspectHistory(fixture, "history_read", { entryId: userHit.entryId, offset: userHit.match.offset, length: "needle".length });
	assert.equal((readUser.details as { text: string }).text, "needle");

	// Checkpoint and compaction_delta search hits omit raw offset and direct whole-entry reads.
	faux.setResponses([fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "cp-line-1\ncp-needle-target" })), fauxAssistantMessage("saved")]);
	await session.prompt("Save checkpoint for search.");
	manager.appendMessage({ role: "user", content: "extra ".repeat(400), timestamp: Date.now() });
	ledgerFaux.setResponses([fauxAssistantMessage("delta-line-1\ndelta-needle-target")]);
	await session.compact();
	for (const [query, kind] of [["cp-needle-target", "checkpoint"], ["delta-needle-target", "compaction_delta"]] as const) {
		const searched = await inspectHistory(fixture, "history_search", { query, filter: { kinds: [kind] } });
		const hit = (searched.details as { items: Array<{ entryId: string; match: { kind: string; offset?: number } }> }).items[0];
		assert.equal(hit.match.kind, kind);
		assert.equal(hit.match.offset, undefined);
		assert.match(toolResultText({ message: { content: searched.content } } as any), new RegExp(`match: ${kind} \\(read the whole entry\\)`));
	}

	// String-content toolResult also round-trips through history_read when present in session history.
	const toolResId = manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "str-res-call", isError: false, content: "tool-prefix toolneedle tool-suffix" as never, timestamp: Date.now() });
	const searchedToolRes = await inspectHistory(fixture, "history_search", { query: "toolneedle", filter: { kinds: ["tool_result"] } });
	const toolHit = (searchedToolRes.details as { items: Array<{ entryId: string; matchOffset: number; match: { contentIndex?: number; offset?: number } }> }).items[0];
	assert.equal(toolHit.entryId, toolResId);
	assert.equal(toolHit.matchOffset, "tool-prefix ".length);
	assert.equal(toolHit.match.contentIndex, undefined);
	assert.ok(typeof toolHit.match.offset === "number");
	const readToolRes = await inspectHistory(fixture, "history_read", { entryId: toolHit.entryId, offset: toolHit.match.offset, length: "toolneedle".length });
	assert.equal((readToolRes.details as { text: string }).text, "toolneedle");
});

test("history, sourceQuotes, and compaction deltas preserve visible bashExecution evidence while excluding hidden !! executions", async (t) => {
	const fixture = await createFixture(false, [], 64, { compactionEnabled: false });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;

	const visibleBash = manager.appendMessage({
		role: "bashExecution",
		command: "deploy staging --verify",
		output: "Deployment succeeded: v2.4.1",
		exitCode: 2,
		cancelled: false,
		truncated: true,
		fullOutputError: "ENOSPC: no space left on device",
		timestamp: Date.now(),
	});
	const readVisible = await inspectHistory(fixture, "history_read", { entryId: visibleBash });
	const visibleText = (readVisible.details as { text: string }).text;
	assert.match(visibleText, /deploy staging --verify/);
	assert.match(visibleText, /Deployment succeeded: v2\.4\.1/);
	assert.match(visibleText, /Command exited with code 2/);
	assert.match(visibleText, /Could not save the full output: ENOSPC: no space left on device/);

	for (const query of ["Deployment succeeded: v2.4.1", "Command exited with code 2", "Could not save the full output: ENOSPC: no space left on device"]) {
		const searched = await inspectHistory(fixture, "history_search", { query });
		const hit = (searched.details as { items: Array<{ entryId: string; match: { offset?: number } }> }).items[0];
		assert.equal(hit.entryId, visibleBash);
		assert.ok(typeof hit.match.offset === "number");
		const roundTrip = await inspectHistory(fixture, "history_read", { entryId: hit.entryId, offset: hit.match.offset, length: query.length });
		assert.equal((roundTrip.details as { text: string }).text, query);
	}

	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Check shell quote.", sourceQuotes: ["Deployment succeeded: v2.4.1", "Could not save the full output: ENOSPC: no space left on device"] })),
		fauxAssistantMessage("saved"),
	]);
	await session.prompt("Save shell quote.");
	const firstCp = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.equal(firstCp.sourceReferences[0].matchCount, 1);
	assert.equal(firstCp.sourceReferences[0].matches[0].entryId, visibleBash);
	assert.equal(firstCp.sourceReferences[1].matchCount, 1);
	assert.equal(firstCp.sourceReferences[1].matches[0].entryId, visibleBash);

	const postCpVisibleBash = manager.appendMessage({
		role: "bashExecution",
		command: "smoke check",
		output: "Smoke failed on port 8080",
		exitCode: 1,
		cancelled: false,
		truncated: true,
		fullOutputError: "EACCES: permission denied",
		timestamp: Date.now(),
	});
	const hiddenBash = manager.appendMessage({
		role: "bashExecution",
		command: "cat .env.secret",
		output: "SECRET_TOKEN_SHOULD_NOT_LEAK",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		excludeFromContext: true,
		timestamp: Date.now(),
	});
	manager.appendMessage({ role: "user", content: "tail filler ".repeat(200), timestamp: Date.now() });

	let deltaPrompt = "";
	ledgerFaux.setResponses([(context) => { deltaPrompt = JSON.stringify(context.messages); return fauxAssistantMessage("Shell failure recorded."); }]);
	await session.compact();
	assert.match(deltaPrompt, /smoke check/);
	assert.match(deltaPrompt, /Smoke failed on port 8080/);
	assert.match(deltaPrompt, /Command exited with code 1/);
	assert.match(deltaPrompt, /Could not save the full output: EACCES: permission denied/);
	assert.doesNotMatch(deltaPrompt, /cat \.env\.secret/);
	assert.doesNotMatch(deltaPrompt, /SECRET_TOKEN_SHOULD_NOT_LEAK/);
	const delta = generatedDelta(latestCompaction(manager.getBranch()));
	assert.ok(delta.inputCoverage.fullRanges.some((range) => range.fromEntryId === postCpVisibleBash || range.toEntryId === postCpVisibleBash));
	assert.ok(delta.inputCoverage.excludedRanges.some((range) => range.reason === "context-omitted" && range.fromEntryId === hiddenBash && range.toEntryId === hiddenBash));

	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("checkpoint", { ledger: "Hidden shell quote.", sourceQuotes: ["SECRET_TOKEN_SHOULD_NOT_LEAK"] })),
		fauxAssistantMessage("checked"),
	]);
	await session.prompt("Check hidden quote.");
	const secondCp = checkpointEntries(manager.getBranch()).at(-1)!.data as any;
	assert.equal(secondCp.sourceReferences[0].matchCount, 0);

	// Direct history tools still recover raw excluded !! shell executions.
	const readHidden = await inspectHistory(fixture, "history_read", { entryId: hiddenBash });
	assert.match((readHidden.details as { text: string }).text, /cat \.env\.secret/);
	assert.match((readHidden.details as { text: string }).text, /SECRET_TOKEN_SHOULD_NOT_LEAK/);
	const searchHidden = await inspectHistory(fixture, "history_search", { query: "SECRET_TOKEN_SHOULD_NOT_LEAK" });
	const hiddenHit = (searchHidden.details as { items: Array<{ entryId: string; match: { offset?: number } }> }).items[0];
	assert.equal(hiddenHit.entryId, hiddenBash);
	assert.ok(typeof hiddenHit.match.offset === "number");
	const roundTripHidden = await inspectHistory(fixture, "history_read", { entryId: hiddenHit.entryId, offset: hiddenHit.match.offset, length: "SECRET_TOKEN_SHOULD_NOT_LEAK".length });
	assert.equal((roundTripHidden.details as { text: string }).text, "SECRET_TOKEN_SHOULD_NOT_LEAK");
});

test("foreign custom entries classify as structural-metadata in deltas, require includeMaintenance in search/listing, and do not starve neighbors", async (t) => {
	const fixture = await createFixture(true, [], 64, { compactionEnabled: false, extraToolNames: ["history_list_items", "history_list_windows"] });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, sessionManager: manager, faux, ledgerFaux } = fixture;
	const inRanges = (entries: SessionEntry[], ranges: Array<{ fromEntryId: string; toEntryId: string; reason?: string }>, id: string, reason?: string) => {
		const idx = entries.findIndex((entry) => entry.id === id);
		assert.ok(idx >= 0, `missing entry ${id}`);
		return ranges.some((range) => {
			if (reason !== undefined && range.reason !== reason) return false;
			const from = entries.findIndex((entry) => entry.id === range.fromEntryId);
			const to = entries.findIndex((entry) => entry.id === range.toEntryId);
			return from >= 0 && to >= from && from <= idx && idx <= to;
		});
	};

	// Phase A: prior failed-delta compaction drops preCompForeign1..2 before a second delta compaction,
	// exercising recoveryHistory()'s !effective.has(entry.id) branch directly on dropped foreign custom entries.
	const preCompNotice = manager.appendCustomMessageEntry(REMINDER_MESSAGE_TYPE, "checkpoint budget reminder ".repeat(40), false);
	const preCompForeign1 = manager.appendCustomEntry("extension/private-state", { marker: "pre-comp-foreign-one" });
	const preCompForeign2 = manager.appendCustomEntry("extension/private-state", { marker: "pre-comp-foreign-two" });
	const preCompNotice2 = manager.appendCustomMessageEntry(REMINDER_MESSAGE_TYPE, "second budget reminder ".repeat(40), false);
	const keptMsg1 = manager.appendMessage({ role: "user", content: "Kept baseline request " + "context ".repeat(120), timestamp: Date.now() });
	ledgerFaux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 401 unauthorized" })]);
	await session.compact();
	const firstBranch = manager.getBranch();
	const firstComp = latestCompaction(firstBranch);
	assert.ok(firstBranch.findIndex((entry) => entry.id === firstComp.firstKeptEntryId) > firstBranch.findIndex((entry) => entry.id === preCompForeign2));
	assert.ok(firstBranch.findIndex((entry) => entry.id === keptMsg1) >= firstBranch.findIndex((entry) => entry.id === firstComp.firstKeptEntryId));
	assert.equal((firstComp.details as LedgerCompactionDetails).delta.status, "unavailable");

	const keptMsg2 = manager.appendMessage({ role: "user", content: "Post-compaction kept request " + "details ".repeat(60), timestamp: Date.now() });
	let secondDeltaPrompt = "";
	ledgerFaux.setResponses([(context) => {
		secondDeltaPrompt = JSON.stringify(context.messages);
		return fauxAssistantMessage("Kept requests summarized.");
	}]);
	await session.compact();
	assert.match(secondDeltaPrompt, /Kept baseline request/);
	assert.match(secondDeltaPrompt, /Post-compaction kept request/);
	assert.doesNotMatch(secondDeltaPrompt, /## Missing from this evidence/);
	assert.doesNotMatch(secondDeltaPrompt, /pre-comp-foreign/);
	const secondBranch = manager.getBranch();
	const secondCoverage = generatedDelta(latestCompaction(secondBranch)).inputCoverage;
	assert.equal(secondCoverage.excludedRanges.some((range) => range.reason === "inactive-context"), false);
	assert.ok(inRanges(secondBranch, secondCoverage.excludedRanges, preCompNotice, "maintenance"));
	assert.ok(inRanges(secondBranch, secondCoverage.excludedRanges, preCompNotice2, "maintenance"));
	assert.ok(secondCoverage.excludedRanges.some((range) =>
		range.reason === "structural-metadata" && range.fromEntryId === preCompForeign1 && range.toEntryId === preCompForeign2 && range.entryCount === 2));
	assert.ok(inRanges(secondBranch, secondCoverage.fullRanges, keptMsg1));
	assert.ok(inRanges(secondBranch, secondCoverage.fullRanges, keptMsg2));

	// Phase B: search, listing, windows, neighbors, many, direct reads, model-driven tool calls, sourceQuotes, and reload.
	const baselineWinResult = await inspectHistory(fixture, "history_list_windows", {});
	const baselineWindows = (baselineWinResult.details as { windows: Array<{ windowId: string; entryCount: number; matchedEntryCount: number; kindCounts: Record<string, number> }> }).windows;
	const baselineWin = baselineWindows[0];
	const baselineMetadataCount = baselineWin.kindCounts.metadata ?? 0;

	const msg1 = manager.appendMessage({ role: "user", content: "Initial task requirement " + "context ".repeat(60), timestamp: Date.now() });
	const foreign1 = manager.appendCustomEntry("extension/private-state", { marker: "foreign-custom-payload-one", step: 1 });
	const foreign2 = manager.appendCustomEntry("extension/private-state", { marker: "foreign-custom-payload-two", step: 2 });
	const anchorMsg = manager.appendMessage({ role: "user", content: "Anchor user request " + "details ".repeat(60), timestamp: Date.now() });
	const foreign3 = manager.appendCustomEntry("extension/private-state", { marker: "foreign-custom-payload-three", step: 3 });
	const foreign4 = manager.appendCustomEntry("extension/private-state", { marker: "foreign-custom-payload-four", step: 4 });
	const msg2 = manager.appendMessage({ role: "user", content: "Follow-up user correction " + "notes ".repeat(60), timestamp: Date.now() });

	// Default history_search and history_list_items exclude foreign custom entries.
	const defaultSearch = await inspectHistory(fixture, "history_search", { query: "foreign-custom-payload" });
	assert.equal((defaultSearch.details as { totalMatches: number }).totalMatches, 0);
	assert.deepEqual((defaultSearch.details as { items: unknown[] }).items, []);

	const defaultQueriesSearch = await inspectHistory(fixture, "history_search", { queries: ["foreign-custom-payload-one", "Anchor user request"] });
	assert.equal((defaultQueriesSearch.details as { totalMatches: number }).totalMatches, 1);
	assert.deepEqual((defaultQueriesSearch.details as { items: Array<{ entryId: string; matchedQueryIndexes: number[] }> }).items.map((item) => [item.entryId, item.matchedQueryIndexes]), [[anchorMsg, [1]]]);

	const defaultMetadataSearch = await inspectHistory(fixture, "history_search", { query: "foreign-custom-payload", filter: { kinds: ["metadata"] } });
	assert.equal((defaultMetadataSearch.details as { totalMatches: number }).totalMatches, 0);

	const defaultMetadataList = await inspectHistory(fixture, "history_list_items", { filter: { kinds: ["metadata"] } });
	assert.equal((defaultMetadataList.details as { items: Array<{ entryId: string }> }).items.some((item) => [foreign1, foreign2, foreign3, foreign4].includes(item.entryId)), false);

	// includeMaintenance: true exposes foreign custom entries as metadata (unless excluded via excludeKinds).
	const maintSearch = await inspectHistory(fixture, "history_search", { query: "foreign-custom-payload-one", filter: { includeMaintenance: true } });
	const maintSearchDetails = maintSearch.details as { totalMatches: number; items: Array<{ entryId: string; kinds: string[] }> };
	assert.equal(maintSearchDetails.totalMatches, 1);
	assert.equal(maintSearchDetails.items[0].entryId, foreign1);
	assert.deepEqual(maintSearchDetails.items[0].kinds, ["metadata"]);

	const maintQueriesSearch = await inspectHistory(fixture, "history_search", { queries: ["foreign-custom-payload-one", "Anchor user request"], filter: { includeMaintenance: true }, order: "oldest" });
	assert.equal((maintQueriesSearch.details as { totalMatches: number }).totalMatches, 2);
	assert.deepEqual((maintQueriesSearch.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), [foreign1, anchorMsg]);

	const maintExcludedKind = await inspectHistory(fixture, "history_search", { query: "foreign-custom-payload", filter: { includeMaintenance: true, excludeKinds: ["metadata"] } });
	assert.equal((maintExcludedKind.details as { totalMatches: number }).totalMatches, 0);

	const maintExcludedList = await inspectHistory(fixture, "history_list_items", { filter: { includeMaintenance: true, excludeKinds: ["metadata"] } });
	assert.equal((maintExcludedList.details as { items: Array<{ entryId: string }> }).items.some((item) => [foreign1, foreign2, foreign3, foreign4].includes(item.entryId)), false);

	const maintMetadataList = await inspectHistory(fixture, "history_list_items", { filter: { includeMaintenance: true, kinds: ["metadata"] }, order: "oldest" });
	const maintMetadataIds = (maintMetadataList.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId);
	for (const id of [foreign1, foreign2, foreign3, foreign4]) assert.ok(maintMetadataIds.includes(id));

	const maintWrongKind = await inspectHistory(fixture, "history_search", { query: "foreign-custom-payload", filter: { includeMaintenance: true, kinds: ["user_input"] } });
	assert.equal((maintWrongKind.details as { totalMatches: number }).totalMatches, 0);

	// history_list_windows: entryCount includes foreign custom entries; matchedEntryCount/kindCounts follow includeMaintenance.
	const defaultWindows = await inspectHistory(fixture, "history_list_windows", { filter: { windowIds: [baselineWin.windowId] } });
	const defaultWin = (defaultWindows.details as { windows: Array<{ entryCount: number; matchedEntryCount: number; kindCounts: Record<string, number> }> }).windows[0];
	assert.equal(defaultWin.entryCount, baselineWin.entryCount + 7);
	assert.equal(defaultWin.matchedEntryCount, baselineWin.matchedEntryCount + 3);
	assert.equal(defaultWin.kindCounts.metadata ?? 0, baselineMetadataCount);

	const maintWindows = await inspectHistory(fixture, "history_list_windows", { filter: { includeMaintenance: true, windowIds: [baselineWin.windowId] } });
	const maintWin = (maintWindows.details as { windows: Array<{ entryCount: number; matchedEntryCount: number; kindCounts: Record<string, number> }> }).windows[0];
	assert.equal(maintWin.entryCount, baselineWin.entryCount + 7);
	assert.equal(maintWin.matchedEntryCount, baselineWin.matchedEntryCount + 7);
	assert.equal(maintWin.kindCounts.metadata, baselineMetadataCount + 4);

	// history_read view=neighbors skips foreign custom entries without starving before/after counts.
	const neighbors = await inspectHistory(fixture, "history_read", { entryId: anchorMsg, view: "neighbors", before: 1, after: 1 });
	const neighborsDetails = neighbors.details as { totalMatches: number; relation: { view: string; anchorEntryId: string; entryCount: number }; items: Array<{ entryId: string }> };
	assert.deepEqual(neighborsDetails.items.map((item) => item.entryId), [msg1, anchorMsg, msg2]);
	assert.equal(neighborsDetails.relation.entryCount, 3);
	assert.equal(neighborsDetails.totalMatches, 3);

	const neighborsNewestPage1 = await inspectHistory(fixture, "history_read", { entryId: anchorMsg, view: "neighbors", before: 1, after: 1, order: "newest", limit: 2 });
	const page1Details = neighborsNewestPage1.details as { totalMatches: number; nextCursor: string | null; relation: { entryCount: number }; items: Array<{ entryId: string }> };
	assert.deepEqual(page1Details.items.map((item) => item.entryId), [msg2, anchorMsg]);
	assert.equal(page1Details.relation.entryCount, 3);
	assert.equal(page1Details.totalMatches, 3);
	assert.ok(page1Details.nextCursor);
	const neighborsNewestPage2 = await inspectHistory(fixture, "history_read", { entryId: anchorMsg, view: "neighbors", before: 1, after: 1, order: "newest", limit: 2, cursor: page1Details.nextCursor });
	const page2Details = neighborsNewestPage2.details as { nextCursor: string | null; items: Array<{ entryId: string }> };
	assert.deepEqual(page2Details.items.map((item) => item.entryId), [msg1]);
	assert.equal(page2Details.nextCursor, null);

	const neighborsAfterOnly = await inspectHistory(fixture, "history_read", { entryId: anchorMsg, view: "neighbors", before: 0, after: 1 });
	assert.deepEqual((neighborsAfterOnly.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), [anchorMsg, msg2]);
	assert.equal((neighborsAfterOnly.details as { relation: { entryCount: number } }).relation.entryCount, 2);
	const neighborsBeforeOnly = await inspectHistory(fixture, "history_read", { entryId: anchorMsg, view: "neighbors", before: 1, after: 0 });
	assert.deepEqual((neighborsBeforeOnly.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), [msg1, anchorMsg]);
	assert.equal((neighborsBeforeOnly.details as { relation: { entryCount: number } }).relation.entryCount, 2);

	// Explicit foreign custom anchor is retained while walks skip adjacent foreign custom entries.
	const foreignAnchorNeighbors = await inspectHistory(fixture, "history_read", { entryId: foreign1, view: "neighbors", before: 1, after: 1 });
	const foreignAnchorDetails = foreignAnchorNeighbors.details as { totalMatches: number; relation: { entryCount: number }; items: Array<{ entryId: string }> };
	assert.deepEqual(foreignAnchorDetails.items.map((item) => item.entryId), [msg1, foreign1, anchorMsg]);
	assert.equal(foreignAnchorDetails.relation.entryCount, 3);
	assert.equal(foreignAnchorDetails.totalMatches, 3);

	const foreignSoloNeighbors = await inspectHistory(fixture, "history_read", { entryId: foreign1, view: "neighbors", before: 0, after: 0 });
	assert.deepEqual((foreignSoloNeighbors.details as { items: Array<{ entryId: string }> }).items.map((item) => item.entryId), [foreign1]);
	assert.equal((foreignSoloNeighbors.details as { relation: { entryCount: number } }).relation.entryCount, 1);
	assert.equal((foreignSoloNeighbors.details as { totalMatches: number }).totalMatches, 1);

	// Direct history_read({ entryId }) and view=many still read foreign custom entries.
	const directRead = await inspectHistory(fixture, "history_read", { entryId: foreign2 });
	assert.match((directRead.details as { text: string }).text, /custom:extension\/private-state/);
	assert.match((directRead.details as { text: string }).text, /foreign-custom-payload-two/);

	const manyRead = await inspectHistory(fixture, "history_read", { view: "many", items: [{ entryId: msg1 }, { entryId: foreign1 }, { entryId: msg2 }] });
	assert.deepEqual((manyRead.details as { items: Array<{ entryId: string; status: string }> }).items.map((item) => [item.entryId, item.status]), [
		[msg1, "ok"],
		[foreign1, "ok"],
		[msg2, "ok"],
	]);

	// Model-driven fauxToolCall invocation for history_search and history_read(view="neighbors").
	faux.setResponses([
		fauxAssistantMessage([
			fauxToolCall("history_search", { query: "foreign-custom-payload" }, { id: "model-foreign-search" }),
			fauxToolCall("history_read", { entryId: anchorMsg, view: "neighbors", before: 1, after: 1 }, { id: "model-foreign-neighbors" }),
		]),
		fauxAssistantMessage("model history inspection complete"),
	]);
	await session.prompt("Inspect foreign history via model tools.");
	const modelSearchResult = messageEntries(manager.getBranch()).find((entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "model-foreign-search");
	const modelNeighborsResult = messageEntries(manager.getBranch()).find((entry) => entry.message.role === "toolResult" && entry.message.toolCallId === "model-foreign-neighbors");
	assert.equal((modelSearchResult?.message as { details: { totalMatches: number } }).details.totalMatches, 0);
	assert.deepEqual((modelNeighborsResult?.message as { details: { items: Array<{ entryId: string }> } }).details.items.map((item) => item.entryId), [msg1, anchorMsg, msg2]);

	// Delta compaction classifies foreign custom entries as structural-metadata without inactive-context gaps,
	// keeps own ledger-context/checkpoint as maintenance, and sourceQuotes ignore foreign custom entries.
	faux.setResponses([
		fauxAssistantMessage([
			fauxToolCall("checkpoint", { ledger: "Intermediate checkpoint in same batch." }, { id: "cp-intermediate" }),
			fauxToolCall("checkpoint", { ledger: "Baseline before foreign custom entries.", sourceQuotes: ["foreign-custom-payload-one"] }, { id: "cp-baseline" }),
		]),
		fauxAssistantMessage("checkpoint recorded"),
	]);
	await session.prompt("Save checkpoint.");
	const allCheckpoints = checkpointEntries(manager.getBranch());
	const intermediateCp = allCheckpoints.at(-2)!;
	const savedCp = allCheckpoints.at(-1)!;
	assert.equal((savedCp.data as { sourceReferences: Array<{ matchCount: number }> }).sourceReferences[0].matchCount, 0);

	const postCpMsg1 = manager.appendMessage({ role: "user", content: "Post-checkpoint change " + "work ".repeat(60), timestamp: Date.now() });
	const postCpForeign1 = manager.appendCustomEntry("extension/private-state", { marker: "post-cp-foreign-one" });
	const postCpForeign2 = manager.appendCustomEntry("extension/private-state", { marker: "post-cp-foreign-two" });
	const postCpMsg2 = manager.appendMessage({ role: "user", content: "Second post-checkpoint change " + "more ".repeat(60), timestamp: Date.now() });

	let deltaPrompt = "";
	ledgerFaux.setResponses([(context) => {
		deltaPrompt = JSON.stringify(context.messages);
		return fauxAssistantMessage("Post-checkpoint work summarized.");
	}]);
	await session.compact();
	assert.match(deltaPrompt, /Post-checkpoint change/);
	assert.match(deltaPrompt, /Second post-checkpoint change/);
	assert.doesNotMatch(deltaPrompt, /## Missing from this evidence/);
	assert.doesNotMatch(deltaPrompt, /post-cp-foreign/);

	const thirdBranch = manager.getBranch();
	const deltaCoverage = generatedDelta(latestCompaction(thirdBranch)).inputCoverage;
	assert.equal(deltaCoverage.excludedRanges.some((range) => range.reason === "inactive-context"), false);
	assert.ok(inRanges(thirdBranch, deltaCoverage.excludedRanges, intermediateCp.id, "maintenance"));
	assert.ok(deltaCoverage.projections.some((part) => part.entryId === savedCp.id && part.kind === "checkpoint-ledger"));
	assert.ok(deltaCoverage.excludedRanges.some((range) => range.reason === "structural-metadata" && range.fromEntryId === postCpForeign1 && range.toEntryId === postCpForeign2 && range.entryCount === 2));
	assert.ok(inRanges(thirdBranch, deltaCoverage.fullRanges, postCpMsg1));
	assert.ok(inRanges(thirdBranch, deltaCoverage.fullRanges, postCpMsg2));

	// Persistent session reload with a foreign custom entry at the branch tip hydrates cleanly.
	const tipForeign = manager.appendCustomEntry("extension/private-state", { marker: "branch-tip-foreign" });
	await session.reload();
	assert.equal(manager.getLeafId(), tipForeign);
	assert.deepEqual(extensionErrors, []);
	const tipRead = await inspectHistory(fixture, "history_read", { entryId: tipForeign });
	assert.match((tipRead.details as { text: string }).text, /branch-tip-foreign/);
});

test("delta compaction survives equivalent model re-registration but cancels on semantic model changes", async (t) => {
	let onDeltaStart: (() => void) | undefined;
	let registry: any;
	const hook = (pi: ExtensionAPI) => pi.on("session_start", (_event, ctx) => {
		registry = ctx.modelRegistry;
		const stream = ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
		ctx.modelRegistry.streamSimple = (model, context, options) => {
			if (getCurrentSystemPrompt(normalizeContext(context).messages).startsWith("Write the cumulative changes")) onDeltaStart?.();
			return stream(model, context, options);
		};
	});
	const fixture = await createFixture(true, [hook], 64, { compactionEnabled: false, contextWindow: 128_000, maxTokens: 16_384 });
	t.after(() => { fixture.session.dispose(); rmSync(fixture.root, { recursive: true, force: true }); });
	const { session, faux, ledgerFaux, sessionManager } = fixture;

	faux.setResponses([fauxAssistantMessage("First turn."), fauxAssistantMessage("Second turn.")]);
	await session.prompt("First request.");
	await session.prompt(`Second request ${"x".repeat(800)}`);

	// Re-registering the same model with a new reference, reordered modalities, and equivalent empty nested inputLimits must not cancel compaction.
	const beforeRefresh = { ...session.model!, input: ["text", "image"] as ("text" | "image")[], thinkingLevelMap: { low: "low", high: "high" } };
	session.agent.state.model = beforeRefresh;
	onDeltaStart = () => {
		session.agent.state.model = {
			...beforeRefresh,
			input: ["image", "text"],
			thinkingLevelMap: { high: "high", low: "low" },
			inputLimits: { images: {} },
		};
	};
	ledgerFaux.setResponses([fauxAssistantMessage("Delta survives equivalent model refresh.")]);
	await session.compact();
	assert.notEqual(session.model, beforeRefresh, "model reference was replaced during delta generation");
	assert.equal(generatedDelta(latestCompaction(sessionManager.getBranch())).ledger, "Delta survives equivalent model refresh.");

	// An in-place contextWindow shrink must still cancel compaction (snapshot by value, not live reference).
	faux.setResponses([fauxAssistantMessage("Third turn.")]);
	await session.prompt(`Third request ${"y".repeat(800)}`);
	onDeltaStart = () => {
		session.agent.state.model.contextWindow -= 1_000;
	};
	ledgerFaux.setResponses([fauxAssistantMessage("Should be discarded after in-place contextWindow shrink.")]);
	await assert.rejects(() => session.compact(), /Compaction cancelled/);

	// A thinkingLevelMap or inputLimits change must still cancel compaction.
	onDeltaStart = () => {
		session.agent.state.model = { ...session.agent.state.model, thinkingLevelMap: { high: null } };
	};
	ledgerFaux.setResponses([fauxAssistantMessage("Should be discarded after thinkingLevelMap change.")]);
	await assert.rejects(() => session.compact(), /Compaction cancelled/);

	onDeltaStart = () => {
		session.agent.state.model = { ...session.agent.state.model, inputLimits: { maxRequestBytes: 4_096 } };
	};
	ledgerFaux.setResponses([fauxAssistantMessage("Should be discarded after inputLimits change.")]);
	await assert.rejects(() => session.compact(), /Compaction cancelled/);

	// Virtual model initially falling back to itself (unregistered physical model) must cancel if that physical model registers mid-delta.
	const missingPhysical = { ...faux.getModel(), provider: "late-provider", id: "late-small-model", contextWindow: 8_192, maxTokens: 512 };
	const virtualModel = {
		...faux.getModel(),
		provider: "virtual-test",
		id: "router",
		api: "pi-virtual" as any,
		contextWindow: 0,
		maxTokens: 0,
	};
	session.agent.state.model = virtualModel;
	sessionManager.appendMessage({
		...fauxAssistantMessage("Earlier reply from late-registered physical model."),
		provider: missingPhysical.provider,
		model: missingPhysical.id,
		api: missingPhysical.api,
	});
	sessionManager.appendMessage({ role: "user", content: `Virtual follow-up ${"z".repeat(800)}`, timestamp: Date.now() });
	const origFind = registry.find.bind(registry);
	let physicalRegistered = false;
	registry.find = (provider: string, id: string) =>
		physicalRegistered && provider === missingPhysical.provider && id === missingPhysical.id ? missingPhysical : origFind(provider, id);
	const origStream = registry.streamSimple.bind(registry);
	registry.streamSimple = (model: any, context: any, options: any) => {
		if (model === virtualModel) {
			physicalRegistered = true;
			return origStream(faux.getModel(), context, options);
		}
		return origStream(model, context, options);
	};
	onDeltaStart = undefined;
	ledgerFaux.setResponses([fauxAssistantMessage("Should be discarded after late physical registration.")]);
	await assert.rejects(() => session.compact(), /Compaction cancelled/);
});

test("extension handlers have no unexpected errors", () => {
	assert.deepEqual(extensionErrors, []);
});
