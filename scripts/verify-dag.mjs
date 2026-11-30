#!/usr/bin/env node
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const toolModules = dirname(dirname(require.resolve("typescript/package.json")));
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


function walkSources(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? walkSources(path) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
	}).sort();
}

function explicitTypeImport(node) {
	const clause = node.importClause;
	return Boolean(clause && (clause.isTypeOnly || (!clause.name && clause.namedBindings &&
		ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((item) => item.isTypeOnly))));
}

function importBindings(source) {
	const bindings = [];
	for (const node of source.statements) {
		if (ts.isImportDeclaration(node)) {
			const clause = node.importClause;
			if (!clause) continue;
			if (clause.name) bindings.push({ name: clause.name, typeOnly: clause.isTypeOnly });
			const named = clause.namedBindings;
			if (named && ts.isNamespaceImport(named)) bindings.push({ name: named.name, typeOnly: clause.isTypeOnly });
			else if (named) for (const item of named.elements) bindings.push({ name: item.name, typeOnly: clause.isTypeOnly || item.isTypeOnly });
		} else if (ts.isImportEqualsDeclaration(node)) {
			bindings.push({ name: node.name, typeOnly: node.isTypeOnly });
		}
	}
	return bindings;
}

function exportNames(source) {
	const names = new Set();
	for (const node of source.statements) {
		if (ts.isExportDeclaration(node)) {
			if (node.exportClause && ts.isNamedExports(node.exportClause)) {
				for (const item of node.exportClause.elements) names.add(item.name.text);
			} else if (node.exportClause) names.add(node.exportClause.name.text);
		} else if (ts.isExportAssignment(node)) names.add("default");
		else if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) {
			if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default) names.add("default");
			else if (node.name) names.add(node.name.text);
			else if (ts.isVariableStatement(node)) {
				const add = (name) => {
					if (ts.isIdentifier(name)) names.add(name.text);
					else for (const item of name.elements) if (ts.isBindingElement(item)) add(item.name);
				};
				for (const declaration of node.declarationList.declarations) add(declaration.name);
			}
		}
	}
	return names;
}

export function verify(root) {
	root = resolve(root);
	const errors = [];
	const fileName = (path) => relative(root, path).replaceAll("\\", "/");
	const fail = (source, node, message) => {
		const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
		errors.push(fileName(source.fileName) + ":" + line + ": " + message);
	};
	const diagnostic = (item) => {
		const location = item.file && item.start !== undefined
			? fileName(item.file.fileName) + ":" + (item.file.getLineAndCharacterOfPosition(item.start).line + 1) + ": " : "";
		errors.push(location + ts.flattenDiagnosticMessageText(item.messageText, "\n"));
	};
	const configPath = join(root, "tsconfig.json");
	const config = ts.readConfigFile(configPath, ts.sys.readFile);
	if (config.error) {
		diagnostic(config.error);
		return { errors, modules: 0, edges: 0 };
	}
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, undefined, configPath);
	parsed.errors.forEach(diagnostic);
	if (parsed.options.paths && Object.keys(parsed.options.paths).length) errors.push("tsconfig.json must not define compilerOptions.paths aliases (including inherited aliases)");
	const files = walkSources(join(root, "src"));
	for (const path of files) if (!Object.hasOwn(LAYERS, fileName(path))) errors.push("Unmapped module in src/: " + fileName(path));
	for (const expected of Object.keys(LAYERS)) if (!files.includes(join(root, expected))) errors.push("Missing expected module: " + expected);

	const options = {
		...parsed.options, noEmit: false, noEmitOnError: false, declaration: false, emitDeclarationOnly: false,
		incremental: false, composite: false, sourceMap: false, inlineSourceMap: false,
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
		verbatimModuleSyntax: false, rewriteRelativeImportExtensions: true,
		typeRoots: parsed.options.typeRoots ?? [join(root, "node_modules/@types"), join(toolModules, "@types")],
	};
	const host = ts.createCompilerHost(options);
	const resolveModule = (name, containingFile) => {
		const local = ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
		return local ?? (!name.startsWith(".") && !name.startsWith("/")
			? ts.resolveModuleName(name, join(dirname(toolModules), "__dag__.ts"), options, host).resolvedModule : undefined);
	};
	host.resolveModuleNames = (names, containingFile) => names.map((name) => resolveModule(name, containingFile));
	const program = ts.createProgram(files, options, host);
	const checker = program.getTypeChecker();
	program.getOptionsDiagnostics().forEach(diagnostic);
	const sources = files.map((path) => program.getSourceFile(path)).filter(Boolean);
	const graph = new Map();
	const emitted = new Map();
	const targetSymbol = (symbol) => symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;

	for (const source of sources) {
		program.getSyntacticDiagnostics(source).forEach(diagnostic);
		program.getSemanticDiagnostics(source).forEach(diagnostic);
		const name = fileName(source.fileName);
		const loc = source.text.split(/\r\n|\r|\n/).length - (/[\r\n]$/.test(source.text) ? 1 : 0);
		if (loc > MAX_LOC) errors.push(name + " has " + loc + " LOC (limit: " + MAX_LOC + ")");
		const deps = new Set();
		const addModule = (node, value) => {
			if (!value || !ts.isStringLiteralLike(value)) {
				fail(source, node, "module loading requires a static string literal");
				return;
			}
			const spec = value.text;
			if (spec.startsWith("@/") || spec.startsWith("~/") || spec.startsWith("#") || spec.startsWith("/")) {
				fail(source, node, 'disallowed path alias or absolute import "' + spec + '"');
				return;
			}
			if (!spec.startsWith(".")) {
				const resolved = resolveModule(spec, source.fileName);
				if (resolved && fileName(resolved.resolvedFileName).startsWith("src/")) fail(source, node, "internal imports must use relative .ts paths");
				return;
			}
			if (!spec.endsWith(".ts")) {
				fail(source, node, 'relative import "' + spec + '" must end with explicit .ts extension');
				return;
			}
			const target = fileName(resolve(dirname(source.fileName), spec));
			if (!Object.hasOwn(LAYERS, target)) {
				fail(source, node, 'relative import "' + spec + '" resolves to unmapped target "' + target + '"');
				return;
			}
			if (target === "src/types.ts") {
				const typeOnly = ts.isImportTypeNode(node) || (ts.isImportDeclaration(node) && explicitTypeImport(node)) ||
					(ts.isImportEqualsDeclaration(node) && node.isTypeOnly) ||
					(ts.isExportDeclaration(node) && (node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause) &&
						node.exportClause.elements.length > 0 && node.exportClause.elements.every((item) => item.isTypeOnly))));
				if (!typeOnly) fail(source, node, 'type-only module "' + spec + '" requires explicit import type / export type');
			}
			deps.add(target);
			if (!(LAYERS[name] > LAYERS[target])) fail(source, node, "Layer violation: " + name + " (L" + LAYERS[name] + ") -> " + target + " (L" + LAYERS[target] + ")");
		};
		const isRequire = (expression) => {
			const symbol = checker.getSymbolAtLocation(expression);
			const type = checker.getTypeAtLocation(expression).getSymbol();
			return [...(symbol?.declarations ?? []), ...(type?.declarations ?? [])].some((declaration) => {
				const path = declaration.getSourceFile().fileName.replaceAll("\\", "/");
				const name = declaration.name?.getText();
				return path.includes("/@types/node/") && (name === "require" || name === "Require");
			});
		};
		const visit = (node) => {
			if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
				if (node.moduleSpecifier) addModule(node, node.moduleSpecifier);
			} else if (ts.isImportTypeNode(node)) {
				addModule(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
			} else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
				addModule(node, node.moduleReference.expression);
			} else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(node.expression))) {
				addModule(node, node.arguments[0]);
			}
			if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
				for (const item of node.exportClause.elements) {
					const target = targetSymbol(checker.getSymbolAtLocation(item.name));
					if (!(node.isTypeOnly || item.isTypeOnly) && target && !(target.flags & ts.SymbolFlags.Value)) fail(source, item, "type-only re-export requires explicit export type");
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
		graph.set(name, deps);

		if (name === "src/types.ts") for (const node of source.statements) {
			const allowed = ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEmptyStatement(node) ||
				(ts.isImportDeclaration(node) && explicitTypeImport(node)) ||
				(ts.isImportEqualsDeclaration(node) && node.isTypeOnly) ||
				(ts.isExportDeclaration(node) && (node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause) &&
					(node.exportClause.elements.length > 0 || !node.moduleSpecifier) && node.exportClause.elements.every((item) => item.isTypeOnly))));
			if (!allowed) fail(source, node, "src/types.ts may contain only type declarations, imports and exports");
		}

		let output;
		const result = program.emit(source, (path, text) => {
			if (path.endsWith(".js")) output = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
		});
		result.diagnostics.forEach(diagnostic);
		if (result.emitSkipped || !output) {
			errors.push(name + ": could not inspect TypeScript's runtime import erasure");
			continue;
		}
		emitted.set(name, output);
		const retained = new Set(importBindings(output).map((binding) => binding.name.text));
		const bindings = importBindings(source).filter((binding) => !binding.typeOnly).map((binding) => ({
			...binding, symbol: checker.getSymbolAtLocation(binding.name),
		}));
		const symbols = new Set(bindings.map((binding) => binding.symbol).filter(Boolean));
		const referenced = new Set();
		const references = (node) => {
			if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) return;
			if (ts.isIdentifier(node)) {
				const symbol = checker.getSymbolAtLocation(node);
				if (symbols.has(symbol)) referenced.add(symbol);
			}
			if (ts.isExportSpecifier(node) && !node.parent.parent.moduleSpecifier) {
				const symbol = checker.getExportSpecifierLocalTargetSymbol(node);
				if (symbols.has(symbol)) referenced.add(symbol);
			}
			ts.forEachChild(node, references);
		};
		references(source);
		for (const binding of bindings) {
			const target = targetSymbol(binding.symbol);
			if (target && (!(target.flags & ts.SymbolFlags.Value) || (referenced.has(binding.symbol) && !retained.has(binding.name.text)))) {
				fail(source, binding.name, 'type-only import "' + binding.name.text + '" requires explicit import type');
			}
		}
	}

	const visiting = new Set();
	const visited = new Set();
	const walk = (name, stack) => {
		if (visiting.has(name)) {
			errors.push("Cycle detected: " + [...stack, name].join(" -> "));
			return;
		}
		if (visited.has(name)) return;
		visiting.add(name);
		for (const target of graph.get(name) ?? []) walk(target, [...stack, name]);
		visiting.delete(name);
		visited.add(name);
	};
	for (const name of graph.keys()) walk(name, []);

	const entry = program.getSourceFile(join(root, "src/ledger-context.ts"));
	const runtime = emitted.get("src/ledger-context.ts");
	if (entry && runtime) {
		const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(entry));
		const all = new Set(exports.map((symbol) => symbol.name));
		const values = exportNames(runtime);
		const expectedValues = [...EXPECTED_CONST_EXPORTS, "createLedgerContext", "default"];
		const expected = new Set([...expectedValues, ...EXPECTED_TYPE_EXPORTS]);
		for (const name of expected) if (!all.has(name)) errors.push("src/ledger-context.ts missing public export: " + name);
		for (const name of all) if (!expected.has(name)) errors.push("src/ledger-context.ts unexpected public export: " + name);
		for (const name of expectedValues) if (!values.has(name)) errors.push("src/ledger-context.ts missing runtime export: " + name);
		for (const name of ["createLedgerContext", "default"]) {
			const symbol = exports.find((item) => item.name === name);
			if (symbol && !checker.getTypeOfSymbolAtLocation(symbol, entry).getCallSignatures().length) errors.push("src/ledger-context.ts public export must be callable: " + name);
		}
		for (const name of EXPECTED_TYPE_EXPORTS) if (values.has(name)) errors.push("src/ledger-context.ts type export has runtime value: " + name);
		for (const node of entry.statements) if (ts.isExportDeclaration(node) && (!node.exportClause || !ts.isNamedExports(node.exportClause))) fail(entry, node, "public barrel must name its exports explicitly");
		for (const [module, names] of [["src/constants.ts", EXPECTED_CONST_EXPORTS], ["src/types.ts", EXPECTED_TYPE_EXPORTS]]) {
			const source = program.getSourceFile(join(root, module));
			if (!source) continue;
			const originals = checker.getExportsOfModule(checker.getSymbolAtLocation(source));
			for (const name of names) {
				const actual = exports.find((symbol) => symbol.name === name);
				const original = originals.find((symbol) => symbol.name === name);
				if (!actual || !original || targetSymbol(actual) !== targetSymbol(original)) errors.push("src/ledger-context.ts must re-export " + name + " from " + module);
			}
		}
	}
	return { errors, modules: files.length, edges: [...graph.values()].reduce((sum, deps) => sum + deps.size, 0) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = process.argv[2] ? resolve(process.argv[2]) : resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const result = verify(root);
	if (result.errors.length) {
		console.error("DAG verification FAILED:\n" + result.errors.map((error) => "  - " + error).join("\n"));
		process.exitCode = 1;
	} else console.log("DAG verification PASSED: " + result.modules + " modules (L0..L8), " + result.edges + " strict edges, 0 cycles, max LOC <= " + MAX_LOC + ", 26 const + 9 type + 2 fn exports verified.");
}
