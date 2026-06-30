import { spawn } from "child_process";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { loadConfig, saveConfig } from "../config.js";
import { stopInstance } from "../nebius/client.js";
import { updateServer } from "../nebius/state.js";
import { isPidAlive, parseTtlDuration } from "../nebius/target.js";
import type { NebiusServerState } from "../types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CLI_PATH = join(__dirname, "..", "..", "cli.js");

// ─── TTL Watcher Process ─────────────────────────────────────────────────────

/**
 * Watcher entry point — runs as a detached child process.
 * Expected argv: [node, cli.js, --watcher <server> <deadline>]
 */
export const runWatcherProcess = async (server: string, deadline: number): Promise<void> => {
	// 1. Re-read config on start.
	const config = loadConfig();
	const serverState = config.nebius?.servers[server];
	if (!serverState) return;
	if (serverState.ttlDeadline !== deadline) return;
	if (!serverState.ttlPid) return;

	// 2. Check if deadline already expired.
	const waitMs = deadline * 1000 - Date.now();
	if (waitMs <= 0) {
		// Deadline already passed — stop immediately.
	} else {
		// 3. Sleep until the deadline.
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	}

	// 4. Re-read config after sleeping (or immediately if expired).
	const freshConfig = loadConfig();
	const freshServer = freshConfig.nebius?.servers[server];
	if (!freshServer) return;
	if (freshServer.ttlDeadline !== deadline) return;

	// 5. Check if deadline has passed.
	if (Date.now() / 1000 < deadline) return;

	// 6. Stop the instance via Nebius CLI.
	try {
		await stopInstance(freshServer.instanceId);
		console.log(`[ttl] stopped instance ${freshServer.instanceId} (deadline reached)`);
	} catch (err) {
		console.error(
			`[ttl] failed to stop ${freshServer.instanceId}: ${err instanceof Error ? err.message : String(err)}`,
		);
		// Keep TTL state so next reconciliation can retry.
		return;
	}

	// 7. Clear TTL state.
	try {
		const updatedConfig = loadConfig();
		const serverState2 = updatedConfig.nebius?.servers[server];
		if (serverState2) {
			serverState2.ttlDeadline = undefined;
			serverState2.ttlPid = undefined;
			saveConfig(updatedConfig);
		}
	} catch {
		// Best effort — TTL is already stale.
	}
};

// ─── Arming TTL ──────────────────────────────────────────────────────────────

/**
 * Arm a TTL watcher for a Nebius server.
 * 1. Parse TTL duration.
 * 2. Set deadline and lastUsedAt.
 * 3. Kill any previous watcher PID.
 * 4. Spawn a detached child process.
 * 5. Save the new watcher PID.
 */
export const armTtlWatcher = (serverName: string, ttlDuration: string): number => {
	const config = loadConfig();
	const serverState = config.nebius?.servers[serverName];
	if (!serverState) throw new Error(`Server '${serverName}' not found.`);

	const ttlSeconds = parseTtlDuration(ttlDuration);
	const deadline = Math.floor(Date.now() / 1000) + ttlSeconds;

	// Update state.
	serverState.ttlDeadline = deadline;
	serverState.lastUsedAt = Date.now();

	// Kill any previous watcher.
	if (serverState.ttlPid && isPidAlive(serverState.ttlPid)) {
		try {
			process.kill(serverState.ttlPid, 9);
		} catch {
			// Best effort.
		}
	}

	// Spawn detached watcher with proper argv: --watcher <server> <deadline>
	const watcher = spawn(process.execPath, [CLI_PATH, "--watcher", serverName, String(deadline)], {
		stdio: ["ignore", "ignore", "ignore"],
		detached: true,
		env: { ...process.env, PI_CONFIG_DIR: process.env.PI_CONFIG_DIR || "" },
	});

	if (watcher.pid) {
		serverState.ttlPid = watcher.pid;
		watcher.unref();
	}

	saveConfig(config);
	return deadline;
};

// ─── TTL Reconciliation ──────────────────────────────────────────────────────

/**
 * Reconcile TTL state across all Nebius servers.
 * At the start of every public pi-pods nebius command:
 * - If a server has an expired deadline and no live watcher, stop the VM and clear TTL.
 * - If a server has a future deadline and no live watcher, spawn a replacement watcher.
 */
export const reconcileTtls = async (): Promise<void> => {
	const config = loadConfig();
	const servers = config.nebius?.servers;
	if (!servers) return;

	const now = Math.floor(Date.now() / 1000);

	for (const [name, serverState] of Object.entries(servers)) {
		if (!serverState.ttlDeadline) continue;
		if (!serverState.instanceId) continue;

		const deadline = serverState.ttlDeadline;
		const pid = serverState.ttlPid;

		if (now >= deadline) {
			// Expired — stop if no live watcher.
			const hasLiveWatcher = pid && isPidAlive(pid);
			if (!hasLiveWatcher) {
				await stopExpiredInstance(serverState, name);
			}
		} else {
			// Future deadline — start replacement if no live watcher.
			const hasLiveWatcher = pid && isPidAlive(pid);
			if (!hasLiveWatcher && serverState.ttl) {
				armTtlWatcher(name, serverState.ttl);
			}
		}
	}
};

// ─── Internal helpers ────────────────────────────────────────────────────────

const stopExpiredInstance = async (serverState: NebiusServerState, name: string): Promise<void> => {
	try {
		await stopInstance(serverState.instanceId);
		console.log(`[ttl] stopped expired instance ${serverState.instanceId} (${name})`);
		// Only clear TTL after successful stop.
		updateServer(name, { ttlDeadline: undefined, ttlPid: undefined });
	} catch {
		// Stop failed — keep TTL state so a later reconciliation can retry.
		console.error(`[ttl] failed to stop expired instance ${serverState.instanceId} (${name}) — keeping TTL state`);
	}
};

// ─── Export for --watcher mode ────────────────────────────────────────────────

/**
 * Main entry for the --watcher mode. Called by cli.ts when invoked with --watcher.
 * Expected argv: [node, cli.js, --watcher, <server>, <deadline>]
 * So process.argv.slice(2) gives us [<--watcher, <server>, <deadline>].
 */
export const watch = async (argv?: string[]): Promise<void> => {
	const args = argv ?? process.argv.slice(2);
	if (args.length < 3) {
		console.error("Usage: node cli.js --watcher <server> <deadline>");
		process.exit(1);
	}

	const server = args[1];
	const deadline = parseInt(args[2], 10);
	if (!server || !Number.isFinite(deadline)) {
		console.error("Invalid arguments: --watcher <server> <deadline>");
		process.exit(1);
	}

	await runWatcherProcess(server, deadline);
};
