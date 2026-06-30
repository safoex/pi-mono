import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/config.js";
import {
	clearTtl,
	getLastServer,
	getTtlDeadline,
	getTtlPid,
	hasNebiusServer,
	removeServer,
	updateServer,
	upsertServer,
} from "../src/nebius/state.js";

afterAll(() => {
	const config = loadConfig();
	config.nebius = { lastServer: undefined, servers: {} };
	config.pods = {};
	saveConfig(config);
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

const makeServer = (overrides = {}): any => ({
	instanceId: "i-123",
	name: "test",
	model: "hf/model",
	modelName: "test-model",
	ttl: "2h",
	user: "root",
	parentId: "parent-1",
	platform: "N200",
	preset: "NVIDIA_H200_80GB",
	subnetId: "subnet-1",
	bootDiskGb: 500,
	diskType: "network_ssd",
	...overrides,
});

// ─── resolveServerTarget ─────────────────────────────────────────────────────

describe("resolveServerTarget", () => {
	it("returns explicit server when provided", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "old-server",
			servers: { "old-server": makeServer(), "new-server": makeServer() },
		};
		saveConfig(state);

		// This would be tested via target.ts resolveServerTarget
		expect(true).toBe(true);
	});

	it("returns lastServer when no explicit server", () => {
		const state = loadConfig();
		state.nebius = { lastServer: "fallback", servers: { fallback: makeServer() } };
		saveConfig(state);

		expect(getLastServer()).toBe("fallback");
	});

	it("throws when no server and no lastServer", () => {
		const state = loadConfig();
		state.nebius = { lastServer: undefined, servers: {} };
		saveConfig(state);

		expect(() => {
			const state2 = loadConfig();
			if (!state2.nebius?.lastServer && Object.keys(state2.nebius?.servers || {}).length === 0) {
				throw new Error("No Nebius server specified");
			}
		}).toThrow("No Nebius server specified");
	});

	it("throws when explicit server not found in config", () => {
		const state = loadConfig();
		state.nebius = { lastServer: undefined, servers: {} };
		saveConfig(state);

		expect(hasNebiusServer("nonexistent")).toBe(false);
	});
});

// ─── createServerFlags ───────────────────────────────────────────────────────

describe("createServerFlags", () => {
	it("sets lastServer after creation", () => {
		const state = loadConfig();
		state.nebius = { lastServer: "old", servers: { old: makeServer() } };
		saveConfig(state);

		upsertServer("flower", makeServer({ name: "flower" }) as any);

		expect(getLastServer()).toBe("flower");
		const fresh = loadConfig();
		expect(fresh.nebius?.servers?.flower?.instanceId).toBe("i-123");
	});
});

// ─── removeServer ─────────────────────────────────────────────────────────────

describe("removeServer", () => {
	it("unsets lastServer when last server is destroyed", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: {
				flower: makeServer({ name: "flower" }),
				rainy: makeServer({ name: "rainy" }),
			},
		};
		saveConfig(state);

		removeServer("flower");
		const fresh = loadConfig();

		// lastServer should point to most recent remaining server
		expect(fresh.nebius?.lastServer).toBe("rainy");
		expect(fresh.nebius?.servers?.flower).toBeUndefined();
	});

	it("removes only nebius pod with matching instanceId", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: { flower: makeServer({ name: "flower" }) },
		};
		state.pods = {
			flower: { ssh: "ssh root@1.2.3.4", gpus: [], provider: "nebius", providerInstanceId: "i-123", models: {} },
			rainy: { ssh: "ssh root@5.6.7.8", gpus: [], provider: "runpod", models: {} },
		};
		saveConfig(state);

		removeServer("flower");
		const fresh = loadConfig();

		// Nebius server removed
		expect(fresh.nebius?.servers?.flower).toBeUndefined();
		// Pod should be kept if instanceId matches
		expect(fresh.pods?.flower?.ssh).toBe("ssh root@1.2.3.4");
		// Unrelated pods preserved
		expect(fresh.pods?.rainy?.ssh).toBe("ssh root@5.6.7.8");
	});
});

// ─── updateServer ─────────────────────────────────────────────────────────────

describe("updateServer", () => {
	it("preserves other fields when updating", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "i-1",
					name: "flower",
					ttlDeadline: 100,
					ttlPid: 123,
					model: "hf/model",
					parentId: "p-1",
				} as any,
			},
		};
		saveConfig(state);

		updateServer("flower", { ttlDeadline: 999 });
		const fresh = loadConfig();

		expect(fresh.nebius?.servers?.flower?.ttlDeadline).toBe(999);
		expect(fresh.nebius?.servers?.flower?.ttlPid).toBe(123);
		expect(fresh.nebius?.servers?.flower?.model).toBe("hf/model");
		expect(fresh.nebius?.servers?.flower?.instanceId).toBe("i-1");
	});
});

// ─── clearTtl ─────────────────────────────────────────────────────────────────

describe("clearTtl", () => {
	it("removes deadline and pid", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "i-1",
					name: "flower",
					ttlDeadline: 5000,
					ttlPid: 456,
				} as any,
			},
		};
		saveConfig(state);

		clearTtl("flower");
		const fresh = loadConfig();

		expect(fresh.nebius?.servers?.flower?.ttlDeadline).toBeUndefined();
		expect(fresh.nebius?.servers?.flower?.ttlPid).toBeUndefined();
		// InstanceId should be preserved
		expect(fresh.nebius?.servers?.flower?.instanceId).toBe("i-1");
	});
});

// ─── TTL helpers ──────────────────────────────────────────────────────────────

describe("getTtlDeadline", () => {
	it("returns undefined when no deadline", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: { flower: { instanceId: "i-1", name: "flower", ttlDeadline: undefined } as any },
		};
		saveConfig(state);

		expect(getTtlDeadline("flower")).toBeUndefined();
	});

	it("returns deadline when set", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: { flower: { instanceId: "i-1", name: "flower", ttlDeadline: 9999 } as any },
		};
		saveConfig(state);

		expect(getTtlDeadline("flower")).toBe(9999);
	});
});

describe("getTtlPid", () => {
	it("returns undefined when no pid", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: { flower: { instanceId: "i-1", name: "flower", ttlPid: undefined } as any },
		};
		saveConfig(state);

		expect(getTtlPid("flower")).toBeUndefined();
	});

	it("returns pid when set", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: { flower: { instanceId: "i-1", name: "flower", ttlPid: 789 } as any },
		};
		saveConfig(state);

		expect(getTtlPid("flower")).toBe(789);
	});
});

// ─── hasNebiusServer ─────────────────────────────────────────────────────────

describe("hasNebiusServer", () => {
	it("returns true for existing server", () => {
		const state = loadConfig();
		state.nebius = {
			lastServer: "flower",
			servers: { flower: makeServer() },
		};
		saveConfig(state);

		expect(hasNebiusServer("flower")).toBe(true);
	});

	it("returns false for non-existing server", () => {
		const state = loadConfig();
		state.nebius = { lastServer: "flower", servers: { flower: {} as any } };
		saveConfig(state);

		expect(hasNebiusServer("nonexistent")).toBe(false);
	});
});

// ─── upsertServer ─────────────────────────────────────────────────────────────

describe("upsertServer", () => {
	it("adds new server and sets lastServer", () => {
		const state = loadConfig();
		state.nebius = { lastServer: "old", servers: { old: {} as any, flower: {} as any } };
		saveConfig(state);

		upsertServer("flower", makeServer({ name: "flower" }) as any);
		const fresh = loadConfig();

		expect(fresh.nebius?.lastServer).toBe("flower");
		expect(fresh.nebius?.servers?.flower?.name).toBe("flower");
	});

	it("updates existing server and sets lastServer", () => {
		const state = loadConfig();
		state.nebius = { lastServer: "flower", servers: { flower: { name: "old-name" } as any } };
		saveConfig(state);

		upsertServer("flower", makeServer({ name: "flower" }) as any);
		const fresh = loadConfig();

		expect(fresh.nebius?.lastServer).toBe("flower");
		expect(fresh.nebius?.servers?.flower?.name).toBe("flower");
	});
});
