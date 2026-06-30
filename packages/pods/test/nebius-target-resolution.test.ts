import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/config.js";
import { getLastServer, hasNebiusServer, removeServer } from "../src/nebius/state.js";
import {
	registerNebiusPod,
	resolveAndSetLastServer,
	resolveServerTarget,
	unregisterNebiusPod,
} from "../src/nebius/target.js";
import type { Pod } from "../src/types.js";

function cleanConfig(): ReturnType<typeof loadConfig> {
	const config = loadConfig();
	config.nebius = { lastServer: undefined, servers: {} };
	config.pods = {};
	saveConfig(config);
	return config;
}

describe("resolveServerTarget", () => {
	it("throws when no servers and no lastServer with no explicit name", () => {
		const saved = cleanConfig();
		saved.nebius = { servers: {} };
		saveConfig(saved);

		expect(() => resolveServerTarget()).toThrow(/specified and no last/);
	});

	it("throws when explicit server not in servers", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "other",
			servers: {
				other: {
					instanceId: "x",
					name: "other",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		expect(() => resolveServerTarget("nonexistent")).toThrow(/not found/);
	});

	it("throws when lastServer points to missing server", () => {
		const saved = cleanConfig();
		saved.nebius = { lastServer: "ghost", servers: {} };
		saveConfig(saved);

		expect(() => resolveServerTarget()).toThrow(/specified and no last/);
	});

	it("returns lastServer when no explicit name provided", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "myserver",
			servers: {
				myserver: {
					instanceId: "x",
					name: "myserver",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		const result = resolveServerTarget();
		expect(result).toBe("myserver");
	});

	it("returns explicit server over lastServer", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "ghost",
			servers: {
				ghost: {
					instanceId: "x",
					name: "ghost",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
				explicit: {
					instanceId: "y",
					name: "explicit",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		const result = resolveServerTarget("explicit");
		expect(result).toBe("explicit");
	});

	it("returns explicit server even when lastServer is missing", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "ghost",
			servers: {
				myserver: {
					instanceId: "y",
					name: "myserver",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		const result = resolveServerTarget("myserver");
		expect(result).toBe("myserver");
	});

	it("works with name === lastServer", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "same",
			servers: {
				same: {
					instanceId: "x",
					name: "same",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		const result = resolveServerTarget("same");
		expect(result).toBe("same");
	});
});

describe("resolveAndSetLastServer", () => {
	it("sets lastServer when providing explicit name", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "old",
			servers: {
				old: {
					instanceId: "x",
					name: "old",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
				new: {
					instanceId: "y",
					name: "new",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		const result = resolveAndSetLastServer("new");
		expect(result).toBe("new");
		expect(getLastServer()).toBe("new");
	});

	it("returns lastServer when name omitted", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "myserver",
			servers: {
				myserver: {
					instanceId: "x",
					name: "myserver",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		const result = resolveAndSetLastServer();
		expect(result).toBe("myserver");
	});

	it("throws when name omitted and no lastServer", () => {
		const saved = cleanConfig();
		saved.nebius = { lastServer: undefined, servers: {} };
		saveConfig(saved);

		expect(() => resolveAndSetLastServer()).toThrow(/specified and no last/);
	});
});

describe("registerNebiusPod", () => {
	it("registers a pod with nebius provider", () => {
		const saved = cleanConfig();
		saveConfig(saved);

		const pod: Pod = {
			ssh: "ssh root@1.2.3.4",
			gpus: [],
			models: { "hf/model": {} as any },
			modelsPath: "/models",
			provider: "nebius",
			providerInstanceId: "inst-123",
		};
		registerNebiusPod("flower", pod);

		const config = loadConfig();
		expect(config.pods.flower).toBeDefined();
		expect(config.pods.flower?.ssh).toBe("ssh root@1.2.3.4");
		expect(config.pods.flower?.provider).toBe("nebius");
		expect(config.pods.flower?.providerInstanceId).toBe("inst-123");
		expect(config.pods.flower?.models?.["hf/model"]).toBeDefined();
		expect(config.pods.flower?.modelsPath).toBe("/models");
	});

	it("updates existing pod", () => {
		const saved = cleanConfig();
		saved.pods = {
			flower: {
				ssh: "old",
				gpus: [],
				models: {},
				modelsPath: "/old",
				provider: "runpod" as const,
			} as any,
		};
		saveConfig(saved);

		const pod: Pod = {
			ssh: "ssh root@1.2.3.4",
			gpus: [],
			models: { "hf/model": {} as any },
			modelsPath: "/models",
			provider: "nebius",
			providerInstanceId: "inst-123",
		};
		registerNebiusPod("flower", pod);

		const config = loadConfig();
		expect(config.pods.flower?.ssh).toBe("ssh root@1.2.3.4");
		expect(config.pods.flower?.provider).toBe("nebius");
		expect(config.pods.flower?.providerInstanceId).toBe("inst-123");
		expect(config.pods.flower?.modelsPath).toBe("/models");
	});
});

describe("unregisterNebiusPod", () => {
	it("removes pod matching instanceId", () => {
		const saved = cleanConfig();
		saved.pods = {
			flower: {
				ssh: "x",
				models: {},
				modelsPath: "/mnt",
				provider: "nebius" as const,
				providerInstanceId: "inst-123",
			} as any,
			other: { ssh: "y", models: {}, modelsPath: "/mnt", provider: "runpod" as const, providerPodId: "rp-x" } as any,
		};
		saveConfig(saved);

		unregisterNebiusPod("flower", "inst-123");

		const config = loadConfig();
		expect(config.pods.flower).toBeUndefined();
		expect(config.pods.other).toBeDefined();
	});

	it("does not remove pod with different instanceId", () => {
		const saved = cleanConfig();
		saved.pods = {
			flower: {
				ssh: "x",
				models: {},
				modelsPath: "/mnt",
				provider: "nebius" as const,
				providerInstanceId: "inst-456",
			} as any,
		};
		saveConfig(saved);

		unregisterNebiusPod("flower", "inst-123");

		const config = loadConfig();
		expect(config.pods.flower).toBeDefined();
	});

	it("does not remove runpod pod with providerInstanceId", () => {
		const saved = cleanConfig();
		saved.pods = {
			flower: {
				ssh: "x",
				models: {},
				modelsPath: "/mnt",
				provider: "runpod" as const,
				providerInstanceId: "rp-123",
			} as any,
		};
		saveConfig(saved);

		unregisterNebiusPod("flower", "rp-123");

		const config = loadConfig();
		expect(config.pods.flower).toBeDefined();
	});
});

describe("removeServer", () => {
	it("removes server from state", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "x",
					name: "flower",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
				rose: {
					instanceId: "y",
					name: "rose",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		removeServer("flower");

		const config = loadConfig();
		expect(config.nebius?.servers.flower).toBeUndefined();
		expect(config.nebius?.servers.rose).toBeDefined();
	});

	it("unsets lastServer when removing last server", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "x",
					name: "flower",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		removeServer("flower");

		const config = loadConfig();
		expect(config.nebius?.lastServer).toBeUndefined();
	});

	it("sets lastServer to remaining server when last server is removed", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "x",
					name: "flower",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
				rose: {
					instanceId: "y",
					name: "rose",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		removeServer("flower");

		const config = loadConfig();
		// lastServer updates to the remaining server
		expect(config.nebius?.lastServer).toBe("rose");
	});

	it("sets lastServer to most recent remaining server when last server is removed", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "x",
					name: "flower",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
				rose: {
					instanceId: "y",
					name: "rose",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
				tulip: {
					instanceId: "z",
					name: "tulip",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saveConfig(saved);

		removeServer("flower");

		const config = loadConfig();
		// lastServer updates to the last remaining server
		expect(config.nebius?.lastServer).toBe("tulip");
	});

	it("does not remove associated pods", () => {
		const saved = cleanConfig();
		saved.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "x",
					name: "flower",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		saved.pods = {
			flower: {
				ssh: "x",
				models: {},
				modelsPath: "/mnt",
				provider: "nebius" as const,
				providerInstanceId: "x",
			} as any,
			other: { ssh: "y", models: {}, modelsPath: "/mnt", provider: "runpod" as const } as any,
		};
		saveConfig(saved);

		removeServer("flower");

		const config = loadConfig();
		// removeServer does NOT clean up pods - that is done by unregisterNebiusPod separately
		expect(config.pods.flower).toBeDefined();
		expect(config.pods.other).toBeDefined();
	});
});

describe("hasNebiusServer", () => {
	it("returns true for existing server", () => {
		const config = loadConfig();
		config.nebius = {
			lastServer: "flower",
			servers: {
				flower: {
					instanceId: "x",
					name: "flower",
					model: "m",
					user: "root",
					parentId: "p",
					platform: "a",
					preset: "b",
					subnetId: "c",
					bootDiskGb: 100,
					diskType: "ssd",
				},
			},
		};
		config.pods = {};
		saveConfig(config);

		expect(hasNebiusServer("flower")).toBe(true);
	});

	it("returns false for non-existing server", () => {
		const saved = cleanConfig();
		saved.nebius = { lastServer: undefined, servers: {} };
		saveConfig(saved);

		expect(hasNebiusServer("ghost")).toBe(false);
	});
});

afterAll(() => {
	const config = loadConfig();
	config.nebius = { lastServer: undefined, servers: {} };
	config.pods = {};
	saveConfig(config);
});
