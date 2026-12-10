import { join, resolve } from "node:path";
import {
	Container,
	resetCapabilitiesCache,
	setCapabilities,
	Text,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { getReadmePath } from "../src/config.ts";
import type { RegisteredToolTransform, ToolDefinition, ToolRenderContext } from "../src/core/extensions/types.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { type BashOperations, createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createReadTool, createReadToolDefinition } from "../src/core/tools/read.ts";
import { withBuiltInRenderers } from "../src/core/tools/renderers/index.ts";
import { inheritToolRenderers } from "../src/core/tools/tool-renderer-composition.ts";
import { resolveToolDefinitions } from "../src/core/tools/tool-resolution.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createBaseToolDefinition(name = "custom_tool"): ToolDefinition {
	return {
		name,
		label: name,
		description: "custom tool",
		parameters: Type.Any(),
		execute: async () => ({
			content: [{ type: "text", text: "ok" }],
			details: {},
		}),
	};
}

// Small 2x2 blue JPEG image
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

function createFakeTui(): TUI {
	return {
		requestRender: () => {},
	} as unknown as TUI;
}

function leftClick(y: number, height: number, width = 120): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	};
}

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

describe("ToolExecutionComponent parity", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	afterEach(() => {
		resetCapabilitiesCache();
		vi.useRealTimers();
	});

	// Issue #10292: the component loads the PNG transcoder itself, so this works in any TUI host.
	// Issue #8577: a replaced partial image must not resurface.
	test("converts non-PNG tool images once the transcoder loads", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const component = new ToolExecutionComponent("tool", "id", {}, {}, undefined, createFakeTui(), process.cwd());
		component.updateResult(
			{ content: [{ type: "image", data: "cGFydGlhbA==", mimeType: "image/jpeg" }], isError: false },
			true,
		);
		component.updateResult({ content: [{ type: "image", data: TINY_JPEG, mimeType: "image/jpeg" }], isError: false });

		await vi.waitFor(() => expect(component.render(120).join("\n")).toContain(";iVBORw0KGgo"));
		const rendered = component.render(120).join("\n");
		expect(rendered).not.toContain("cGFydGlhbA==");

		// Invalidation reuses the converted Image, so the Kitty image ID stays the same.
		component.invalidate();
		expect(component.render(120).join("\n")).toBe(rendered);
	});

	test("passes separate call and result message contexts to tool renderers", () => {
		type CapturedContext = Pick<ToolRenderContext, "toolCallId" | "callMessage" | "resultMessage">;
		const contexts: Array<{ slot: "call" | "result"; context: CapturedContext }> = [];
		const capture = (slot: "call" | "result", context: ToolRenderContext): void => {
			contexts.push({
				slot,
				context: {
					toolCallId: context.toolCallId,
					callMessage: context.callMessage,
					resultMessage: context.resultMessage,
				},
			});
		};
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderCall: (_args, _theme, context) => {
				capture("call", context);
				return new Text("custom call", 0, 0);
			},
			renderResult: (_result, _options, _theme, context) => {
				capture("result", context);
				return new Text("custom result", 0, 0);
			},
		};
		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-context",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
			{ entryId: "assistant-entry", segmentNumber: 2, segmentKind: "agent" },
		);

		expect(contexts.at(-1)).toEqual({
			slot: "call",
			context: {
				toolCallId: "tool-context",
				callMessage: { entryId: "assistant-entry", segmentNumber: 2, segmentKind: "agent" },
				resultMessage: undefined,
			},
		});

		component.setResultMessageRenderContext({ entryId: "result-entry", segmentNumber: 2, segmentKind: "agent" });
		component.updateResult({ content: [], details: {}, isError: false }, false);
		expect(contexts.at(-1)).toEqual({
			slot: "result",
			context: {
				toolCallId: "tool-context",
				callMessage: { entryId: "assistant-entry", segmentNumber: 2, segmentKind: "agent" },
				resultMessage: { entryId: "result-entry", segmentNumber: 2, segmentKind: "agent" },
			},
		});

		component.setCallMessageRenderContext({
			entryId: "updated-assistant-entry",
			segmentNumber: 4,
			segmentKind: "agent",
		});
		expect(contexts.at(-1)).toEqual({
			slot: "result",
			context: {
				toolCallId: "tool-context",
				callMessage: { entryId: "updated-assistant-entry", segmentNumber: 4, segmentKind: "agent" },
				resultMessage: { entryId: "result-entry", segmentNumber: 2, segmentKind: "agent" },
			},
		});
	});

	test("stacks custom call and result renderers like the old implementation", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderCall: () => new Text("custom call", 0, 0),
			renderResult: () => new Text("custom result", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-1",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		expect(stripAnsi(component.render(120).join("\n"))).toContain("custom call");

		component.updateResult(
			{
				content: [{ type: "text", text: "done" }],
				details: {},
				isError: false,
			},
			false,
		);

		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("custom call");
		expect(rendered).toContain("custom result");
	});

	test("self-rendered empty tool rows take no layout space", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderShell: "self",
			renderCall: () => new Text("", 0, 0),
			renderResult: () => new Text("", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-empty-self-render",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		expect(component.render(120)).toEqual([]);

		component.updateResult(
			{
				content: [],
				details: {},
				isError: false,
			},
			false,
		);

		expect(component.render(120)).toEqual([]);
	});

	test("treats empty self-shell output as whole-tool visibility", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const hiddenDefinition: ToolDefinition = {
				...createBaseToolDefinition(),
				renderShell: "self",
				renderCall: () => new Text("", 0, 0),
				renderResult: () => new Text("", 0, 0),
			};
			const hidden = new ToolExecutionComponent(
				"custom_tool",
				"tool-hidden-image",
				{},
				{},
				hiddenDefinition,
				createFakeTui(),
				process.cwd(),
			);
			hidden.updateResult(
				{
					content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
					details: {},
					isError: false,
				},
				false,
			);
			expect(hidden.render(120)).toEqual([]);

			const visibleDefinition: ToolDefinition = {
				...createBaseToolDefinition(),
				renderShell: "self",
				renderCall: () => new Text("visible call", 0, 0),
				renderResult: () => new Text("visible result", 0, 0),
			};
			const visible = new ToolExecutionComponent(
				"custom_tool",
				"tool-visible-image",
				{},
				{},
				visibleDefinition,
				createFakeTui(),
				process.cwd(),
			);
			visible.updateResult(
				{
					content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
					details: {},
					isError: false,
				},
				false,
			);
			const rendered = visible.render(120).join("\n");
			expect(stripAnsi(rendered)).toContain("visible call");
			expect(rendered).toContain("\x1b_G");
		} finally {
			resetCapabilitiesCache();
		}
	});

	test("lets a row renderer wrap and hide the complete generic fallback", () => {
		let hidden = false;
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition("session_tool"),
			renderRow: (component) => ({
				render: (width) => (hidden ? [] : ["row wrapper", ...component.render(width)]),
				invalidate: () => component.invalidate(),
			}),
		};
		const component = new ToolExecutionComponent(
			"session_tool",
			"tool-generic-row-wrapper",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{
				content: [{ type: "text", text: "generic result" }],
				details: {},
				isError: false,
			},
			false,
		);

		const expanded = stripAnsi(component.render(120).join("\n"));
		expect(expanded).toContain("row wrapper");
		expect(expanded).toContain("session_tool");
		expect(expanded).toContain("generic result");

		hidden = true;
		expect(component.render(120)).toEqual([]);
	});

	test("late-binds only the complete row presentation chain", () => {
		let currentRowRenderer: ToolDefinition["renderRow"];
		const lastComponents: unknown[] = [];
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition("historical_tool"),
			renderCall: (args) => new Text(`captured call:${String((args as { value: string }).value)}`, 0, 0),
			renderResult: () => new Text("captured result", 0, 0),
		};
		const component = new ToolExecutionComponent(
			"historical_tool",
			"tool-late-row",
			{ value: "original" },
			{ resolveRowRenderer: () => currentRowRenderer },
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "ignored" }], details: {}, isError: false }, false);

		expect(stripAnsi(component.render(120).join("\n"))).toContain("captured call:original");

		currentRowRenderer = (nativeRow, _theme, context) => {
			lastComponents.push(context.lastComponent);
			return {
				render: (width) => ["first row wrapper", ...nativeRow.render(width)],
				invalidate: () => nativeRow.invalidate(),
			};
		};
		const first = stripAnsi(component.render(120).join("\n"));
		expect(first).toContain("first row wrapper");
		expect(first).toContain("captured call:original");
		expect(first).toContain("captured result");
		expect(lastComponents.at(-1)).toBeUndefined();

		currentRowRenderer = (nativeRow, _theme, context) => {
			lastComponents.push(context.lastComponent);
			return {
				render: (width) => ["reloaded row wrapper", ...nativeRow.render(width)],
				invalidate: () => nativeRow.invalidate(),
			};
		};
		const reloaded = stripAnsi(component.render(120).join("\n"));
		expect(reloaded).toContain("reloaded row wrapper");
		expect(reloaded).toContain("captured call:original");
		expect(reloaded).toContain("captured result");
		expect(lastComponents.at(-1)).toBeUndefined();
	});

	test("does not share row renderer state or components across extension generations", () => {
		type Observation = {
			generation: string;
			marker: unknown;
			lastComponent: unknown;
			returned: { render(width: number): string[]; invalidate(): void };
		};
		const observations: Observation[] = [];
		const baseDefinition = createBaseToolDefinition("generation_tool");
		const createGeneration = (generation: string): ToolDefinition["renderRow"] => {
			const transform: RegisteredToolTransform = {
				name: "generation_tool",
				registrationOrder: 0,
				sourceInfo: createSyntheticSourceInfo("<transform:generation-tool>", { source: "test" }),
				transform(current) {
					return {
						...current,
						renderRow(component, _theme, context) {
							const marker = context.state.generation;
							context.state.generation = generation;
							const returned = {
								render: (width: number) => [generation, ...component.render(width)],
								invalidate: () => component.invalidate(),
							};
							observations.push({
								generation,
								marker,
								lastComponent: context.lastComponent,
								returned,
							});
							return returned;
						},
					};
				},
			};
			return resolveToolDefinitions(
				[
					{
						definition: baseDefinition,
						sourceInfo: createSyntheticSourceInfo("<base:generation-tool>", { source: "test" }),
					},
				],
				[transform],
			).definitions.get("generation_tool")!.definition.renderRow;
		};

		let currentRowRenderer = createGeneration("first");
		const component = new ToolExecutionComponent(
			"generation_tool",
			"tool-generation-row",
			{},
			{ resolveRowRenderer: () => currentRowRenderer },
			baseDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.setExpanded(true);

		expect(observations[0]).toMatchObject({ generation: "first", marker: undefined, lastComponent: undefined });
		expect(observations[1]).toMatchObject({ generation: "first", marker: "first" });
		expect(observations[1].lastComponent).toBe(observations[0].returned);

		currentRowRenderer = createGeneration("second");
		expect(stripAnsi(component.render(120).join("\n"))).toContain("second");
		expect(observations.at(-1)).toMatchObject({
			generation: "second",
			marker: undefined,
			lastComponent: undefined,
		});
	});

	test("does not share base row renderer state across replacement tool generations", () => {
		const markers: unknown[] = [];
		const createGeneration = (generation: string): ToolDefinition => {
			const definition: ToolDefinition = {
				...createBaseToolDefinition("replacement_tool"),
				renderRow(component, _theme, context) {
					markers.push(context.state.generation);
					context.state.generation = generation;
					return {
						render: (width) => [generation, ...component.render(width)],
						invalidate: () => component.invalidate(),
					};
				},
			};
			return resolveToolDefinitions(
				[
					{
						definition,
						sourceInfo: createSyntheticSourceInfo("<base:replacement-tool>", { source: "test" }),
					},
				],
				[],
			).definitions.get("replacement_tool")!.definition;
		};

		let currentDefinition = createGeneration("first");
		const component = new ToolExecutionComponent(
			"replacement_tool",
			"tool-replacement-row",
			{},
			{ resolveRowRenderer: () => currentDefinition.renderRow },
			currentDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.setExpanded(true);
		expect(markers[0]).toBeUndefined();
		expect(markers[1]).toBe("first");

		currentDefinition = createGeneration("second");
		expect(stripAnsi(component.render(120).join("\n"))).toContain("second");
		expect(markers.at(-1)).toBeUndefined();
	});

	test("lets a self renderer own its leading spacing", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderShell: "self",
			renderSpacing: "self",
			renderCall: () => new Text("custom call", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-self-spacing",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);

		expect(component.render(120).map((line) => stripAnsi(line).trimEnd())).toEqual(["custom call"]);
	});

	test("inherits fallback spacing ownership with fallback renderers", () => {
		const fallback: ToolDefinition = {
			...createBaseToolDefinition("shared"),
			renderShell: "self",
			renderSpacing: "self",
			renderCall: () => new Text("fallback call", 0, 0),
		};
		const inherited = inheritToolRenderers(createBaseToolDefinition("shared"), fallback);

		expect(inherited.renderShell).toBe("self");
		expect(inherited.renderSpacing).toBe("self");
		expect(inherited.renderCall).toBe(fallback.renderCall);
	});

	test("uses built-in rendering for built-in overrides without custom renderers", () => {
		const overrideDefinition: ToolDefinition = {
			...createBaseToolDefinition("edit"),
		};

		const component = new ToolExecutionComponent(
			"edit",
			"tool-2",
			{ path: "README.md", oldText: "before", newText: "after" },
			{},
			withBuiltInRenderers("edit", overrideDefinition),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [], details: { diff: "+1 after", firstChangedLine: 1 }, isError: false });
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("edit");
		expect(rendered).toContain("README.md");
		expect(rendered).not.toContain(":1");
	});

	test("preserves legacy file_path rendering compatibility for built-in tools", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-3",
			{ file_path: "README.md" },
			{},
			undefined,
			createFakeTui(),
			process.cwd(),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("read");
		expect(rendered).toContain("README.md");
	});

	test("bash execute emits an initial empty partial update before output arrives", async () => {
		const updates: Array<{ content: Array<{ type: string; text?: string }>; details?: unknown }> = [];
		const operations: BashOperations = {
			exec: async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				return { exitCode: 0 };
			},
		};
		const tool = createBashToolDefinition(process.cwd(), { operations, exposeSessionEnvironment: false });
		const promise = tool.execute(
			"tool-bash-1",
			{ command: "sleep 10" },
			undefined,
			(update) => updates.push(update as { content: Array<{ type: string; text?: string }>; details?: unknown }),
			{} as never,
		);
		expect(updates).toEqual([{ content: [], details: undefined }]);
		await promise;
	});

	test("bash renderer does not duplicate final full output truncation details", async () => {
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let i = 1; i <= 4000; i++) {
					onData(Buffer.from(`line-${String(i).padStart(4, "0")}\n`));
				}
				return { exitCode: 0 };
			},
		};
		const tool = createBashToolDefinition(process.cwd(), { operations, exposeSessionEnvironment: false });
		const result = await tool.execute(
			"tool-bash-1b",
			{ command: "generate output" },
			undefined,
			undefined,
			{} as never,
		);
		const component = new ToolExecutionComponent(
			"bash",
			"tool-bash-1b",
			{ command: "generate output" },
			{},
			tool,
			createFakeTui(),
			process.cwd(),
		);
		component.setExpanded(true);
		component.updateResult({ ...result, isError: false }, false);

		const rendered = stripAnsi(component.render(200).join("\n"));
		expect(rendered.match(/Full output:/g)?.length ?? 0).toBe(1);
		expect(rendered).toMatch(/line-4000[^\n]*\n[^\S\n]*\n \[Full output:/);
		expect(rendered).not.toMatch(/line-4000[^\n]*\n[^\S\n]*\n[^\S\n]*\n \[Full output:/);
		expect(rendered).toContain("Truncated: showing 2000 of 4000 lines");
		expect(rendered).not.toContain("[Showing lines 2001-4000 of 4000. Full output:");
	});

	// Issue #9628: keep short durations precise and make long shell durations readable.
	test.each([
		{ ms: 0, formatted: "0.0s" },
		{ ms: 4_200, formatted: "4.2s" },
		{ ms: 59_900, formatted: "59.9s" },
		{ ms: 59_999, formatted: "60.0s" },
		{ ms: 60_000, formatted: "1m 0s" },
		{ ms: 90_900, formatted: "1m 30s" },
		{ ms: 1_592_200, formatted: "26m 32s" },
		{ ms: 3_599_999, formatted: "59m 59s" },
		{ ms: 3_600_000, formatted: "1h 0m 0s" },
		{ ms: 7_384_900, formatted: "2h 3m 4s" },
	])("bash renderer formats $ms ms as $formatted while running and after completion", ({ ms, formatted }) => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const component = new ToolExecutionComponent(
			"bash",
			"tool-bash-duration",
			{ command: "long-running-command" },
			{},
			createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false }),
			createFakeTui(),
			process.cwd(),
		);
		component.markExecutionStarted();
		component.updateResult({ content: [], isError: false }, true);

		vi.advanceTimersByTime(ms);
		component.invalidate();
		const running = stripAnsi(component.render(120).join("\n"));

		component.updateResult({ content: [], isError: false }, false);
		const completed = stripAnsi(component.render(120).join("\n"));

		vi.advanceTimersByTime(1_000);
		component.invalidate();
		expect(stripAnsi(component.render(120).join("\n"))).toBe(completed);
		expect(running).toContain(`Elapsed ${formatted}`);
		expect(completed).toContain(`Took ${formatted}`);
	});

	// #10549
	test("bash renderer shows a result's recorded duration, also for a result restored without a live start", () => {
		const render = (live: boolean): string => {
			vi.useFakeTimers();
			vi.setSystemTime(0);
			const component = new ToolExecutionComponent(
				"bash",
				"tool-bash-recorded",
				{ command: "sleep 4" },
				{},
				createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false }),
				createFakeTui(),
				process.cwd(),
			);
			if (live) {
				component.markExecutionStarted();
				component.updateResult({ content: [], isError: false }, true);
				// The wall clock jumps; the recorded duration does not.
				vi.advanceTimersByTime(3_600_000);
			}
			component.updateResult({ content: [], isError: false, durationMs: 4_200 }, false);
			return stripAnsi(component.render(120).join("\n"));
		};
		expect(render(true)).toContain("Took 4.2s");
		expect(render(false)).toContain("Took 4.2s");
	});

	test("does not duplicate built-in headers when passed the active built-in definition", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-4",
			{ path: "README.md" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered.match(/\bread\b/g)?.length ?? 0).toBe(1);
	});

	// Issue #9996: strict tool schemas make models send null for omitted optional fields.
	test("renders read calls with null offset and limit as full-file reads", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-read-null-range",
			{ path: "src/example.ts", offset: null, limit: null },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("read src/example.ts");
		expect(rendered).not.toContain("src/example.ts:");
	});

	test("inherits missing built-in result renderer slot from the built-in tool", () => {
		const overrideDefinition: ToolDefinition = {
			...createBaseToolDefinition("read"),
			renderCall: () => new Text("override call", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"read",
			"tool-4b",
			{ path: "notes.txt" },
			{},
			withBuiltInRenderers("read", overrideDefinition),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		component.setExpanded(true);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("override call");
		expect(rendered).toContain("hello");
	});

	test("inherits missing built-in call renderer slot from the built-in tool", () => {
		const overrideDefinition: ToolDefinition = {
			...createBaseToolDefinition("read"),
			renderResult: () => new Text("override result", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"read",
			"tool-4c",
			{ path: "README.md" },
			{},
			withBuiltInRenderers("read", overrideDefinition),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("read");
		expect(rendered).toContain("README.md");
		expect(rendered).toContain("override result");
	});

	test("uses custom renderers for built-in overrides that reuse built-in definition parameters", () => {
		const builtInDefinition = createReadToolDefinition(process.cwd());
		const component = new ToolExecutionComponent(
			"read",
			"tool-4d",
			{ path: "README.md" },
			{},
			{
				...builtInDefinition,
				renderCall: () => new Text("override call", 0, 0),
				renderResult: () => new Text("override result", 0, 0),
			},
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("override call");
		expect(rendered).toContain("override result");
		expect(rendered).not.toContain("read README.md");
	});

	test("uses custom renderers for built-in overrides that reuse wrapped built-in tool parameters", () => {
		const builtInTool = createReadTool(process.cwd());
		const component = new ToolExecutionComponent(
			"read",
			"tool-4e",
			{ path: "README.md" },
			{},
			{
				...createBaseToolDefinition("read"),
				parameters: builtInTool.parameters,
				renderCall: () => new Text("wrapped override call", 0, 0),
				renderResult: () => new Text("wrapped override result", 0, 0),
			},
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("wrapped override call");
		expect(rendered).toContain("wrapped override result");
	});

	test("lets transforms delegate to renderer slots inherited by replacement tools", () => {
		const builtIn = createReadToolDefinition(process.cwd());
		const replacement: ToolDefinition = {
			...createBaseToolDefinition("read"),
			parameters: builtIn.parameters,
		};
		const transform: RegisteredToolTransform = {
			name: "read",
			registrationOrder: 0,
			sourceInfo: createSyntheticSourceInfo("<transform:read-renderer>", { source: "test" }),
			transform(current) {
				const renderCall = current.renderCall!;
				return {
					...current,
					renderCall(args, currentTheme, context) {
						const inner = renderCall(args, currentTheme, context);
						return new Text(`wrapped: ${inner.render(120).join(" ")}`, 0, 0);
					},
				};
			},
		};
		const definition = resolveToolDefinitions(
			[
				{
					definition: builtIn,
					sourceInfo: createSyntheticSourceInfo("<builtin:read>", { source: "builtin" }),
				},
				{
					definition: replacement,
					sourceInfo: createSyntheticSourceInfo("<extension:read>", { source: "test" }),
				},
			],
			[transform],
			{ rendererFallbacks: new Map([["read", builtIn]]) },
		).definitions.get("read")!.definition;

		const component = new ToolExecutionComponent(
			"read",
			"tool-inherited-renderer",
			{ path: "README.md" },
			{},
			definition,
			createFakeTui(),
			process.cwd(),
		);

		expect(stripAnsi(component.render(120).join("\n"))).toContain("wrapped:");
	});

	test("shares renderer state across custom call and result slots", () => {
		type RenderState = { token?: string };
		const toolDefinition: ToolDefinition<any, unknown, RenderState> = {
			...createBaseToolDefinition(),
			renderCall: (_args, _theme, context) => {
				context.state.token ??= "shared-token";
				return new Text(`custom call ${context.state.token}`, 0, 0);
			},
			renderResult: (_result, _options, _theme, context) => {
				return new Text(`custom result ${context.state.token}`, 0, 0);
			},
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-5",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "done" }], details: {}, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("custom call shared-token");
		expect(rendered).toContain("custom result shared-token");
	});

	test("isolates renderer state and last components across composed layers", () => {
		type RenderObservation = {
			state: object;
			lastComponent: unknown;
			returned: Text;
		};
		const baseCalls: RenderObservation[] = [];
		const baseResults: RenderObservation[] = [];
		const outerCalls: RenderObservation[] = [];
		const outerResults: RenderObservation[] = [];
		const observedDetails: unknown[] = [];
		const observedContent: unknown[] = [];

		const baseDefinition: ToolDefinition = {
			...createBaseToolDefinition("layered_tool"),
			renderCall: (_args, _theme, context) => {
				const state = context.state as { calls?: number };
				state.calls = (state.calls ?? 0) + 1;
				const returned = new Text(`base call ${state.calls}`, 0, 0);
				baseCalls.push({ state, lastComponent: context.lastComponent, returned });
				return returned;
			},
			renderResult: (result, _options, _theme, context) => {
				const state = context.state as { results?: number };
				state.results = (state.results ?? 0) + 1;
				observedDetails.push(result.details);
				observedContent.push(result.content);
				const returned = new Text(`base result ${state.results}`, 0, 0);
				baseResults.push({ state, lastComponent: context.lastComponent, returned });
				return returned;
			},
		};
		const transform: RegisteredToolTransform = {
			name: "layered_tool",
			registrationOrder: 0,
			sourceInfo: createSyntheticSourceInfo("<transform:layered>", { source: "test" }),
			transform(current) {
				const renderCall = current.renderCall!;
				const renderResult = current.renderResult!;
				return {
					...current,
					renderCall(args, currentTheme, context) {
						const inner = renderCall(args, currentTheme, context);
						const state = context.state as { calls?: number };
						state.calls = (state.calls ?? 0) + 1;
						const returned = new Text(`outer call ${state.calls}: ${inner.render(120).join(" ")}`, 0, 0);
						outerCalls.push({ state, lastComponent: context.lastComponent, returned });
						return returned;
					},
					renderResult(result, options, currentTheme, context) {
						const inner = renderResult(result, options, currentTheme, context);
						const state = context.state as { results?: number };
						state.results = (state.results ?? 0) + 1;
						const returned = new Text(`outer result ${state.results}: ${inner.render(120).join(" ")}`, 0, 0);
						outerResults.push({ state, lastComponent: context.lastComponent, returned });
						return returned;
					},
				};
			},
		};
		const definition = resolveToolDefinitions(
			[
				{
					definition: baseDefinition,
					sourceInfo: createSyntheticSourceInfo("<base:layered>", { source: "test" }),
				},
			],
			[transform],
		).definitions.get("layered_tool")!.definition;
		const component = new ToolExecutionComponent(
			"layered_tool",
			"tool-layered",
			{},
			{},
			definition,
			createFakeTui(),
			process.cwd(),
		);
		const details = { truncation: { truncated: true, totalLines: 20 } };
		const content = [
			{ type: "text", text: "partial output" },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
		];

		component.updateResult({ content, details, isError: false }, false);
		component.setExpanded(true);

		expect(baseCalls.length).toBeGreaterThanOrEqual(2);
		expect(outerCalls).toHaveLength(baseCalls.length);
		expect(baseResults).toHaveLength(2);
		expect(outerResults).toHaveLength(2);
		expect(new Set(baseCalls.map((item) => item.state)).size).toBe(1);
		expect(new Set(outerCalls.map((item) => item.state)).size).toBe(1);
		expect(baseCalls[0].state).toBe(baseResults[0].state);
		expect(outerCalls[0].state).toBe(outerResults[0].state);
		expect(baseCalls[0].state).not.toBe(outerCalls[0].state);
		expect(baseCalls[1].lastComponent).toBe(baseCalls[0].returned);
		expect(outerCalls[1].lastComponent).toBe(outerCalls[0].returned);
		expect(baseResults[1].lastComponent).toBe(baseResults[0].returned);
		expect(outerResults[1].lastComponent).toBe(outerResults[0].returned);
		expect(observedDetails).toEqual([details, details]);
		expect(observedContent).toEqual([content, content]);
	});

	test("exposes args in render result context", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderCall: () => new Text("call", 0, 0),
			renderResult: (_result, _options, _theme, context) =>
				new Text(`arg:${String((context.args as { foo: string }).foo)}`, 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-5b",
			{ foo: "bar" },
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "done" }], details: {}, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("arg:bar");
	});

	test("shows arguments in the fallback call header", () => {
		const longValue = "x".repeat(200);
		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-args",
			{ query: "pi", long: longValue, text: "line one\nline two" },
			{},
			createBaseToolDefinition(),
			createFakeTui(),
			process.cwd(),
		);

		const collapsed = stripAnsi(component.render(300).join("\n"));
		expect(collapsed).toContain('custom_tool query="pi" long="xxx');
		expect(collapsed).toContain("...");
		expect(collapsed).not.toContain(longValue);

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(300).join("\n"));
		expect(expanded).toContain("  query: pi");
		expect(expanded).toContain(longValue);
		const expandedLines = expanded.split("\n").map((line) => line.trimEnd());
		const textLine = expandedLines.findIndex((line) => line.endsWith("  text: line one"));
		expect(textLine).toBeGreaterThan(-1);
		expect(expandedLines[textLine + 1]).toMatch(/^\s+ {4}line two$/);
	});

	test("collapses fallback results until expanded", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-6",
			{ foo: "bar" },
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		const output = Array.from({ length: 15 }, (_, index) => `line-${index + 1}`).join("\n");
		component.updateResult({ content: [{ type: "text", text: output }], details: {}, isError: false }, false);

		const collapsed = stripAnsi(component.render(120).join("\n"));
		expect(collapsed).toContain("custom_tool");
		expect(collapsed).toContain("line-10");
		expect(collapsed).not.toContain("line-11");
		expect(collapsed).toContain("5 more lines");
		expect(collapsed).toContain("to expand");

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(120).join("\n"));
		expect(expanded).toContain("line-15");
		expect(expanded).not.toContain("more lines");
	});

	test("trims trailing blank display lines from write previews", () => {
		const component = new ToolExecutionComponent(
			"write",
			"tool-7",
			{ path: "README.md", content: "one\ntwo\n" },
			{},
			createWriteToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("one");
		expect(rendered).toContain("two");
		expect(rendered).not.toContain("two\n\n");
	});

	// #9265: every argument delta re-ran the call renderer; a streamed `write` re-highlighted its whole content each time.
	test("renders streamed partial arguments once per frame, with the latest arguments", () => {
		const write = createWriteToolDefinition(process.cwd());
		let renderCalls = 0;
		const counted: typeof write = {
			...write,
			renderCall: (...args) => {
				renderCalls++;
				return write.renderCall!(...args);
			},
		};
		let renderRequests = 0;
		const tui = { requestRender: () => renderRequests++ } as unknown as TUI;
		const component = new ToolExecutionComponent("write", "tool-9", {}, {}, counted, tui, ".");
		const lines = Array.from({ length: 200 }, (_, index) => `const line${index} = ${index};`);
		const callsBefore = renderCalls;
		let content = "";
		for (const line of lines) {
			content += `${line}\n`;
			component.updateArgs({ path: "src/file.ts", content });
		}
		expect(renderCalls).toBe(callsBefore);
		expect(renderRequests).toBeGreaterThan(0);

		const streamed = stripAnsi(component.render(120).join("\n"));
		expect(renderCalls - callsBefore).toBe(1);
		// The same preview as rendering the final arguments directly.
		const direct = new ToolExecutionComponent(
			"write",
			"tool-10",
			{ path: "src/file.ts", content },
			{},
			write,
			tui,
			".",
		);
		expect(streamed).toBe(stripAnsi(direct.render(120).join("\n")));

		// More deltas before the next frame: one more renderer run, which shows them all.
		component.updateArgs({ path: "src/file.ts", content: `${content}const tail = 1;\n` });
		const final = { path: "src/file.ts", content: `${content}const tail = 2;\n` };
		component.updateArgs(final);
		const next = stripAnsi(component.render(120).join("\n"));
		expect(renderCalls - callsBefore).toBe(2);
		expect(next).toContain("201 total");
		expect(next).toBe(
			stripAnsi(new ToolExecutionComponent("write", "t", final, {}, write, tui, ".").render(120).join("\n")),
		);
		// Rendering again without new arguments does not run the renderer.
		component.render(120);
		expect(renderCalls - callsBefore).toBe(2);
	});

	test("trims trailing blank display lines from read results", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-8",
			{ path: "notes.txt" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "text", text: "one\ntwo\n" }], details: undefined, isError: false },
			false,
		);
		component.setExpanded(true);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("one");
		expect(rendered).toContain("two");
		expect(rendered).not.toContain("two\n\n");
	});

	test("does not syntax-highlight read errors based on the requested file path", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-read-error-highlighting",
			{ path: "config.exs", offset: 120, limit: 130 },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const error = "Offset 120 is beyond end of file (96 lines total)";
		component.updateResult({ content: [{ type: "text", text: error }], details: undefined, isError: true }, false);

		const rendered = component.render(120).join("\n");
		expect(stripAnsi(rendered)).toContain(error);
		expect(rendered).toContain(theme.fg("toolOutput", error));
	});

	test("expands a collapsed tool result when clicked", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-click-expand",
			{ path: "notes.txt" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "text", text: "hidden content" }], details: undefined, isError: false },
			false,
		);
		const width = 120;
		const lines = component.render(width);
		const resultRow = lines.findIndex((line) => stripAnsi(line).includes("notes.txt"));
		expect(resultRow).toBeGreaterThanOrEqual(0);
		const event = leftClick(resultRow, lines.length, width);
		expect(component.handleMouse(event)?.handled).toBe(true);
		expect(stripAnsi(component.render(width).join("\n"))).toContain("hidden content");
	});

	for (const renderShell of ["default", "self"] as const) {
		for (const renderSpacing of ["default", "self"] as const) {
			test(`routes clicks through the displayed row wrapper (${renderShell} shell, ${renderSpacing} spacing)`, () => {
				const definition: ToolDefinition = {
					...createBaseToolDefinition(),
					renderShell,
					renderSpacing,
					renderCall: () => new Text("click target", 0, 0),
					renderResult: (_result, options) =>
						new Text(options.expanded ? "expanded result" : "folded result", 0, 0),
					renderRow: (nativeRow) => {
						const wrapper = new Container();
						wrapper.addChild(new Text("row header", 0, 0));
						wrapper.addChild(nativeRow);
						return wrapper;
					},
				};
				const component = new ToolExecutionComponent(
					"custom_tool",
					"mouse-wrapped",
					{},
					{},
					definition,
					createFakeTui(),
					process.cwd(),
				);
				component.updateResult({ content: [], isError: false }, false);
				const lines = component.render(120);
				expect(component.handleMouse(leftClick(0, lines.length))).toBeUndefined();
				const y = lines.findIndex((line) => stripAnsi(line).includes("click target"));
				expect(y).toBeGreaterThan(0);
				expect(component.handleMouse(leftClick(y, lines.length))?.handled).toBe(true);
				expect(stripAnsi(component.render(120).join("\n"))).toContain("expanded result");
			});
		}
	}

	test("does not click through a replacement row without mouse handling", () => {
		let replaced = true;
		const definition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderShell: "self",
			renderSpacing: "self",
			renderCall: () => new Text("native target", 0, 0),
			renderResult: (_result, options) => new Text(options.expanded ? "expanded result" : "folded result", 0, 0),
		};
		const component = new ToolExecutionComponent(
			"custom_tool",
			"mouse-replaced",
			{},
			{
				resolveRowRenderer: () => (replaced ? () => new Text("collapsed row", 0, 0) : undefined),
			},
			definition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [], isError: false }, false);
		const lines = component.render(120);
		expect(stripAnsi(lines.join("\n"))).toContain("collapsed row");
		expect(component.handleMouse(leftClick(0, lines.length))).toBeUndefined();
		replaced = false;
		const restored = stripAnsi(component.render(120).join("\n"));
		expect(restored).toContain("folded result");
		expect(restored).not.toContain("expanded result");
	});

	test("collapses ordinary read results until expanded", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-ordinary-read-collapsed",
			{ path: "notes.txt" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "text", text: "hidden content" }], details: undefined, isError: false },
			false,
		);

		const collapsed = stripAnsi(component.render(120).join("\n"));
		expect(collapsed).toContain("read");
		expect(collapsed).toContain("notes.txt");
		expect(collapsed).not.toContain("hidden content");

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(120).join("\n"));
		expect(expanded).toContain("hidden content");
	});

	for (const scenario of [
		{
			title: "SKILL.md",
			path: join(process.cwd(), "attio", "SKILL.md"),
			content: "---\nname: attio\ndescription: CRM helper\n---\n\n# Hidden skill instructions",
			compact: "[skill] attio",
			hidden: "Hidden skill instructions",
			absent: "read skill attio",
		},
		{
			title: "AGENTS.md",
			path: join(process.cwd(), ".pi", "AGENTS.md"),
			content: "Hidden resource instructions",
			compact: "read resource .pi/AGENTS.md",
			hidden: "Hidden resource instructions",
			absent: undefined,
		},
		{
			title: "AGENTS.override.md",
			path: join(process.cwd(), ".pi", "AGENTS.override.md"),
			content: "Hidden override instructions",
			compact: "read resource .pi/AGENTS.override.md",
			hidden: "Hidden override instructions",
			absent: undefined,
		},
		{
			title: "outside AGENTS.md",
			path: resolve(process.cwd(), "..", "AGENTS.md"),
			content: "Hidden outside resource instructions",
			compact: `read resource ${resolve(process.cwd(), "..", "AGENTS.md").replace(/\\/g, "/")}`,
			hidden: "Hidden outside resource instructions",
			absent: undefined,
		},
		{
			title: "Pi documentation",
			path: getReadmePath(),
			content: "Hidden docs content",
			compact: "read docs README.md",
			hidden: "Hidden docs content",
			absent: undefined,
		},
	] as const) {
		test(`renders ${scenario.title} read results compactly until expanded`, () => {
			const component = new ToolExecutionComponent(
				"read",
				`tool-compact-${scenario.title}`,
				{ path: scenario.path },
				{},
				createReadToolDefinition(process.cwd()),
				createFakeTui(),
				process.cwd(),
			);
			component.updateResult(
				{ content: [{ type: "text", text: scenario.content }], details: undefined, isError: false },
				false,
			);

			const collapsed = stripAnsi(component.render(120).join("\n"));
			expect(collapsed).toContain(scenario.compact);
			expect(collapsed).not.toContain(scenario.hidden);
			if (scenario.absent) {
				expect(collapsed).not.toContain(scenario.absent);
			}

			component.setExpanded(true);
			const expanded = stripAnsi(component.render(120).join("\n"));
			expect(expanded).toContain(scenario.hidden);
		});
	}

	for (const scenario of [
		{ title: "SKILL.md", path: join(process.cwd(), "attio", "SKILL.md"), compact: "[skill] attio:120-329" },
		{ title: "Pi documentation", path: getReadmePath(), compact: "read docs README.md:120-329" },
	] as const) {
		test(`shows the read line range in compact ${scenario.title} reads before the expand hint`, () => {
			const component = new ToolExecutionComponent(
				"read",
				`tool-compact-range-${scenario.title}`,
				{ path: scenario.path, offset: 120, limit: 210 },
				{},
				createReadToolDefinition(process.cwd()),
				createFakeTui(),
				process.cwd(),
			);

			const collapsed = stripAnsi(component.render(120).join("\n"));
			expect(collapsed).toContain(scenario.compact);
			expect(collapsed.indexOf(":120-329")).toBeLessThan(collapsed.indexOf("to expand"));
		});
	}
});
