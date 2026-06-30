import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { loadConfig, saveConfig } from "../config.js";
import { getNebiusStateFromConfig, hasNebiusServer, setLastServer } from "../nebius/state.js";
import type { Pod } from "../types.js";

// ─── SSH key resolution ─────────────────────────────────────────────────────

/**
 * Read the first public SSH key from ~/.ssh/id_ed25519.pub or ~/.ssh/id_rsa.pub.
 * Returns the raw file contents, or empty string if neither file exists.
 */
export const readSshPublicKey = (): string => {
	for (const name of ["id_ed25519.pub", "id_rsa.pub"]) {
		const path = join(homedir(), ".ssh", name);
		if (existsSync(path)) {
			return readFileSync(path, "utf-8").trim();
		}
	}
	return "";
};

// ─── Pod config helpers ─────────────────────────────────────────────────────

/**
 * Build a Pod entry for a Nebius VM.
 * Used during create and after warmup when SSH/model details are known.
 */
export const buildNebiusPod = (
	_name: string,
	ipAddress: string,
	instanceId: string,
	user: string,
	gpus: Pod["gpus"] = [],
	vllmVersion: Pod["vllmVersion"] = undefined,
): Pod => ({
	ssh: `ssh ${user}@${ipAddress}`,
	gpus,
	models: {},
	modelsPath: "/mnt/pi-models",
	vllmVersion,
	provider: "nebius",
	providerInstanceId: instanceId,
	setupComplete: false,
});

/**
 * Register a Nebius pod in config.pods.
 */
export const registerNebiusPod = (name: string, pod: Pod): void => {
	const config = loadConfig();
	if (!config.pods) config.pods = {};
	config.pods[name] = pod;
	saveConfig(config);
};

/**
 * Unregister a Nebius pod from config.pods if it matches.
 * Only removes the pod if provider === "nebius" and instanceId matches.
 */
export const unregisterNebiusPod = (name: string, instanceId: string): void => {
	const config = loadConfig();
	if (!config.pods || !config.pods[name]) return;
	const pod = config.pods[name];
	if (pod.provider !== "nebius" || pod.providerInstanceId !== instanceId) return;
	delete config.pods[name];
	saveConfig(config);
};

// ─── Target resolution ──────────────────────────────────────────────────────

/**
 * Resolve which server to target for a Nebius command.
 *
 * Priority:
 * 1. Explicit server name (if provided and valid).
 * 2. `config.nebius.lastServer` (if valid).
 * 3. Throw a clear error.
 */
export const resolveServerTarget = (explicitServer?: string): string => {
	// 1. Explicit wins — but must exist.
	if (explicitServer) {
		if (!hasNebiusServer(explicitServer)) {
			throw new Error(`Nebius server '${explicitServer}' not found.`);
		}
		return explicitServer;
	}

	// 2. Fallback to lastServer only if it exists and points to a valid server.
	const state = getNebiusStateFromConfig();
	if (state.lastServer && hasNebiusServer(state.lastServer)) {
		return state.lastServer;
	}

	// 3. No valid target — throw.
	throw new Error("No Nebius server specified and no last server is recorded.");
};

/**
 * Resolve server and update lastServer atomically.
 * Used by commands that should promote their target to lastServer.
 */
export const resolveAndSetLastServer = (explicitServer?: string): string => {
	const server = resolveServerTarget(explicitServer);
	setLastServer(server);
	return server;
};

/**
 * Get the next-recent server after one is destroyed.
 * Returns the name, or undefined if no servers remain.
 */
export const getNextRecentServer = (excluding?: string): string | undefined => {
	const config = loadConfig();
	const state = config.nebius;
	if (!state) return undefined;
	const keys = Object.keys(state.servers).filter((k) => k !== excluding);
	return keys.length > 0 ? keys[keys.length - 1] : undefined;
};

// ─── TTL duration parsing ───────────────────────────────────────────────────

/**
 * Parse a TTL duration string like "2h", "30m", "90s", "1d", or "90" (seconds).
 * Mirrors the RunPod duration grammar.
 */
export const parseTtlDuration = (input: string): number => {
	const m = input.trim().match(/^(\d+)\s*([smhd]?)$/i);
	if (!m) {
		throw new Error(`Invalid TTL duration: "${input}". Use e.g. "90", "30m", "2h", "1d".`);
	}
	const n = parseInt(m[1], 10);
	switch (m[2].toLowerCase()) {
		case "":
		case "s":
			return n;
		case "m":
			return n * 60;
		case "h":
			return n * 3600;
		case "d":
			return n * 86400;
		default:
			throw new Error(`Invalid TTL duration unit in "${input}"`);
	}
};

/**
 * Format remaining seconds into a human-readable string.
 */
export const formatTtlRemaining = (seconds: number): string => {
	if (seconds <= 0) return "expired";
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	if (h) return `${h}h${m}m`;
	if (m) return `${m}m${s}s`;
	return `${s}s`;
};

// ─── Process liveness ────────────────────────────────────────────────────────

/**
 * Check if a PID is alive using kill -0.
 */
export const isPidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/**
 * Kill a PID if alive. Best effort — does not throw on failure.
 */
export const killPid = (pid: number): void => {
	try {
		if (isPidAlive(pid)) {
			process.kill(pid, 9);
		}
	} catch {
		// Best effort.
	}
};
