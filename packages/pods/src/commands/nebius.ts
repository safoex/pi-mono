import chalk from "chalk";
import { spawn } from "child_process";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { loadConfig, saveConfig } from "../config.js";
import { getModelBaseUrl } from "../connection.js";
import {
	assertNebiusCliAvailable,
	type CreateInstanceInput,
	createInstance,
	deleteInstance,
	getInstance,
	getParentId,
	type NebiusInstance,
	startInstance,
	stopInstance,
} from "../nebius/client.js";
import { removeServer, updateServer, upsertServer } from "../nebius/state.js";
import {
	buildNebiusPod,
	isPidAlive,
	killPid,
	parseTtlDuration,
	readSshPublicKey,
	resolveServerTarget,
} from "../nebius/target.js";
import { armTtlWatcher } from "../nebius/ttl.js";
import { scpFile, sshExec, sshExecStream } from "../ssh.js";
import type { GPU, NebiusServerState } from "../types.js";
import { checkHealth, startRemoteModel } from "./nebius-model.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const getStatusString = (instance?: { status?: string }): string => {
	if (!instance?.status) return "—";
	const status = instance.status.toUpperCase();
	if (status === "RUNNING" || status === "PROVISIONING") return chalk.green(status);
	if (status === "STOPPED" || status === "DELETED") return chalk.red(status);
	if (status === "ERROR") return chalk.red(status);
	return status;
};

const formatRemaining = (seconds: number): string => {
	if (seconds <= 0) return "expired";
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	if (h) return `${h}h${m}m`;
	if (m) return `${m}m${s}s`;
	return `${s}s`;
};

const setLastUsedServer = (serverName: string): void => {
	const config = loadConfig();
	if (!config.nebius?.servers[serverName]) return;
	config.nebius.lastServer = serverName;
	config.nebius.servers[serverName].lastUsedAt = Date.now();
	saveConfig(config);
};

// ─── Create Server ───────────────────────────────────────────────────────────

export interface CreateServerFlags {
	serverName: string;
	hfModel: string;
	platform: string;
	preset: string;
	subnetId: string;
	parentId?: string;
	user?: string;
	bootDisk?: number;
	diskType?: string;
	imageId?: string;
	imageFamily?: string;
	ttl?: string;
	vllm?: string;
	modelName?: string;
	memory?: string;
	context?: string;
	modelGpus?: number;
	vllmArgs?: string[];
	yes?: boolean;
}

export const createServer = async (flags: CreateServerFlags): Promise<void> => {
	// Validate CLI availability.
	await assertNebiusCliAvailable();

	const parentId = flags.parentId ?? (await getParentId());
	const sshKey = readSshPublicKey();
	if (!sshKey) {
		console.error(chalk.red("No SSH public key found. Ensure ~/.ssh/id_ed25519.pub or ~/.ssh/id_rsa.pub exists."));
		process.exit(1);
	}

	const bootDiskGb = flags.bootDisk ?? 500;
	const diskType = flags.diskType ?? "network_ssd";
	const ttl = flags.ttl ?? "2h";
	const user = flags.user || "root";
	const imageFamily = flags.imageFamily ?? (flags.imageId ? undefined : "ubuntu24.04-cuda13.0");

	// Create the Nebius instance.
	const input: CreateInstanceInput = {
		parentId,
		platform: flags.platform,
		preset: flags.preset,
		subnetId: flags.subnetId,
		imageId: flags.imageId,
		imageFamily,
		bootDiskGb,
		diskType,
		user,
		sshPublicKey: sshKey,
		name: flags.serverName,
		ttl,
		labels: {
			"pi-provider": "nebius",
			"pi-name": flags.serverName,
		},
	};

	console.log(chalk.bold(`Creating Nebius server '${flags.serverName}'...`));
	const instance = await createInstance(input);

	if (!instance.id) {
		throw new Error("Nebius create did not return an instance ID.");
	}

	console.log(`  ID:      ${chalk.bold(instance.id)}`);
	console.log(`  Status:  ${getStatusString(instance)}`);

	// Wait briefly for IP (non-blocking, short timeout).
	let publicIp = instance.publicIp || "";
	try {
		const waited = await waitForPublicIp(instance.id, 12); // 12 * 5s = 60s max
		if (waited && !publicIp) {
			publicIp = waited;
		}
		if (publicIp) {
			console.log(`  IP:      ${chalk.cyan(publicIp)}`);
		}
	} catch {
		// Non-blocking — IP will be resolved during warmup.
	}

	// Persist Nebius state.
	const serverState: NebiusServerState = {
		instanceId: instance.id,
		name: flags.serverName,
		model: flags.hfModel,
		modelName: flags.modelName,
		ttl,
		user,
		parentId,
		platform: flags.platform,
		preset: flags.preset,
		subnetId: flags.subnetId,
		imageId: flags.imageId,
		imageFamily,
		bootDiskGb,
		diskType,
		vllmBuild: (flags.vllm as "release" | "nightly" | "gpt-oss") ?? "release",
		vllmArgs: flags.vllmArgs,
		memory: flags.memory,
		context: flags.context,
		modelGpus: flags.modelGpus,
		lastUsedAt: Date.now(),
	};

	// Persist with upsertServer which handles lastServer + config save.
	upsertServer(flags.serverName, serverState);

	// Build and register the pod entry.
	const pod = buildNebiusPod(flags.serverName, publicIp || instance.privateIp || "", instance.id, user);
	pod.setupComplete = false;
	const config = loadConfig();
	if (!config.pods) config.pods = {};
	config.pods[flags.serverName] = pod;
	saveConfig(config);

	console.log(chalk.green(`✓ Server '${flags.serverName}' created (ID: ${instance.id}).`));
	console.log(`  Run 'pi-pods nebius warmup ${flags.serverName}' to start vLLM.`);
};

// ─── Warmup ──────────────────────────────────────────────────────────────────

export interface WarmupFlags {
	ttl?: string;
	memory?: string;
	context?: string;
	modelGpus?: number;
	noModel?: boolean;
	forceSetup?: boolean;
	vllm?: "release" | "nightly" | "gpt-oss";
	vllmArgs?: string[];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const MODEL_SETUP_SCRIPT_PATH = join(__dirname, "../../scripts/pod_setup.sh");
const VOLUME_MOUNT_PATH = "/mnt/pi-models";

export const nebiusWarmup = async (serverName: string | undefined, flags: WarmupFlags = {}): Promise<void> => {
	// Resolve target server and set lastServer atomically.
	const target = resolveServerTarget(serverName);

	const config = loadConfig();
	const serverState = config.nebius?.servers[target];
	if (!serverState) {
		console.error(chalk.red(`Server '${target}' not found in Nebius state.`));
		process.exit(1);
	}

	setLastUsedServer(target);

	// Fetch instance status.
	const instanceId = serverState.instanceId;
	let instance: NebiusInstance | null;
	try {
		instance = await getInstance(instanceId);
	} catch (e) {
		console.error(chalk.red(`Failed to get instance status: ${e instanceof Error ? e.message : String(e)}`));
		process.exit(1);
	}

	if (!instance) {
		console.error(chalk.red(`Instance ${instanceId} not found remotely. State may be stale.`));
		process.exit(1);
	}

	console.log(chalk.bold(`Warming up server '${target}' (instance ${instanceId})...`));

	// If stopped, start it.
	if (instance.status?.toUpperCase() === "STOPPED") {
		console.log(chalk.yellow(`Instance is stopped — starting...`));
		try {
			await startInstance(instanceId);
			console.log(chalk.gray(`Instance start initiated.`));
		} catch (e) {
			console.error(chalk.red(`Failed to start instance: ${e instanceof Error ? e.message : String(e)}`));
			process.exit(1);
		}
		await new Promise((resolve) => setTimeout(resolve, 15000));
	}

	// Poll for public IP using refreshed instances.
	let publicIp = instance.publicIp || "";
	if (!publicIp) {
		console.log(chalk.yellow(`Waiting for public IP...`));
		for (let i = 0; i < 24; i++) {
			const refreshed = await getInstance(instanceId);
			if (refreshed?.publicIp) {
				publicIp = refreshed.publicIp;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 5000));
		}
	}

	if (!publicIp) {
		console.error(chalk.red(`No public IP available after polling.`));
		process.exit(1);
	}

	const user = serverState.user || "root";
	const sshCmd = `ssh ${user}@${publicIp}`;

	// Ensure pod entry exists.
	const config2 = loadConfig();
	const pod = config2.pods[target];
	if (!pod) {
		console.error(chalk.red(`Pod '${target}' not found. Register it first.`));
		process.exit(1);
	}
	if (pod.ssh !== sshCmd) {
		pod.ssh = sshCmd;
		saveConfig(config2);
	}

	// Wait for SSH readiness.
	console.log(chalk.gray(`Waiting for SSH readiness...`));
	let sshReady = false;
	for (let i = 0; i < 36; i++) {
		try {
			const probe = await sshExec(sshCmd, "echo ok");
			if (probe.exitCode === 0 && probe.stdout.includes("ok")) {
				sshReady = true;
				break;
			}
		} catch {
			// Connection in progress.
		}
		await new Promise((resolve) => setTimeout(resolve, 5000));
	}
	if (!sshReady) {
		console.error(chalk.red(`SSH not ready after ~3 minutes. Instance may need manual intervention.`));
		process.exit(1);
	}
	console.log(chalk.green(`✓ SSH ready`));

	// Run setup if needed.
	const vllmBuild = (flags.vllm ?? serverState.vllmBuild) || "release";
	const setupNeeded = flags.forceSetup || !(await setupMatches(sshCmd, vllmBuild));
	if (setupNeeded) {
		await runNebiusSetup(sshCmd, target, vllmBuild);
	} else {
		console.log(chalk.gray("✓ pod_setup.sh already run on this server — skipping"));
	}

	// Refresh GPU metadata.
	await refreshPodMetadata(sshCmd, target, vllmBuild);

	// Start the model if configured.
	const modelId = serverState.model;
	const modelName = serverState.modelName || derivedModelName(modelId);
	if (modelId && !flags.noModel) {
		const success = await startModelOnServer(target, modelId, modelName, serverState, flags);
		if (!success) {
			console.log(chalk.yellow("Model start failed — TTL not armed."));
			process.exit(1);
		}
	} else if (!modelId) {
		console.log(chalk.gray("No model configured — provisioning only."));
	} else {
		console.log(chalk.gray(`No model configured — provisioning only.`));
	}

	// Arm TTL after successful warmup.
	const ttl = flags.ttl ?? serverState.ttl;
	if (ttl) {
		const seconds = parseTtlDuration(ttl);
		console.log(chalk.cyan(`Installing TTL watchdog: auto-pause in ${ttl} (${seconds}s)`));
		const deadline = armTtlWatcher(target, ttl);
		updateServer(target, { ttlDeadline: deadline });
	}

	console.log(chalk.green(`\n✓ Warmup complete. Server: ${target}`));
};

const setupMatches = async (sshCmd: string, vllmBuild: string): Promise<boolean> => {
	try {
		const localHash = sha256File(MODEL_SETUP_SCRIPT_PATH);
		const res = await sshExec(
			sshCmd,
			`if [ -f ${VOLUME_MOUNT_PATH}/.pi_setup_done ]; then cat ${VOLUME_MOUNT_PATH}/.pi_setup_done; fi`,
		);
		const remote = res.stdout.trim();
		if (remote.length === 0) return false;
		if (remote === localHash) return vllmBuild === "release";
		return remote === buildSetupMarker(localHash, vllmBuild);
	} catch {
		return false;
	}
};

const runNebiusSetup = async (
	sshCmd: string,
	podName: string,
	vllmBuild: "release" | "nightly" | "gpt-oss",
): Promise<void> => {
	console.log(chalk.cyan("\nRunning pod_setup.sh (first time — 2-5 min)..."));

	const hfToken = process.env.HF_TOKEN;
	const piApiKey = process.env.PI_API_KEY;
	if (!hfToken || !piApiKey) {
		throw new Error("HF_TOKEN and PI_API_KEY must be set.\n  export HF_TOKEN=hf_xxx\n  export PI_API_KEY=any-secret");
	}

	const ok = await scpFile(sshCmd, MODEL_SETUP_SCRIPT_PATH, "/tmp/pod_setup.sh");
	if (!ok) throw new Error("Failed to upload pod_setup.sh");

	const setupCmd =
		`bash /tmp/pod_setup.sh --models-path '${VOLUME_MOUNT_PATH}'` +
		` --hf-token '${hfToken}' --vllm-api-key '${piApiKey}' --vllm '${vllmBuild}'`;
	const exitCode = await sshExecStream(sshCmd, setupCmd, { forceTTY: true, keepAlive: true });
	if (exitCode !== 0) throw new Error("pod_setup.sh failed — see output above");

	// Write setup marker.
	const localHash = sha256File(MODEL_SETUP_SCRIPT_PATH);
	const marker = buildSetupMarker(localHash, vllmBuild);
	const mark = await sshExec(
		sshCmd,
		`mkdir -p ${VOLUME_MOUNT_PATH} && echo -n '${marker}' > ${VOLUME_MOUNT_PATH}/.pi_setup_done`,
	);
	if (mark.exitCode !== 0) {
		console.log(chalk.yellow("⚠ Could not write setup marker — next warmup will re-run setup"));
	}

	const config = loadConfig();
	const pod = config.pods[podName];
	if (pod) {
		pod.setupComplete = true;
		pod.setupScriptHash = localHash;
		saveConfig(config);
	}
	console.log(chalk.green("✓ Setup complete."));
};

const refreshPodMetadata = async (
	sshCmd: string,
	podName: string,
	vllmBuild: "release" | "nightly" | "gpt-oss",
): Promise<void> => {
	try {
		const gpus = await detectGpus(sshCmd);
		const config = loadConfig();
		const pod = config.pods[podName];
		if (pod) {
			pod.gpus = gpus;
			pod.vllmVersion = vllmBuild;
			saveConfig(config);
		}
	} catch {
		// Best effort — metadata update failures don't block warmup.
	}
};

const detectGpus = async (sshCmd: string): Promise<GPU[]> => {
	const gpuResult = await sshExec(sshCmd, "nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader");
	const gpus: GPU[] = [];
	if (gpuResult.exitCode !== 0 || !gpuResult.stdout) return gpus;
	for (const line of gpuResult.stdout.trim().split("\n")) {
		const parts = line.split(",").map((s) => s.trim());
		if (parts[0] !== undefined) {
			gpus.push({ id: parseInt(parts[0], 10), name: parts[1] || "Unknown", memory: parts[2] || "Unknown" });
		}
	}
	return gpus;
};

const isRemoteProcessAlive = async (sshCmd: string, pid: number): Promise<boolean> => {
	const result = await sshExec(sshCmd, `ps -p ${pid} -o pid=`);
	return result.exitCode === 0 && result.stdout.trim().length > 0;
};

const removeConfiguredModel = (podName: string, modelName: string): void => {
	const config = loadConfig();
	const pod = config.pods[podName];
	if (!pod?.models[modelName]) return;
	delete pod.models[modelName];
	saveConfig(config);
};

/**
 * Start a model on a remote server. Returns true on success, false on failure.
 */
const startModelOnServer = async (
	target: string,
	modelId: string,
	modelName: string,
	serverState: NebiusServerState,
	cliFlags: WarmupFlags,
): Promise<boolean> => {
	const config = loadConfig();
	const pod = config.pods[target];
	if (!pod) {
		console.error(chalk.red(`Pod '${target}' not found.`));
		return false;
	}

	const registeredModel = pod.models[modelName];
	if (registeredModel) {
		const alive = await isRemoteProcessAlive(pod.ssh, registeredModel.pid);
		if (alive) {
			const healthy = await checkHealth(pod.ssh, registeredModel.port);
			if (healthy) {
				console.log(
					chalk.yellow(`Model '${modelName}' already running and healthy on '${target}'. Skipping start.`),
				);
				return true;
			} else {
				console.log(
					chalk.yellow(`Model '${modelName}' PID ${registeredModel.pid} is alive but /health failed. Restarting.`),
				);
				await sshExec(pod.ssh, `kill ${registeredModel.pid} >/dev/null 2>&1 || true`);
				delete pod.models[modelName];
				saveConfig(config);
			}
		} else {
			console.log(
				chalk.yellow(
					`Model '${modelName}' is registered but PID ${registeredModel.pid} is gone. Removing stale entry and restarting.`,
				),
			);
			delete pod.models[modelName];
			saveConfig(config);
		}
	}

	console.log(chalk.cyan(`\nStarting model '${modelName}' (${modelId})...`));
	try {
		// Build options from saved state, overridden by CLI flags.
		const modelGpus = cliFlags.modelGpus ?? serverState.modelGpus;
		const memory = cliFlags.memory ?? serverState.memory;
		const context = cliFlags.context ?? serverState.context;
		const vllmArgs = cliFlags.vllmArgs ?? serverState.vllmArgs;

		const pid = await startRemoteModel({
			sshCmd: pod.ssh,
			modelId,
			modelName,
			podName: target,
			vllmArgs,
			memory,
			context,
			modelGpus,
		});

		if (!pid) {
			console.error(chalk.red("Failed to start model — no PID returned."));
			return false;
		}

		const updatedPod = loadConfig().pods[target];
		const updatedModel = updatedPod?.models[modelName];
		if (!updatedPod || !updatedModel) {
			console.error(chalk.red("Model start did not persist model metadata."));
			return false;
		}

		console.log(chalk.gray("Waiting for model /health..."));
		let healthy = false;
		for (let i = 0; i < 180; i++) {
			healthy = await checkHealth(updatedPod.ssh, updatedModel.port);
			if (healthy) break;
			if (!(await isRemoteProcessAlive(updatedPod.ssh, updatedModel.pid))) {
				console.error(chalk.red("Model process exited before /health became ready."));
				removeConfiguredModel(target, modelName);
				return false;
			}
			await new Promise((resolve) => setTimeout(resolve, 10000));
		}
		if (!healthy) {
			console.error(chalk.red("Model failed /health check after startup."));
			await sshExec(updatedPod.ssh, `kill ${updatedModel.pid} >/dev/null 2>&1 || true`);
			removeConfiguredModel(target, modelName);
			return false;
		}

		return true;
	} catch (e) {
		console.error(chalk.red(`Failed to start model: ${e instanceof Error ? e.message : String(e)}`));
		removeConfiguredModel(target, modelName);
		return false;
	}
};

const derivedModelName = (modelId: string): string => {
	const last = modelId.split("/").pop() ?? modelId;
	return (
		last
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "model"
	);
};

const buildSetupMarker = (hash: string, vllmBuild: string): string => `${hash}:${vllmBuild}`;

const sha256File = (path: string): string => {
	const content = readFileSync(path);
	return createHash("sha256").update(content).digest("hex");
};

// ─── Status ──────────────────────────────────────────────────────────────────

export const nebiusStatus = async (serverName: string | undefined): Promise<void> => {
	const target = resolveServerTarget(serverName);
	const config = loadConfig();
	const serverState = config.nebius?.servers[target];
	if (!serverState) {
		console.error(chalk.red(`Server '${target}' not found in Nebius state.`));
		process.exit(1);
	}

	const pod = config.pods[target];
	const instanceId = serverState.instanceId;

	try {
		const instance = await getInstance(instanceId);
		if (!instance) {
			console.error(chalk.red(`Instance ${instanceId} not found remotely. State may be stale.`));
			return;
		}

		console.log(chalk.bold(`Server '${target}'`));
		console.log(`  Instance: ${chalk.bold(instanceId)}`);
		console.log(`  Status:   ${getStatusString(instance)}`);

		if (pod?.ssh) {
			console.log(`  SSH:      ${pod.ssh}`);
		}

		if (instance.publicIp) {
			console.log(`  Public IP: ${chalk.cyan(instance.publicIp)}`);
		}
		if (instance.privateIp) {
			console.log(`  Private:  ${chalk.gray(instance.privateIp)}`);
		}

		// Model info.
		if (pod?.models) {
			const modelKeys = Object.keys(pod.models);
			if (modelKeys.length > 0) {
				for (const key of modelKeys) {
					const m = pod.models[key];
					console.log(`  Model:    ${m.model} ${chalk.gray(`(PID ${m.pid ?? "—"})`)}`);
				}
			}
		}

		// TTL info.
		if (serverState.ttlDeadline) {
			const now = Math.floor(Date.now() / 1000);
			const remaining = serverState.ttlDeadline - now;
			console.log(`  TTL:      ${remaining > 0 ? chalk.cyan(formatRemaining(remaining)) : chalk.red("expired")}`);
			if (serverState.ttlPid) {
				const alive = isPidAlive(serverState.ttlPid);
				console.log(
					`  Watcher:  ${alive ? chalk.green(`active (PID ${serverState.ttlPid})`) : chalk.red(`dead (PID ${serverState.ttlPid})`)}`,
				);
			}
		}
	} catch (e) {
		console.error(chalk.red(`Failed to get instance status: ${e instanceof Error ? e.message : String(e)}`));
	}
};

// ─── Stop ─────────────────────────────────────────────────────────────────────

export const nebiusStop = async (serverName: string | undefined): Promise<void> => {
	const target = resolveServerTarget(serverName);
	const config = loadConfig();
	const serverState = config.nebius?.servers[target];
	if (!serverState?.instanceId) {
		console.error(chalk.red(`No Nebius instance tracked for '${target}'.`));
		process.exit(1);
	}

	// Cancel TTL watcher.
	if (serverState.ttlPid && isPidAlive(serverState.ttlPid)) {
		try {
			killPid(serverState.ttlPid);
		} catch {
			// Best effort.
		}
	}

	console.log(chalk.bold(`Stopping Nebius instance ${serverState.instanceId}...`));
	try {
		await stopInstance(serverState.instanceId);
		console.log(chalk.green(`✓ Instance ${serverState.instanceId} is stopping.`));
	} catch (e) {
		console.error(chalk.red(`Failed to stop instance: ${e instanceof Error ? e.message : String(e)}`));
		process.exit(1);
	}

	// Clear TTL state after successful stop.
	updateServer(target, { ttlDeadline: undefined, ttlPid: undefined });
};

// ─── Destroy ──────────────────────────────────────────────────────────────────

export const nebiusDestroy = async (serverName: string | undefined, yes: boolean): Promise<void> => {
	const target = resolveServerTarget(serverName);
	const config = loadConfig();
	const serverState = config.nebius?.servers[target];
	if (!serverState?.instanceId) {
		console.error(chalk.red(`No Nebius instance tracked for '${target}'.`));
		process.exit(1);
	}

	if (!yes) {
		console.log(chalk.yellow(`This will DESTROY Nebius server '${target}' (ID: ${serverState.instanceId}).`));
		console.log("Re-run with --yes to confirm.");
		process.exit(1);
	}

	// Cancel TTL watcher.
	if (serverState.ttlPid && isPidAlive(serverState.ttlPid)) {
		try {
			killPid(serverState.ttlPid);
		} catch {
			// Best effort.
		}
		updateServer(target, { ttlDeadline: undefined, ttlPid: undefined });
	}

	console.log(chalk.bold(`Destroying Nebius server '${target}'...`));

	try {
		await deleteInstance(serverState.instanceId);
	} catch (e) {
		console.error(chalk.red(`Failed to destroy instance: ${e instanceof Error ? e.message : String(e)}`));
		process.exit(1);
	}

	// Remove Nebius server state (also handles lastServer).
	removeServer(target);

	// Remove pod entry if it's a Nebius pod with matching instance.
	const updatedConfig = loadConfig();
	const pod = updatedConfig.pods[target];
	if (pod?.provider === "nebius" && pod.providerInstanceId === serverState.instanceId) {
		delete updatedConfig.pods[target];
		saveConfig(updatedConfig);
	}

	console.log(chalk.green(`✓ Server '${target}' destroyed.`));
};

// ─── With ────────────────────────────────────────────────────────────────────

export interface WithFlags {
	name?: string;
	command: string[];
}

export const nebiusWith = async (flags: WithFlags): Promise<void> => {
	const target = resolveServerTarget(flags.name);

	let config = loadConfig();
	let serverState = config.nebius?.servers[target];
	if (!serverState) {
		console.error(chalk.red(`Server '${target}' not found in Nebius state.`));
		process.exit(1);
	}
	setLastUsedServer(target);

	const instanceId = serverState.instanceId;
	let instance: NebiusInstance | null;
	try {
		instance = await getInstance(instanceId);
	} catch (e) {
		console.error(chalk.red(`Failed to get instance status: ${e instanceof Error ? e.message : String(e)}`));
		process.exit(1);
	}

	const modelName = serverState.modelName || derivedModelName(serverState.model);
	let pod = config.pods[target];
	let modelInfo = pod?.models?.[modelName];
	let modelHealthy = false;
	if (pod?.ssh && modelInfo) {
		const alive = await isRemoteProcessAlive(pod.ssh, modelInfo.pid);
		modelHealthy = alive && (await checkHealth(pod.ssh, modelInfo.port));
	}

	if (!instance?.publicIp || !modelHealthy) {
		console.log(chalk.yellow(`Target not ready — running warmup...`));
		await nebiusWarmup(target, { forceSetup: false });
		config = loadConfig();
		serverState = config.nebius?.servers[target];
		if (!serverState?.instanceId) {
			console.error(chalk.red(`No Nebius instance tracked for '${target}'.`));
			process.exit(1);
		}
	}

	pod = config.pods[target];
	if (!pod?.ssh) {
		console.error(chalk.red(`No SSH connection configured for '${target}'.`));
		process.exit(1);
	}

	modelInfo = pod.models[modelName];
	if (!modelInfo) {
		console.error(chalk.red(`Model '${modelName}' is not configured on '${target}' after warmup.`));
		process.exit(1);
	}
	const modelAlive = await isRemoteProcessAlive(pod.ssh, modelInfo.pid);
	const modelReady = modelAlive && (await checkHealth(pod.ssh, modelInfo.port));
	if (!modelReady) {
		console.error(chalk.red(`Model '${modelName}' is not healthy on '${target}' after warmup.`));
		process.exit(1);
	}

	console.log(chalk.cyan(`Running command with OpenAI env vars for model '${modelName}' on '${target}'...`));
	console.log(chalk.gray(`OPENAI_BASE_URL=${getModelBaseUrl(pod, modelInfo.port)}`));

	const refreshTtl = (): void => {
		const ttl = serverState?.ttl;
		if (ttl) {
			try {
				armTtlWatcher(target, ttl);
			} catch {
				// Best effort TTL refresh.
			}
		}
	};

	// Spawn local process with inherited stdio and OpenAI env vars.
	const child = spawn(flags.command[0], flags.command.slice(1), {
		stdio: "inherit",
		env: {
			...process.env,
			OPENAI_BASE_URL: getModelBaseUrl(pod, modelInfo.port),
			OPENAI_API_KEY: process.env.PI_API_KEY || "",
			OPENAI_MODEL: modelInfo.model,
			PI_POD: target,
		},
	});

	await new Promise<void>((resolve) => {
		child.on("error", (error) => {
			console.error(chalk.red(`Failed to start command: ${error.message}`));
			refreshTtl();
			process.exit(127);
			resolve();
		});

		child.on("exit", (code) => {
			// Refresh TTL after the command exits, even if it failed.
			refreshTtl();
			process.exit(code ?? 0);
			resolve();
		});
	});
};

// ─── Last ─────────────────────────────────────────────────────────────────────

export const nebiusLast = async (): Promise<void> => {
	const config = loadConfig();
	const lastServer = config.nebius?.lastServer;
	if (!lastServer) {
		console.log(chalk.yellow("No recent Nebius server found. Use 'warmup' or 'create' first."));
		return;
	}

	// Delegate to status for that target.
	console.log(chalk.bold(`Last server: '${lastServer}'`));
	const state = config.nebius?.servers[lastServer];
	if (!state) {
		console.error(chalk.red(`Server '${lastServer}' state is stale — run 'pi-pods nebius status' to verify.`));
		return;
	}

	console.log(`  Instance: ${chalk.bold(state.instanceId)}`);
	console.log(`  Model:    ${state.model}`);

	// Try to get remote status.
	try {
		const instance = await getInstance(state.instanceId);
		if (instance) {
			console.log(`  Status:   ${getStatusString(instance)}`);
			if (instance.publicIp) {
				console.log(`  Public IP: ${chalk.cyan(instance.publicIp)}`);
			}
		}
	} catch {
		// Ignore errors — state might be stale.
	}

	// Show TTL if set.
	if (state.ttlDeadline) {
		const now = Math.floor(Date.now() / 1000);
		const remaining = state.ttlDeadline - now;
		console.log(`  TTL:      ${remaining > 0 ? formatRemaining(remaining) : chalk.red("expired")}`);
	}
};

// ─── Internal helpers ────────────────────────────────────────────────────────

const waitForPublicIp = async (instanceId: string, maxAttempts: number): Promise<string> => {
	for (let i = 0; i < maxAttempts; i++) {
		try {
			const instance = await getInstance(instanceId);
			if (instance?.publicIp) {
				return instance.publicIp;
			}
		} catch {
			// Ignore errors during polling.
		}
		await new Promise((resolve) => setTimeout(resolve, 5000));
	}
	return "";
};
