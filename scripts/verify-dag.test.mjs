import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verify } from "./verify-dag.mjs";

const ts = createRequire(import.meta.url)("typescript");
const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = ts.createSourceFile("entry.ts", readFileSync(join(project, "src/ledger-context.ts"), "utf8"), ts.ScriptTarget.Latest, true);
const barrels = entry.statements.filter(ts.isExportDeclaration);
const publicTypes = barrels.filter((node) => node.isTypeOnly).flatMap((node) => node.exportClause.elements.map((item) => item.name.text));
const base = new Map(readdirSync(join(project, "src")).filter((name) => name.endsWith(".ts")).map((name) => [name, "export {};\n"]));
base.set("constants.ts", readFileSync(join(project, "src/constants.ts"), "utf8"));
base.set("types.ts", publicTypes.map((name) => "export type " + name + " = string;").join("\n") + "\n");
base.set("primitives.ts", "export const primitiveValue = 1;\nexport interface PrimitiveOnly { value: number }\nexport default class PrimitiveDefault {}\n");
base.set("ledger-context.ts", barrels.map((node) => node.getText(entry)).join("\n") +
	"\nexport function createLedgerContext() { return () => {}; }\nexport default function ledgerContext() {}\n");
const config = {
	compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true, skipLibCheck: true, noEmit: true, allowImportingTsExtensions: true, types: ["node"] },
	include: ["src/**/*.ts"],
};
const root = mkdtempSync(join(tmpdir(), "pi-ledger-dag-"));
let fixtures = 0;
let checks = 0;

function check(changes = {}, expected = [], extra = {}) {
	rmSync(join(root, "src"), { recursive: true, force: true });
	mkdirSync(join(root, "src"));
	for (const [name, source] of base) writeFileSync(join(root, "src", name), source);
	for (const [name, source] of Object.entries(changes)) {
		mkdirSync(dirname(join(root, "src", name)), { recursive: true });
		writeFileSync(join(root, "src", name), source);
	}
	writeFileSync(join(root, "tsconfig.json"), extra.config ?? JSON.stringify(config));
	for (const [name, source] of Object.entries(extra.files ?? {})) writeFileSync(join(root, name), source);
	const result = verify(root);
	fixtures++;
	if (!expected.length) {
		assert.deepEqual(result.errors, [], result.errors.join("\n"));
		checks++;
	} else for (const pattern of expected) {
		assert.ok(result.errors.some((error) => pattern.test(error)), String(pattern) + "\n" + result.errors.join("\n"));
		checks++;
	}
	return result;
}

try {
	check({
		"projection.ts": [
			'const documentation = "https://example.test/ /* import from a sample */";',
			'const example = "import missing from \'./not-a-module.ts\'";',
			"import",
			'  { primitiveValue as multiline } from "./primitives.ts";',
			'import { primitiveValue as first } from "./primitives.ts"; import { primitiveValue as second } from "./primitives.ts";',
			'import { primitiveValue as actual, type PrimitiveOnly } from "./primitives.ts";',
			'import type { primitiveValue as erased } from "./primitives.ts";',
			'import * as values from "./primitives.ts";',
			'import type * as namespace from "./primitives.ts";',
			'import { primitiveValue as shadowed } from "./primitives.ts";',
			'export type Queries = [typeof erased, typeof namespace, typeof import("./primitives.ts"), PrimitiveOnly];',
			"function local(shadowed: string) { return shadowed; }",
			"const object = { shadowed: 1, require(value: number) { return value; } };",
			"function require(value: number) { return value; }",
			'async function load() { return import("./primitives.ts"); }',
			'import { createRequire as makeRequire } from "node:module";',
			'const loader = makeRequire("/tmp/normal-module.cjs");',
			'function loadNode() { return loader("./primitives.ts"); }',
			"export const kept = [multiline, first, second, actual, values.primitiveValue, local, object.shadowed, object.require(1), require(2), load, loadNode, documentation, example];",
		].join("\n"),
		"types.ts": base.get("types.ts") + '\nimport { type LEDGER_BYTE_LIMIT } from "./constants.ts";\nexport type Budget = typeof LEDGER_BYTE_LIMIT;\nexport {};\n',
	});

	const graph = check({
		"constants.ts": base.get("constants.ts") + [
			'\nconst sameLine = 0; import { primitiveValue as crossed } from "./primitives.ts"; void [sameLine, crossed];',
			'export { primitiveValue as forwarded } from "./primitives.ts";',
			'export type Query = typeof import("./primitives.ts");',
			'function load() { return import("./primitives.ts"); } void load;',
			'function commonJs() { return require("./primitives.ts"); } void commonJs;',
			'import { createRequire } from "node:module"; const loader = createRequire("/tmp/normal-module.cjs");',
			'function aliasedLoader() { return loader("./primitives.ts"); } void aliasedLoader;',
		].join("\n"),
	}, [/Layer violation/]);
	assert.equal(graph.errors.filter((error) => error.includes("Layer violation")).length, 6);
	checks++;

	check({
		"projection.ts": [
			'import "./config";',
			'import "./missing.ts";',
			'const moduleName = "./config.ts";',
			"function load() { return import(moduleName); } void load;",
		].join("\n"),
	}, [/explicit \.ts extension/, /unmapped target/, /static string literal/]);

	check({}, [/including inherited aliases/], {
		config: '{ // JSONC and inherited compiler options\n "extends": "./base.json", "include": ["src/**/*.ts"]\n}',
		files: { "base.json": JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, paths: { "@local/*": ["./src/*"] } } }) },
	});

	check({
		"projection.ts": [
			'import { PrimitiveOnly, primitiveValue as queried } from "./primitives.ts";',
			'import * as namespace from "./primitives.ts";',
			'import DefaultType from "./primitives.ts";',
			"export type Only = [PrimitiveOnly, typeof queried, typeof namespace, DefaultType];",
			'export { PrimitiveOnly as WrongReexport } from "./primitives.ts";',
		].join("\n"),
	}, [/type-only import "PrimitiveOnly"/, /type-only import "queried"/, /type-only import "namespace"/, /type-only import "DefaultType"/, /type-only re-export/]);

	const purity = check({
		"types.ts": base.get("types.ts") + '\nimport {} from "./constants.ts";\nexport {} from "./constants.ts";\nexport const runtimeValue = 1;\n',
		"projection.ts": 'import {} from "./types.ts";\nexport * from "./types.ts";\nfunction load() { return import("./types.ts"); } void load;\n',
	}, [/types\.ts may contain only type/, /type-only module/]);
	assert.equal(purity.errors.filter((error) => error.includes("src/types.ts may contain only")).length, 3);
	assert.equal(purity.errors.filter((error) => error.includes("type-only module")).length, 3);
	checks += 2;

	check({
		"constants.ts": base.get("constants.ts") + "\n".repeat(601),
		"nested/extra.ts": "export const extra = 1;\n",
		"ledger-context.ts": base.get("ledger-context.ts") + "\nexport const extra = 1;\n",
	}, [/LOC \(limit: 600\)/, /Unmapped module in src\/: src\/nested\/extra.ts/, /unexpected public export: extra/]);

	check({
		"ledger-context.ts": barrels.map((node) => node.getText(entry)).join("\n") + "\nexport const createLedgerContext = 0;\nexport default 0;\n",
	}, [/public export must be callable: createLedgerContext/, /public export must be callable: default/]);

	check({ "projection.ts": "export const unfinished = ;\n" }, [/Expression expected/]);
	console.log("DAG self-check PASSED: " + fixtures + " normal-syntax fixtures, " + checks + " assertions.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
