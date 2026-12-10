import type { UserMessage } from "@earendil-works/pi-ai";
import { Container, Text } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const BG_RESET = "\x1b[49m";

describe("UserMessageComponent", () => {
	test("keeps user message height stable while moving closing OSC markers off line end", () => {
		initTheme("dark");

		const component = new UserMessageComponent("hello");
		const lines = component.render(20);

		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[0].endsWith(BG_RESET)).toBe(true);
		expect(lines[0]).not.toContain(OSC133_ZONE_END);
		expect(lines[1]).toContain("hello");
		expect(lines[2].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
		expect(lines[2].endsWith(BG_RESET)).toBe(true);
	});

	// #9549: container output is reused across frames, so markers must not be added to it in place.
	test("adds OSC 133 zone markers once across repeated renders", () => {
		initTheme("dark");

		const component = new UserMessageComponent("hello");
		const first = component.render(20);
		const second = component.render(20);

		expect(second).toBe(first);
		expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
		expect(second[2]!.split(OSC133_ZONE_END)).toHaveLength(2);
	});

	test("chains Markdown transformers with user message context", () => {
		initTheme("dark");
		const calls: string[] = [];
		const component = new UserMessageComponent("The input is $x^2$.", undefined, 1, [
			(markdown, context) => {
				calls.push("formula");
				expect(context).toEqual({ messageType: "user", isStreaming: false, availableWidth: 78 });
				return markdown.replace("$x^2$", "x²");
			},
			(markdown) => {
				calls.push("suffix");
				return `${markdown} Done.`;
			},
		]);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("The input is x². Done.");
		expect(calls).toEqual(["formula", "suffix"]);
	});

	test("reapplies Markdown transformers when invalidated", () => {
		initTheme("dark");
		let suffix = "before";
		const component = new UserMessageComponent("Message", undefined, 1, [(markdown) => `${markdown} ${suffix}`]);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("Message before");

		suffix = "after";
		component.invalidate();

		expect(stripAnsi(component.render(80).join("\n"))).toContain("Message after");
	});

	test("passes the complete message and current session context to renderer transforms", () => {
		initTheme("dark");
		const message: UserMessage = {
			role: "user",
			content: "hello",
			timestamp: 123,
		};
		const calls: Array<{
			message: UserMessage;
			entryId?: string;
			segmentNumber?: number;
			segmentKind?: "user" | "agent";
			inputKind?: "normal" | "steer" | "follow-up";
			expanded: boolean;
			outputPad: number;
			isStreaming: boolean;
		}> = [];
		let compositions = 0;
		const component = new UserMessageComponent(
			"hello",
			undefined,
			2,
			[],
			[
				(current) => {
					compositions++;
					return (currentMessage, options, theme) => {
						calls.push({ message: currentMessage, ...options });
						const fallback = current(currentMessage, { ...options, outputPad: 0 }, theme);
						const content = new Container();
						content.addChild(new Text("metadata", 0, 0));
						content.addChild(fallback.component);
						return { component: content, renderShell: "self" };
					};
				},
			],
			message,
			{ entryId: "user-entry", segmentNumber: 1, segmentKind: "user", inputKind: "normal" },
		);

		component.setExpanded(true);
		component.setRenderContext({
			entryId: "updated-user-entry",
			segmentNumber: 3,
			segmentKind: "agent",
			inputKind: "steer",
		});
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("metadata");
		expect(rendered).toContain("hello");
		expect(compositions).toBe(1);
		expect(calls).toMatchObject([
			{
				message,
				entryId: "user-entry",
				segmentNumber: 1,
				segmentKind: "user",
				inputKind: "normal",
				expanded: false,
				outputPad: 2,
				isStreaming: false,
			},
			{
				message,
				entryId: "user-entry",
				segmentNumber: 1,
				segmentKind: "user",
				inputKind: "normal",
				expanded: true,
				outputPad: 2,
				isStreaming: false,
			},
			{
				message,
				entryId: "updated-user-entry",
				segmentNumber: 3,
				segmentKind: "agent",
				inputKind: "steer",
				expanded: true,
				outputPad: 2,
				isStreaming: false,
			},
		]);
	});

	test("passes persisted entry identity in transformer context; live leaves it undefined", () => {
		initTheme("dark");
		const captured: Array<{ messageId?: string; timestamp?: string }> = [];
		const capture = (markdown: string, context: { messageId?: string; timestamp?: string }) => {
			captured.push({ messageId: context.messageId, timestamp: context.timestamp });
			return markdown;
		};
		new UserMessageComponent(
			"restored",
			undefined,
			1,
			[capture],
			[],
			undefined,
			{ entryId: "entry-abc" },
			undefined,
			undefined,
			"2025-01-15T10:30:00.000Z",
		).render(80);
		new UserMessageComponent("live", undefined, 1, [capture]).render(80);
		expect(captured).toEqual([
			{ messageId: "entry-abc", timestamp: "2025-01-15T10:30:00.000Z" },
			{ messageId: undefined, timestamp: undefined },
		]);
	});
});
