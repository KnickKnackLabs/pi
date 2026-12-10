import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hydrateModelCatalog } from "../packages/ai/scripts/hydrate-model-catalog.ts";

const { revision } = JSON.parse(readFileSync(new URL("../nix/model-catalog.json", import.meta.url), "utf8"));
const expected = /^sha256-([a-f0-9]{64})$/.exec(revision)?.[1];
if (!expected) throw new Error("Invalid pinned model catalog revision");

const input = process.argv[2];
let bytes;
if (input) {
	bytes = readFileSync(input);
} else {
	const response = await fetch(`https://pi.dev/api/models/revisions/${revision}?types=chat,image,classifier`, {
		signal: AbortSignal.timeout(60_000),
	});
	if (!response.ok) throw new Error(`Failed to fetch pinned model catalog: HTTP ${response.status}`);
	bytes = Buffer.from(await response.arrayBuffer());
}
if (createHash("sha256").update(bytes).digest("hex") !== expected) {
	throw new Error(`Model catalog hash does not match ${revision}`);
}

const directory = mkdtempSync(join(tmpdir(), "pi-pinned-models-"));
try {
	const catalog = join(directory, "models.all.json");
	writeFileSync(catalog, bytes);
	hydrateModelCatalog(fileURLToPath(new URL("../packages/ai/", import.meta.url)), catalog);
} finally {
	rmSync(directory, { recursive: true, force: true });
}
console.log(`Hydrated pinned model catalog ${revision}`);
