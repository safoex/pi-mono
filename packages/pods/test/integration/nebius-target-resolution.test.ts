import { expect, it } from "vitest";
import { loadConfig, saveConfig } from "../../src/config.js";
import { resolveAndSetLastServer, resolveServerTarget } from "../../src/nebius/target.js";

// Integration tests for Nebius target resolution and config persistence.
// Guarded by NEBIUS_INTEGRATION env var to prevent accidental execution.

const SKIP = process.env.NEBIUS_INTEGRATION !== "1";

function testWithSkip(label: string, fn: () => void) {
	if (SKIP) {
		it.skip(label, () => {});
	} else {
		it(label, fn);
	}
}

// ─── Target Resolution ───────────────────────────────────────────────────────

testWithSkip("resolveServerTarget: explicit server wins over lastServer", () => {
	const saved = loadConfig();
	try {
		const config = loadConfig();
		config.nebius = { lastServer: "old-server", servers: { "old-server": {} as any, "new-server": {} as any } };
		config.pods = {};
		saveConfig(config);

		const target = resolveServerTarget("new-server");
		expect(target).toBe("new-server");
		// lastServer should NOT change when explicit server is used
		expect(loadConfig().nebius?.lastServer).toBe("old-server");
	} finally {
		saveConfig(saved);
	}
});

testWithSkip("resolveServerTarget: falls back to lastServer when no explicit", () => {
	const saved = loadConfig();
	try {
		const config = loadConfig();
		config.nebius = { lastServer: "fallback-server", servers: { "fallback-server": {} as any } };
		config.pods = {};
		saveConfig(config);

		const target = resolveServerTarget();
		expect(target).toBe("fallback-server");
	} finally {
		saveConfig(saved);
	}
});

testWithSkip("resolveServerTarget: throws when server not found", () => {
	const saved = loadConfig();
	try {
		const config = loadConfig();
		config.nebius = { lastServer: undefined, servers: {} };
		config.pods = {};
		saveConfig(config);

		expect(() => resolveServerTarget()).toThrow("No Nebius server specified and no last server is recorded.");
		expect(() => resolveServerTarget("missing")).toThrow("Nebius server 'missing' not found.");
	} finally {
		saveConfig(saved);
	}
});

testWithSkip("resolveAndSetLastServer: promotes target to lastServer", () => {
	const saved = loadConfig();
	try {
		const config = loadConfig();
		config.nebius = { lastServer: "old", servers: { target: {} as any } };
		config.pods = {};
		saveConfig(config);

		const target = resolveAndSetLastServer("target");
		expect(target).toBe("target");
		expect(loadConfig().nebius?.lastServer).toBe("target");
	} finally {
		saveConfig(saved);
	}
});

testWithSkip("resolveServerTarget: falls back to most recent server in map", () => {
	const saved = loadConfig();
	try {
		const config = loadConfig();
		config.nebius = { lastServer: undefined, servers: { alpha: {} as any, beta: {} as any } };
		config.pods = {};
		saveConfig(config);

		// When lastServer is unset and no explicit, uses the most recent server in the map
		const target = resolveServerTarget();
		expect(target).toBe("beta");
	} finally {
		saveConfig(saved);
	}
});
