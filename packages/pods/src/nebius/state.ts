import { loadConfig, saveConfig } from "../config.js";
import type { Config, NebiusServerState, NebiusState } from "../types.js";

const getNebiusState = (config: Config): NebiusState => {
	if (!config.nebius) {
		config.nebius = { servers: {} };
	}
	return config.nebius;
};

/**
 * Get or create the Nebius state from persisted config.
 */
export const getNebiusStateFromConfig = (): NebiusState => {
	const config = loadConfig();
	return getNebiusState(config);
};

/**
 * Save Nebius state back to the persisted config.
 */
export const saveNebiusState = (state: NebiusState): void => {
	const config = loadConfig();
	config.nebius = state;
	saveConfig(config);
};

// ─── Server lookup helpers ─────────────────────────────────────────────────

/**
 * Resolve a Nebius server name: explicit wins, then lastServer, then error.
 */
export const resolveNebiusServer = (explicit?: string): string => {
	if (explicit) return explicit;
	const state = getNebiusStateFromConfig();
	if (state.lastServer) return state.lastServer;
	throw new Error("No Nebius server specified and no last server is recorded.");
};

/**
 * Check if a Nebius server exists in persisted state.
 */
export const hasNebiusServer = (name: string): boolean => {
	const state = getNebiusStateFromConfig();
	return !!state.servers[name];
};

/**
 * Get a Nebius server state by name, throw if missing.
 */
export const getNebiusServer = (name: string): NebiusServerState => {
	const state = getNebiusStateFromConfig();
	const server = state.servers[name];
	if (!server) {
		throw new Error(`Nebius server '${name}' not found.`);
	}
	return server;
};

// ─── lastServer helpers ────────────────────────────────────────────────────

/**
 * Get the current lastServer, if any.
 */
export const getLastServer = (): string | undefined => {
	const state = getNebiusStateFromConfig();
	return state.lastServer;
};

/**
 * Set the lastServer and persist.
 */
export const setLastServer = (name: string): void => {
	const state = getNebiusStateFromConfig();
	state.lastServer = name;
	saveNebiusState(state);
};

// ─── Server CRUD ───────────────────────────────────────────────────────────

/**
 * Add or update a Nebius server entry. Also sets it as lastServer.
 */
export const upsertServer = (name: string, server: NebiusServerState): void => {
	const state = getNebiusStateFromConfig();
	state.servers[name] = server;
	state.lastServer = name;
	saveNebiusState(state);
};

/**
 * Partially update a server while preserving the rest of its fields.
 */
export const updateServer = (name: string, partial: Partial<NebiusServerState>): void => {
	const state = getNebiusStateFromConfig();
	if (!state.servers[name]) {
		throw new Error(`Nebius server '${name}' not found.`);
	}
	state.servers[name] = { ...state.servers[name], ...partial };
	saveNebiusState(state);
};

/**
 * Remove a Nebius server and update lastServer as needed.
 */
export const removeServer = (name: string): void => {
	const state = getNebiusStateFromConfig();
	if (!state.servers[name]) {
		throw new Error(`Nebius server '${name}' not found.`);
	}
	delete state.servers[name];

	if (state.lastServer === name) {
		// Set to most recent server, or unset if none remain
		const names = Object.keys(state.servers);
		state.lastServer = names.length > 0 ? names[names.length - 1] : undefined;
	}

	saveNebiusState(state);
};

// ─── TTL helpers ───────────────────────────────────────────────────────────

/**
 * Get the TTL deadline, if set.
 */
export const getTtlDeadline = (name: string): number | undefined => {
	const state = getNebiusStateFromConfig();
	const server = state.servers[name];
	if (!server) return undefined;
	return server.ttlDeadline;
};

/**
 * Get the TTL watcher PID, if set.
 */
export const getTtlPid = (name: string): number | undefined => {
	const state = getNebiusStateFromConfig();
	const server = state.servers[name];
	if (!server) return undefined;
	return server.ttlPid;
};

/**
 * Clear TTL state for a server.
 */
export const clearTtl = (name: string): void => {
	const state = getNebiusStateFromConfig();
	const server = state.servers[name];
	if (!server) return;
	server.ttlDeadline = undefined;
	server.ttlPid = undefined;
	server.lastUsedAt = undefined;
	saveNebiusState(state);
};

/**
 * Set TTL deadline and PID.
 */
export const setTtl = (name: string, deadline: number, pid: number): void => {
	const state = getNebiusStateFromConfig();
	const server = state.servers[name];
	if (!server) return;
	server.ttlDeadline = deadline;
	server.ttlPid = pid;
	server.lastUsedAt = Date.now();
	saveNebiusState(state);
};
