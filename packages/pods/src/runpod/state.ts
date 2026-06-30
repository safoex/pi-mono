import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { loadConfig, saveConfig } from "../config.js";
import type { RunPodConfig, RunPodState } from "../types.js";

const DEFAULTS: Pick<RunPodConfig, "disk" | "image" | "cloud" | "spot" | "vllmBuild"> = {
	disk: 50,
	image: "runpod/pytorch:2.4.0-py3.11-cuda12.4.1-devel-ubuntu22.04",
	cloud: "secure",
	spot: false,
	vllmBuild: "release",
};

export const loadRunPodState = (): RunPodState => {
	const config = loadConfig();
	return config.runpod ?? { lastConfig: {} };
};

export const saveRunPodState = (state: RunPodState): void => {
	const config = loadConfig();
	config.runpod = state;
	saveConfig(config);
};

/**
 * Merge flags (from command line) over saved lastConfig over defaults.
 * Returns a fully-populated RunPodConfig once required fields are present,
 * or null if a required field (gpu, volume) is still missing.
 */
export const mergeConfig = (
	flags: Partial<RunPodConfig>,
	saved: Partial<RunPodConfig>,
): { config: RunPodConfig | null; missing: string[] } => {
	const merged: Partial<RunPodConfig> = {
		...DEFAULTS,
		...saved,
		...Object.fromEntries(Object.entries(flags).filter(([, v]) => v !== undefined)),
	};

	const missing: string[] = [];
	if (!merged.gpu) missing.push("--gpu");
	if (!merged.volume) missing.push("--volume");

	if (missing.length) return { config: null, missing };

	return {
		config: {
			gpu: merged.gpu!,
			volume: merged.volume!,
			model: merged.model,
			modelName: merged.modelName,
			ttl: merged.ttl,
			disk: merged.disk ?? DEFAULTS.disk,
			image: merged.image ?? DEFAULTS.image,
			cloud: merged.cloud ?? DEFAULTS.cloud,
			spot: merged.spot ?? DEFAULTS.spot,
			vllmBuild: merged.vllmBuild ?? DEFAULTS.vllmBuild,
			vllmArgs: merged.vllmArgs,
			lmcache: merged.lmcache,
			lmcacheDiskSize: merged.lmcacheDiskSize,
		},
		missing: [],
	};
};

// ─── File lock at ~/.pi/runpod.lock ─────────────────────────────────────────

const getLockPath = (): string => {
	const dir = process.env.PI_CONFIG_DIR || join(homedir(), ".pi");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return join(dir, "runpod.lock");
};

const isPidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

export const acquireLock = (): void => {
	const path = getLockPath();
	if (existsSync(path)) {
		const existing = parseInt(readFileSync(path, "utf-8").trim(), 10);
		if (Number.isFinite(existing) && isPidAlive(existing)) {
			throw new Error(
				`Another pi-pods runpod command is running (pid ${existing}). If that's wrong, delete ${path} and retry.`,
			);
		}
	}
	writeFileSync(path, String(process.pid));
};

export const releaseLock = (): void => {
	const path = getLockPath();
	try {
		if (existsSync(path)) unlinkSync(path);
	} catch {
		// best effort
	}
};
