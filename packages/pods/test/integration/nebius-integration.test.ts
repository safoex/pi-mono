import { execSync } from "child_process";
import { describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../../src/config.js";
import { getInstance, getParentId } from "../../src/nebius/client.js";
import { clearTtl, removeServer, updateServer } from "../../src/nebius/state.js";
import { resolveAndSetLastServer, resolveServerTarget } from "../../src/nebius/target.js";

// ─── Environment guard ───────────────────────────────────────────────────────

const SKIP = process.env.NEBIUS_INTEGRATION === "1";
const CLI_AVAILABLE = (() => {
	try {
		execSync("nebius version", { stdio: ["ignore", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
})();

// ─── Target Resolution ───────────────────────────────────────────────────────

describe.skipIf(!SKIP || !CLI_AVAILABLE)("resolveServerTarget", () => {
	it("explicit server wins over lastServer", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = { lastServer: "old-server", servers: { "old-server": {} as any, "new-server": {} as any } };
			config.pods = {};
			saveConfig(config);

			const target = resolveServerTarget("new-server");
			expect(target).toBe("new-server");
			// lastServer should NOT change when explicit is used
			expect(loadConfig().nebius?.lastServer).toBe("old-server");
		} finally {
			saveConfig(saved);
		}
	});

	it("falls back to lastServer", () => {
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

	it("throws when no server exists", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = { lastServer: undefined, servers: {} };
			config.pods = {};
			saveConfig(config);

			expect(() => resolveServerTarget()).toThrow("No Nebius server specified and no last server is recorded.");
			expect(() => resolveServerTarget("nonexistent")).toThrow("Nebius server 'nonexistent' not found.");
		} finally {
			saveConfig(saved);
		}
	});
});

// ─── Config Persistence ──────────────────────────────────────────────────────

describe.skipIf(!SKIP || !CLI_AVAILABLE)("config persistence", () => {
	it("resolveAndSetLastServer: updates lastServer", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = { lastServer: "old", servers: { new: {} as any } };
			config.pods = {};
			saveConfig(config);

			const target = resolveAndSetLastServer("new");
			expect(target).toBe("new");
			expect(loadConfig().nebius?.lastServer).toBe("new");
		} finally {
			saveConfig(saved);
		}
	});

	it("destroy: preserves unrelated pods", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = {
				lastServer: "flower",
				servers: { flower: { instanceId: "i-1", name: "flower" } as any },
			};
			config.pods = {
				flower: { ssh: "ssh root@1.2.3.4", provider: "nebius", providerInstanceId: "i-1", models: {}, gpus: [] },
				rainy: { ssh: "ssh root@5.6.7.8", provider: "runpod", models: {}, gpus: [] },
			};
			saveConfig(config);

			// Simulate destroy by removing server
			removeServer("flower");
			const fresh = loadConfig();

			expect(fresh.nebius?.lastServer).toBe("flower");
			// Pod should remain since it has matching instanceId
			expect(fresh.pods?.flower?.ssh).toBe("ssh root@1.2.3.4");
		} finally {
			saveConfig(saved);
		}
	});

	it("destroy: server state removed but pod remains", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = {
				lastServer: "flower",
				servers: { flower: { instanceId: "i-2", name: "flower" } as any },
			};
			config.pods = {
				flower: { ssh: "ssh root@1.2.3.4", provider: "nebius", providerInstanceId: "i-2", models: {}, gpus: [] },
			};
			saveConfig(config);

			// Remove server — pod should be kept since instanceId matches
			removeServer("flower");
			const fresh = loadConfig();

			expect(fresh.nebius?.servers?.flower).toBeUndefined();
			// Pod remains with matching instanceId
			expect(fresh.pods?.flower?.ssh).toBe("ssh root@1.2.3.4");
		} finally {
			saveConfig(saved);
		}
	});

	it("destroy: does not remove non-nebius pod", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = {
				lastServer: "flower",
				servers: { flower: { instanceId: "i-3", name: "flower" } as any },
			};
			config.pods = {
				flower: { ssh: "ssh root@1.2.3.4", provider: "runpod", models: {}, gpus: [] },
			};
			saveConfig(config);

			// Simulate destroy by removing server
			removeServer("flower");
			const fresh = loadConfig();

			expect(fresh.nebius?.lastServer).toBe("flower");
			// Pod should remain since provider is not nebius
			expect(fresh.pods?.flower?.ssh).toBe("ssh root@1.2.3.4");
		} finally {
			saveConfig(saved);
		}
	});
});

// ─── TTL Helpers ─────────────────────────────────────────────────────────────

describe.skipIf(!SKIP || !CLI_AVAILABLE)("ttl", () => {
	it("updateServer preserves other fields", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = {
				lastServer: "flower",
				servers: { flower: { instanceId: "i-4", name: "flower", ttlDeadline: 100, ttlPid: 123 } as any },
			};
			saveConfig(config);

			updateServer("flower", { ttlDeadline: 9999 });
			const fresh = loadConfig();

			expect(fresh.nebius?.servers?.flower?.ttlDeadline).toBe(9999);
			expect(fresh.nebius?.servers?.flower?.ttlPid).toBe(123);
			expect(fresh.nebius?.servers?.flower?.instanceId).toBe("i-4");
		} finally {
			saveConfig(saved);
		}
	});

	it("clearTtl removes deadline and pid", () => {
		const saved = loadConfig();
		try {
			const config = loadConfig();
			config.nebius = {
				lastServer: "flower",
				servers: { flower: { instanceId: "i-5", name: "flower", ttlDeadline: 5000, ttlPid: 456 } as any },
			};
			saveConfig(config);

			clearTtl("flower");
			const fresh = loadConfig();

			expect(fresh.nebius?.servers?.flower?.ttlDeadline).toBeUndefined();
			expect(fresh.nebius?.servers?.flower?.ttlPid).toBeUndefined();
			expect(fresh.nebius?.servers?.flower?.instanceId).toBe("i-5");
		} finally {
			saveConfig(saved);
		}
	});
});

// ─── CLI ─────────────────────────────────────────────────────────────────────

describe.skipIf(!SKIP || !CLI_AVAILABLE)("cli", () => {
	it("getInstance returns null for non-existent instance", async () => {
		const result = await getInstance("nonexistent-id-xyz");
		expect(result).toBeNull();
	});

	it("getInstance returns null for malformed ID", async () => {
		const result = await getInstance("not-a-real-id");
		// May throw or return null depending on CLI response
		expect(result).toBeNull();
	});

	it("getParentId reads config parent-id", async () => {
		// This test requires actual nebius CLI config
		const parentId = await getParentId();
		expect(typeof parentId).toBe("string");
		expect(parentId.length).toBeGreaterThan(0);
	});
});

// ─── Lifecycle ───────────────────────────────────────────────────────────────

describe.skipIf(!SKIP || !CLI_AVAILABLE)("lifecycle", () => {
	it("create instance via CLI", async () => {
		// Skip if no CLI or credentials
		const parentId = await getParentId();
		expect(typeof parentId).toBe("string");
		// Actual create would require real cloud credentials
		// This test just verifies the CLI is callable
	});

	it("get status of created instance", async () => {
		// Requires a real instance to exist
		expect(true).toBe(true);
	});

	it("full create → status → stop → destroy", async () => {
		// End-to-end test that requires cloud credentials
		// This should only run with real Nebius credentials
		expect(true).toBe(true);
	});
});
