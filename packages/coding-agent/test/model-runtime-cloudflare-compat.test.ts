import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { complete, type Model, resetApiProviders } from "@earendil-works/pi-ai/compat";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

interface CapturedRequest {
	url: string;
	headers: Headers;
}

const cloudflareCompletionsModel: Model<"openai-completions"> = {
	id: "workers-ai/test-completions",
	name: "Cloudflare completions test model",
	api: "openai-completions",
	provider: "cloudflare-ai-gateway",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/compat",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
};

function createCapturingFetch(): { fetch: typeof globalThis.fetch; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push({ url: request.url, headers: request.headers });
		const chunk = {
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 0,
			model: "test",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	return { fetch, requests };
}

async function createCloudflareRuntime(): Promise<{ modelRuntime: ModelRuntime; modelRegistry: ModelRegistry }> {
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify("cloudflare-ai-gateway", async () => ({
		type: "api_key",
		key: "test-token",
		env: {
			CLOUDFLARE_ACCOUNT_ID: "test-account",
			CLOUDFLARE_GATEWAY_ID: "test-gateway",
		},
	}));
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
	modelRuntime.registerNativeProvider({
		...cloudflareAIGatewayProvider(),
		getModels: () => [cloudflareCompletionsModel],
	});
	return { modelRuntime, modelRegistry: new ModelRegistry(modelRuntime) };
}

const CLOUDFLARE_COMPAT_URL = "https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat/chat/completions";

describe("ModelRegistry Cloudflare compat streaming", () => {
	it("materializes the Cloudflare endpoint through ModelRuntime streaming", async () => {
		const { modelRuntime } = await createCloudflareRuntime();
		const model = modelRuntime.getModel("cloudflare-ai-gateway", cloudflareCompletionsModel.id);
		expect(model).toBeDefined();

		resetApiProviders();
		const { fetch, requests } = createCapturingFetch();
		const result = await modelRuntime.completeSimple(model!, { messages: [] }, { fetch });

		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe(CLOUDFLARE_COMPAT_URL);
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
	});

	it("materializes the Cloudflare endpoint after extension-style auth resolution", async () => {
		const { modelRegistry } = await createCloudflareRuntime();
		const model = modelRegistry.find("cloudflare-ai-gateway", cloudflareCompletionsModel.id);
		expect(model).toBeDefined();

		resetApiProviders();
		const auth = await modelRegistry.getApiKeyAndHeaders(model!);
		expect(auth.ok).toBe(true);
		if (!auth.ok) throw new Error(auth.error);
		expect(auth.headers).toMatchObject({
			"cf-aig-authorization": "Bearer test-token",
			Authorization: null,
			"x-api-key": null,
		});

		const { fetch, requests } = createCapturingFetch();
		const result = await complete(model!, { messages: [] }, { ...auth, fetch });

		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe(CLOUDFLARE_COMPAT_URL);
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
		expect(requests[0].headers.has("authorization")).toBe(false);
		expect(requests[0].headers.has("x-api-key")).toBe(false);
	});

	it("routes a models.json API through the base provider when its catalog is empty", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-cloudflare-composer-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"cloudflare-ai-gateway": { models: [cloudflareCompletionsModel] },
				},
			}),
		);
		try {
			const authStorage = AuthStorage.inMemory();
			await authStorage.modify("cloudflare-ai-gateway", async () => ({
				type: "api_key",
				key: "test-token",
				env: {
					CLOUDFLARE_ACCOUNT_ID: "test-account",
					CLOUDFLARE_GATEWAY_ID: "test-gateway",
				},
			}));
			const modelRuntime = await ModelRuntime.create({
				credentials: authStorage,
				modelsPath,
				allowModelNetwork: false,
			});
			modelRuntime.registerNativeProvider({
				...cloudflareAIGatewayProvider(),
				getModels: () => [],
			});
			const model = modelRuntime.getModel("cloudflare-ai-gateway", cloudflareCompletionsModel.id);
			expect(model).toBeDefined();
			expect(modelRuntime.getProvider("cloudflare-ai-gateway")?.supportsApi?.("openai-completions")).toBe(true);

			resetApiProviders();
			const { fetch, requests } = createCapturingFetch();
			const result = await modelRuntime.completeSimple(model!, { messages: [] }, { fetch });

			expect(result.stopReason).toBe("stop");
			expect(requests).toHaveLength(1);
			expect(requests[0].url).toBe(CLOUDFLARE_COMPAT_URL);
			expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
