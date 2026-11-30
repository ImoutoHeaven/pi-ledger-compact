#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "src");
const MAX_LOC = 600;

const LAYERS = {
	"src/constants.ts": 0,
	"src/types.ts": 1,
	"src/primitives.ts": 2,
	"src/schema.ts": 2,
	"src/config.ts": 3,
	"src/projection.ts": 4,
	"src/state-validation.ts": 5,
	"src/volume.ts": 6,
	"src/history-core.ts": 6,
	"src/bootstrap.ts": 6,
	"src/history-tools.ts": 7,
	"src/checkpoint.ts": 7,
	"src/delta.ts": 7,
	"src/ledger-context.ts": 8,
};

const EXPECTED_CONST_EXPORTS = [
	"CHECKPOINT_ENTRY_TYPE",
	"COMPACTION_DETAILS_KIND",
	"LEDGER_SCHEMA_VERSION",
	"MAX_SOURCE_REFERENCES",
	"MAX_SOURCE_QUOTE_LENGTH",
	"MAX_SOURCE_MATCHES",
	"LEDGER_BYTE_LIMIT",
	"DEFAULT_LEDGER_TOKEN_LIMIT",
	"DEFAULT_DELTA_TOKEN_LIMIT",
	"DEFAULT_HISTORY_READ_TOKEN_LIMIT",
	"DEFAULT_OUTPUT_RESERVE_TOKEN_LIMIT",
	"REMINDER_MESSAGE_TYPE",
	"USAGE_MESSAGE_TYPE",
	"RECOVERY_NUDGE_MESSAGE_TYPE",
	"DEFAULT_USAGE_NOTICE_PERCENT",
	"DEFAULT_RECOVERY_NUDGE",
	"COMPACTION_NOTE_TYPE",
	"DEFAULT_SOFT_REMINDER_TOKEN_LIMIT",
	"DEFAULT_URGENT_REMINDER_TOKEN_LIMIT",
	"MAX_HISTORY_SEARCH_QUERY_LENGTH",
	"MAX_HISTORY_SEARCH_QUERIES",
	"MAX_HISTORY_IDENTIFIER_LENGTH",
	"MAX_HISTORY_PAGE_SIZE",
	"MAX_HISTORY_READ_LENGTH",
	"MAX_HISTORY_SEARCH_SNIPPET_LENGTH",
	"MAX_HISTORY_QUERY_DISPLAY_LENGTH",
];

const EXPECTED_TYPE_EXPORTS = [
	"LedgerContextCompactionSnapshot",
	"LedgerContextSettingsSnapshot",
	"LedgerContextSettingsReader",
	"LedgerContextOptions",
	"RequestHistoryPosition",
	"AgentCheckpoint",
	"CheckpointReceiptDetails",
	"PendingHistoryRange",
	"LedgerCompactionDetails",
];

const errors = [];

function walkTs(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTs(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out.sort();
}

function stripComments(source) {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

// 1. Check tsconfig.json has no paths alias
const tsconfig = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
if (tsconfig.compilerOptions?.paths && Object.keys(tsconfig.compilerOptions.paths).length > 0) {
	errors.push("tsconfig.json must not define compilerOptions.paths aliases");
}

// 2. Discover src/**/*.ts and check exact layer map + LOC limit
const files = walkTs(srcDir).map((abs) => normalize(relative(root, abs)).replaceAll("\\", "/"));
for (const file of files) {
	if (!(file in LAYERS)) errors.push(`Unmapped module in src/: ${file}`);
}
for (const expected of Object.keys(LAYERS)) {
	if (!files.includes(expected)) errors.push(`Missing expected module: ${expected}`);
}

const graph = new Map();
const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;

for (const file of files) {
	const abs = join(root, file);
	const raw = readFileSync(abs, "utf8");
	const loc = raw.split(/\r?\n/).length - (raw.endsWith("\n") ? 1 : 0);
	if (loc > MAX_LOC) {
		errors.push(`${file} has ${loc} LOC (limit: ${MAX_LOC})`);
	}

	const cleaned = stripComments(raw);
	const deps = new Set();
	for (const match of cleaned.matchAll(importRe)) {
		const spec = match[1];
		if (spec.startsWith("@/") || spec.startsWith("~/") || spec.startsWith("#")) {
			errors.push(`${file}: disallowed path alias import "${spec}"`);
			continue;
		}
		if (!spec.startsWith(".")) continue;
		if (!spec.endsWith(".ts")) {
			errors.push(`${file}: relative import "${spec}" must end with explicit .ts extension`);
			continue;
		}
		const target = normalize(relative(root, resolve(dirname(abs), spec))).replaceAll("\\", "/");
		if (target === "src/types.ts" && !/^\s*(?:import|export)\s+type\b/.test(match[0])) {
			errors.push(`${file}: type-only module "${spec}" must use explicit "import type" / "export type"`);
		}
		if (!(target in LAYERS)) {
			errors.push(`${file}: relative import "${spec}" resolves to unmapped target "${target}"`);
			continue;
		}
		deps.add(target);
		const fromLayer = LAYERS[file];
		const toLayer = LAYERS[target];
		if (!(fromLayer > toLayer)) {
			errors.push(`Layer violation: ${file} (L${fromLayer}) -> ${target} (L${toLayer}); requires layer(A) > layer(B)`);
		}
	}
	graph.set(file, [...deps].sort());
}

// 3. Cycle detection (DFS)
const state = new Map(); // 0=unvisited, 1=visiting, 2=done
function dfs(node, stack) {
	state.set(node, 1);
	for (const next of graph.get(node) ?? []) {
		const s = state.get(next) ?? 0;
		if (s === 1) {
			const idx = stack.indexOf(next);
			errors.push(`Cycle detected: ${[...stack.slice(idx), next].join(" -> ")}`);
		} else if (s === 0) {
			dfs(next, [...stack, next]);
		}
	}
	state.set(node, 2);
}
for (const file of files) {
	if ((state.get(file) ?? 0) === 0) dfs(file, [file]);
}

// 4. Verify public barrel exports of src/ledger-context.ts
const entrySource = stripComments(readFileSync(join(root, "src/ledger-context.ts"), "utf8"));
const exportedValues = new Set();
const exportedTypes = new Set();
for (const m of entrySource.matchAll(/export\s+(type\s+)?\{([\s\S]*?)\}/g)) {
	const isTypeBlock = Boolean(m[1]);
	for (const rawItem of m[2].split(",")) {
		const item = rawItem.trim();
		if (!item) continue;
		const isTypeItem = isTypeBlock || /^type\s+/.test(item);
		const cleanedItem = item.replace(/^type\s+/, "");
		const parts = cleanedItem.split(/\s+as\s+/);
		const exportedName = (parts[1] ?? parts[0]).trim();
		if (isTypeItem) exportedTypes.add(exportedName);
		else exportedValues.add(exportedName);
	}
}
for (const name of EXPECTED_CONST_EXPORTS) {
	if (!exportedValues.has(name)) errors.push(`src/ledger-context.ts missing re-exported constant: ${name}`);
}
for (const name of EXPECTED_TYPE_EXPORTS) {
	if (!exportedTypes.has(name)) errors.push(`src/ledger-context.ts missing re-exported type: ${name}`);
}
if (!/export\s+function\s+createLedgerContext\b/.test(entrySource)) {
	errors.push("src/ledger-context.ts missing export function createLedgerContext");
}
if (!/export\s+default\s+function\s+ledgerContext\b/.test(entrySource)) {
	errors.push("src/ledger-context.ts missing export default function ledgerContext");
}

const totalEdges = [...graph.values()].reduce((sum, list) => sum + list.length, 0);
if (errors.length > 0) {
	console.error("DAG verification FAILED:");
	for (const err of errors) console.error(`  - ${err}`);
	process.exit(1);
}

console.log(`DAG verification PASSED: ${files.length} modules (L0..L8), ${totalEdges} strict edges, 0 cycles, max LOC <= ${MAX_LOC}, ${EXPECTED_CONST_EXPORTS.length} const + ${EXPECTED_TYPE_EXPORTS.length} type + 2 fn exports verified.`);
