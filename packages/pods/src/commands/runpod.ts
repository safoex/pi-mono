import chalk from "chalk";
import { loadConfig, saveConfig } from "../config.js";
import {
	type GpuType,
	getPod,
	listGpuTypes,
	listNetworkVolumes,
	type NetworkVolume,
	type PodInfo,
	RunPodApiError,
	stopPod,
	terminatePod,
} from "../runpod/client.js";
import { loadRunPodState, saveRunPodState } from "../runpod/state.js";
import { cancelTtl, formatRemaining, readTtlStatus } from "../runpod/ttl.js";
import { type WarmupFlags, warmup } from "../runpod/warmup.js";

const resolvePodName = (explicit?: string): string => {
	if (explicit) return explicit;
	const state = loadRunPodState();
	if (state.currentPodName) return state.currentPodName;
	return "runpod";
};

const getTrackedPodId = (name: string): string | null => {
	const config = loadConfig();
	const pod = config.pods[name];
	if (pod?.provider === "runpod" && pod.providerPodId) return pod.providerPodId;
	const state = loadRunPodState();
	if (state.currentPodName === name && state.currentPodId) return state.currentPodId;
	return null;
};

const handleApiError = (e: unknown): never => {
	if (e instanceof RunPodApiError) {
		console.error(chalk.red(`RunPod API: ${e.message}`));
		process.exit(1);
	}
	throw e;
};

// ─── Commands ──────────────────────────────────────────────────────────────

export const runpodWarmup = async (flags: WarmupFlags): Promise<void> => {
	try {
		await warmup(flags);
	} catch (e) {
		if (e instanceof RunPodApiError) {
			console.error(chalk.red(`\nRunPod API error: ${e.message}`));
		} else {
			console.error(chalk.red(`\nWarmup failed: ${(e as Error).message}`));
		}
		process.exit(1);
	}
};

export const runpodStop = async (name: string | undefined): Promise<void> => {
	const podName = resolvePodName(name);
	const id = getTrackedPodId(podName);
	if (!id) {
		console.error(chalk.red(`No RunPod pod tracked for '${podName}'. Run 'pi-pods runpod warmup' first.`));
		process.exit(1);
	}
	try {
		await stopPod(id);
		console.log(chalk.green(`✓ Pod ${id} is stopping (network volume retained).`));
	} catch (e) {
		handleApiError(e);
	}
};

export const runpodDestroy = async (name: string | undefined, yes: boolean): Promise<void> => {
	const podName = resolvePodName(name);
	const id = getTrackedPodId(podName);
	if (!id) {
		console.error(chalk.red(`No RunPod pod tracked for '${podName}'.`));
		process.exit(1);
	}
	if (!yes) {
		console.log(chalk.yellow(`This will TERMINATE pod ${id}. Network volume data is preserved.`));
		console.log(chalk.yellow("Re-run with --yes to confirm."));
		process.exit(1);
	}
	try {
		await terminatePod(id);
		console.log(chalk.green(`✓ Pod ${id} terminated.`));
	} catch (e) {
		handleApiError(e);
	}

	const state = loadRunPodState();
	if (state.currentPodId === id) {
		state.currentPodId = undefined;
		state.currentPodName = undefined;
		saveRunPodState(state);
	}
	const config = loadConfig();
	const pod = config.pods[podName];
	if (pod?.provider === "runpod" && pod.providerPodId === id) {
		pod.providerPodId = undefined;
		saveConfig(config);
	}
};

export const runpodStatus = async (name: string | undefined): Promise<void> => {
	const podName = resolvePodName(name);
	const id = getTrackedPodId(podName);
	if (!id) {
		console.log(chalk.gray("No RunPod pod currently tracked."));
		return;
	}

	let info: PodInfo | null;
	try {
		info = await getPod(id);
	} catch (e) {
		handleApiError(e);
		return;
	}
	if (!info) {
		console.log(chalk.yellow(`Pod ${id} not found on RunPod. Local state may be stale.`));
		return;
	}

	const config = loadConfig();
	const pod = config.pods[podName];

	console.log(chalk.bold(`Pod '${podName}' (${info.id})`));
	console.log(`  Status:    ${formatStatus(info.desiredStatus)}`);
	console.log(`  Image:     ${info.imageName ?? "—"}`);
	if (info.runtime?.uptimeInSeconds != null) {
		console.log(`  Uptime:    ${formatRemaining(info.runtime.uptimeInSeconds).replace("expired", "—")}`);
	}
	if (info.costPerHr != null) {
		console.log(`  Cost:      $${info.costPerHr.toFixed(3)}/hr`);
	}
	if (pod?.ssh) {
		console.log(`  SSH:       ${pod.ssh}`);
		const ttl = await readTtlStatus(pod.ssh).catch(() => null);
		if (ttl) {
			const label = ttl.remaining > 0 ? chalk.cyan(formatRemaining(ttl.remaining)) : chalk.red("expired");
			console.log(`  TTL:       ${label}`);
		} else {
			console.log(`  TTL:       ${chalk.gray("none")}`);
		}
	}
};

const formatStatus = (s: string): string => {
	if (s === "RUNNING") return chalk.green(s);
	if (s === "EXITED") return chalk.yellow(s);
	if (s === "TERMINATED" || s === "DEAD") return chalk.red(s);
	return s;
};

export const runpodListGpus = async (availableOnly: boolean): Promise<void> => {
	let types: GpuType[];
	try {
		types = await listGpuTypes();
	} catch (e) {
		handleApiError(e);
		return;
	}
	const filtered = availableOnly ? types.filter((t) => t.lowestPrice?.uninterruptablePrice != null) : types;
	filtered.sort((a, b) => (a.lowestPrice?.uninterruptablePrice ?? 999) - (b.lowestPrice?.uninterruptablePrice ?? 999));
	for (const t of filtered) {
		const price = t.lowestPrice?.uninterruptablePrice;
		const spot = t.lowestPrice?.minimumBidPrice;
		const cloud = [t.secureCloud ? "secure" : null, t.communityCloud ? "community" : null].filter(Boolean).join("/");
		console.log(
			`  ${chalk.bold(t.displayName.padEnd(36))}  ${String(t.memoryInGb).padStart(3)}GB  ${cloud.padEnd(16)}  ${
				price != null ? `$${price.toFixed(3)}/hr` : chalk.gray("unavailable")
			}${spot != null ? chalk.gray(` (spot $${spot.toFixed(3)})`) : ""}`,
		);
		console.log(chalk.gray(`    id: ${t.id}`));
	}
};

export const runpodListVolumes = async (): Promise<void> => {
	let vols: NetworkVolume[];
	try {
		vols = await listNetworkVolumes();
	} catch (e) {
		handleApiError(e);
		return;
	}
	if (!vols.length) {
		console.log(chalk.gray("No network volumes. Create one at https://runpod.io/console/user/storage"));
		return;
	}
	for (const v of vols) {
		console.log(`  ${chalk.bold(v.id)}  ${v.name.padEnd(24)}  ${v.size}GB  dc: ${v.dataCenterId}`);
	}
};

export const runpodTtlCancel = async (name: string | undefined): Promise<void> => {
	const podName = resolvePodName(name);
	const config = loadConfig();
	const pod = config.pods[podName];
	if (!pod?.ssh) {
		console.error(chalk.red(`No SSH info for pod '${podName}'.`));
		process.exit(1);
	}
	const cancelled = await cancelTtl(pod.ssh);
	console.log(cancelled ? chalk.green("✓ TTL watchdog cancelled") : chalk.gray("No TTL watchdog was running"));
};

export const runpodShowConfig = (): void => {
	const state = loadRunPodState();
	if (!state.lastConfig || Object.keys(state.lastConfig).length === 0) {
		console.log(chalk.gray("No saved runpod config yet. Run `pi-pods runpod warmup --gpu ... --volume ...` first."));
		return;
	}
	console.log(JSON.stringify({ lastConfig: state.lastConfig, currentPodId: state.currentPodId }, null, 2));
};
