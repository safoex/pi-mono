import chalk from "chalk";
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";
import { startModel } from "../commands/models.js";
import { loadConfig, saveConfig } from "../config.js";
import { scpFile, sshExec, sshExecStream } from "../ssh.js";
import type { GPU, Pod, RunPodConfig } from "../types.js";
import {
	createPod,
	type GpuType,
	getApiKey,
	getPod,
	listGpuTypes,
	type PodInfo,
	type RunPodApiError,
	resumeBidPod,
	resumePod,
	terminatePod,
} from "./client.js";
import { acquireLock, loadRunPodState, mergeConfig, releaseLock, saveRunPodState } from "./state.js";
import { installTtl, parseDuration } from "./ttl.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const VOLUME_MOUNT_PATH = "/runpod-volume";
const SETUP_MARKER = `${VOLUME_MOUNT_PATH}/.pi_setup_done`;
const SETUP_SCRIPT_PATH = join(__dirname, "../../scripts/pod_setup.sh");

export interface WarmupFlags extends Partial<RunPodConfig> {
	name?: string;
	memory?: string;
	context?: string;
	modelGpus?: number;
	yes?: boolean;
	noModel?: boolean;
	forceSetup?: boolean;
}

export const warmup = async (flags: WarmupFlags): Promise<void> => {
	acquireLock();
	try {
		// Sanity-check env for model load stage (HF_TOKEN + PI_API_KEY), even if --no-model,
		// because pod_setup.sh needs both on first run.
		const hfToken = process.env.HF_TOKEN;
		const piApiKey = process.env.PI_API_KEY;
		if (!hfToken || !piApiKey) {
			throw new Error(
				"HF_TOKEN and PI_API_KEY must be set.\n  export HF_TOKEN=hf_xxx\n  export PI_API_KEY=any-secret",
			);
		}

		const apiKey = getApiKey();
		const state = loadRunPodState();
		const podName = flags.name ?? state.currentPodName ?? "runpod";

		// Handle a prior mid-flight failure before we do anything else.
		if (state.pendingPodId === "creating") {
			console.log(chalk.yellow("\n⚠  Found a stale pending create marker from a previous interrupted warmup."));
			console.log(chalk.gray("   Clearing local RunPod pending state and continuing."));
			state.pendingPodId = undefined;
			saveRunPodState(state);
		} else if (state.pendingPodId && state.pendingPodId !== state.currentPodId) {
			console.log(
				chalk.yellow(`\n⚠  Found a pending pod from a previous interrupted warmup: ${state.pendingPodId}`),
			);
			const answer = await prompt("Terminate it to avoid further charges? [Y/n] ");
			if (answer === "" || answer.toLowerCase().startsWith("y")) {
				try {
					await terminatePod(state.pendingPodId);
					console.log(chalk.green(`✓ Terminated ${state.pendingPodId}`));
				} catch (e) {
					console.log(chalk.yellow(`  Could not terminate (may already be gone): ${(e as Error).message}`));
				}
			}
			state.pendingPodId = undefined;
			saveRunPodState(state);
		}

		// Merge flag overrides with saved last-used config.
		const merged = mergeConfig(asConfigInput(flags), state.lastConfig);
		if (!merged.config) {
			throw new Error(
				`Missing required option(s): ${merged.missing.join(", ")}.\n` +
					`First run must pass at least --gpu and --volume. After that they're remembered.\n` +
					`Hint: pi-pods runpod gpus / volumes to list available values.`,
			);
		}
		const cfg = merged.config;
		const gpuType = await resolveGpuType(cfg.gpu);

		const publicKey = readSshPubkey();

		// Decide: reuse/resume an existing pod, or create a new one.
		let podInfo: PodInfo;
		if (state.currentPodId) {
			const existing = await getPod(state.currentPodId).catch(() => null);
			if (!existing || existing.desiredStatus === "TERMINATED" || existing.desiredStatus === "DEAD") {
				console.log(chalk.gray(`Previous pod ${state.currentPodId} is gone — provisioning a new one.`));
				state.currentPodId = undefined;
				state.currentPodName = undefined;
				saveRunPodState(state);
				await confirmCost(cfg, gpuType, flags.yes ?? false);
				podInfo = await createAndTrack(cfg, gpuType, publicKey, podName, state);
			} else if (existing.desiredStatus === "RUNNING") {
				console.log(chalk.green(`✓ Reusing running pod ${existing.id}`));
				podInfo = existing;
			} else {
				console.log(chalk.gray(`Pod ${existing.id} is ${existing.desiredStatus} — resuming...`));
				if (cfg.spot) {
					await resumeBidPod(existing.id, 1, resolveSpotBid(gpuType));
				} else {
					await resumePod(existing.id, 1);
				}
				podInfo = existing;
			}
		} else {
			await confirmCost(cfg, gpuType, flags.yes ?? false);
			podInfo = await createAndTrack(cfg, gpuType, publicKey, podName, state);
		}

		// Wait until the pod exposes SSH on port 22, then build the ssh command.
		const sshCmd = await waitForSshReady(podInfo.id);
		console.log(chalk.green(`✓ SSH ready: ${sshCmd}`));

		// Register (or refresh) the Pod entry in ~/.pi/pods.json so existing
		// pi-pods commands (start/list/agent/ssh) work transparently.
		const config = loadConfig();
		const prior = config.pods[podName];
		const podEntry: Pod = {
			ssh: sshCmd,
			gpus: prior?.gpus ?? [],
			models: prior?.models ?? {},
			modelsPath: VOLUME_MOUNT_PATH,
			vllmVersion: prior?.vllmVersion ?? cfg.vllmBuild ?? "release",
			provider: "runpod",
			providerPodId: podInfo.id,
			setupComplete: prior?.setupComplete,
			setupScriptHash: prior?.setupScriptHash,
		};
		config.pods[podName] = podEntry;
		config.active = podName;
		saveConfig(config);

		// First-time (or script-version-changed) setup.
		const setupNeeded = flags.forceSetup || !(await setupMatches(sshCmd, cfg.vllmBuild ?? "release"));
		if (setupNeeded) {
			await runPodSetup(sshCmd, podName, hfToken, piApiKey, cfg.vllmBuild ?? "release");
		} else {
			console.log(chalk.gray("✓ pod_setup.sh already run on this volume — skipping"));
			if (!podEntry.gpus.length) {
				await refreshPodMetadata(sshCmd, podName, cfg.vllmBuild ?? "release");
			}
		}

		// Commit state + lastConfig now that the pod is live.
		const finalState = loadRunPodState();
		finalState.currentPodId = podInfo.id;
		finalState.currentPodName = podName;
		finalState.pendingPodId = undefined;
		finalState.lastConfig = {
			gpu: gpuType.id,
			volume: cfg.volume,
			model: cfg.model,
			modelName: cfg.modelName,
			ttl: cfg.ttl,
			disk: cfg.disk,
			image: cfg.image,
			cloud: cfg.cloud,
			spot: cfg.spot,
			vllmBuild: cfg.vllmBuild,
			vllmArgs: cfg.vllmArgs,
		};
		saveRunPodState(finalState);
		console.log(
			chalk.gray(
				`Deployment: ${JSON.stringify({
					provider: "runpod",
					name: podName,
					podId: podInfo.id,
					gpu: { id: gpuType.id, displayName: gpuType.displayName },
					volume: cfg.volume,
					image: cfg.image,
					cloud: cfg.cloud,
					spot: cfg.spot,
					ttl: cfg.ttl ?? null,
					vllmBuild: cfg.vllmBuild ?? null,
					vllmArgs: cfg.vllmArgs ?? [],
					model: cfg.model ?? null,
					modelName: cfg.modelName ?? null,
				})}`,
			),
		);

		// Load model if requested.
		if (cfg.model && !flags.noModel) {
			const modelName = cfg.modelName || derivedModelName(cfg.model);
			const currentConfig = loadConfig();
			const registeredModel = currentConfig.pods[podName]?.models[modelName];
			if (registeredModel) {
				const alive = await isRemoteProcessAlive(sshCmd, registeredModel.pid);
				if (alive) {
					console.log(
						chalk.yellow(
							`Model '${modelName}' already registered on pod '${podName}'. Skipping start (stop it first if you want a clean restart).`,
						),
					);
				} else {
					console.log(
						chalk.yellow(
							`Model '${modelName}' is registered on pod '${podName}', but PID ${registeredModel.pid} is gone. Removing stale entry and restarting.`,
						),
					);
					delete currentConfig.pods[podName].models[modelName];
					saveConfig(currentConfig);
					console.log(chalk.cyan(`\nStarting model '${modelName}' (${cfg.model})...`));
					await startModel(cfg.model, modelName, {
						pod: podName,
						memory: flags.memory,
						context: flags.context,
						gpus: flags.modelGpus,
						vllmArgs: cfg.vllmArgs,
					});
				}
			} else {
				console.log(chalk.cyan(`\nStarting model '${modelName}' (${cfg.model})...`));
				await startModel(cfg.model, modelName, {
					pod: podName,
					memory: flags.memory,
					context: flags.context,
					gpus: flags.modelGpus,
					vllmArgs: cfg.vllmArgs,
				});
			}
		} else if (!cfg.model) {
			console.log(
				chalk.gray("No --model specified — provisioning only. Use `pi-pods start <model> --name <n>` to load one."),
			);
		}

		// TTL watchdog — arm it after the model is live so the deadline reflects usable time.
		if (cfg.ttl) {
			const seconds = parseDuration(cfg.ttl);
			console.log(chalk.cyan(`Installing TTL watchdog: auto-pause in ${cfg.ttl} (${seconds}s)`));
			await installTtl(sshCmd, podInfo.id, seconds, apiKey);
		}

		console.log(chalk.green(`\n✓ Warmup complete. Pod: ${podName} (${podInfo.id})`));
	} finally {
		releaseLock();
	}
};

// ─── Helpers ────────────────────────────────────────────────────────────────

const asConfigInput = (flags: WarmupFlags): Partial<RunPodConfig> => ({
	gpu: flags.gpu,
	volume: flags.volume,
	model: flags.model,
	modelName: flags.modelName,
	ttl: flags.ttl,
	disk: flags.disk,
	image: flags.image,
	cloud: flags.cloud,
	spot: flags.spot,
	vllmBuild: flags.vllmBuild,
	vllmArgs: flags.vllmArgs,
});

const readSshPubkey = (): string => {
	const candidates = [".ssh/id_ed25519.pub", ".ssh/id_rsa.pub"];
	for (const rel of candidates) {
		const p = join(homedir(), rel);
		if (existsSync(p)) return readFileSync(p, "utf-8").trim();
	}
	throw new Error(
		`No SSH public key found at ~/.ssh/id_ed25519.pub or ~/.ssh/id_rsa.pub.\n` +
			`Generate one first: ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519`,
	);
};

const confirmCost = async (cfg: RunPodConfig, gpuType: GpuType, skipConfirm: boolean): Promise<void> => {
	const hourly = cfg.spot
		? (gpuType.lowestPrice?.minimumBidPrice ?? gpuType.lowestPrice?.uninterruptablePrice ?? null)
		: (gpuType.lowestPrice?.uninterruptablePrice ?? null);

	const summary = [
		chalk.bold("Creating RunPod pod:"),
		`  GPU:     ${gpuType.displayName} (${gpuType.id})`,
		`  Cloud:   ${cfg.cloud}${cfg.spot ? " (spot/interruptible)" : ""}`,
		`  Volume:  ${cfg.volume} mounted at ${VOLUME_MOUNT_PATH}`,
		`  Disk:    ${cfg.disk} GB`,
		`  Image:   ${cfg.image}`,
		`  TTL:     ${cfg.ttl ?? chalk.yellow("none (pod will run until manually stopped)")}`,
		`  Model:   ${cfg.model ?? "(none — provision only)"}`,
	];
	if (hourly != null) {
		summary.push(`  Est.:    $${hourly.toFixed(3)}/hr (~ $${(hourly * 24).toFixed(2)}/day)`);
	}
	console.log(summary.join("\n"));

	const daily = hourly != null ? hourly * 24 : 0;
	if (skipConfirm) return;
	if (hourly == null || daily >= 50) {
		const answer = await prompt(`\nProceed? [y/N] `);
		if (!answer.toLowerCase().startsWith("y")) {
			throw new Error("Cancelled by user.");
		}
	}
};

const createAndTrack = async (
	cfg: RunPodConfig,
	gpuType: GpuType,
	publicKey: string,
	podName: string,
	state: ReturnType<typeof loadRunPodState>,
): Promise<PodInfo> => {
	// Mark pendingPodId = "creating" so a crash before we get the real ID still leaves
	// a breadcrumb telling us to investigate.
	state.pendingPodId = "creating";
	saveRunPodState(state);

	const input = {
		name: `pi-${podName}`,
		imageName: cfg.image,
		gpuTypeId: gpuType.id,
		gpuCount: 1,
		cloudType: (cfg.cloud === "community" ? "COMMUNITY" : "SECURE") as "COMMUNITY" | "SECURE",
		containerDiskInGb: cfg.disk,
		volumeInGb: 0,
		networkVolumeId: cfg.volume,
		volumeMountPath: VOLUME_MOUNT_PATH,
		ports: "22/tcp,8888/http",
		env: { PUBLIC_KEY: publicKey, JUPYTER_PASSWORD: "" },
		startSsh: true,
		supportPublicIp: true,
		interruptible: cfg.spot,
		bidPerGpu: cfg.spot ? resolveSpotBid(gpuType) : undefined,
	};

	console.log(chalk.cyan("Creating pod via RunPod API..."));
	let created: { id: string };
	try {
		created = await createPod(input);
	} catch (e) {
		const err = e as RunPodApiError;
		if (err.code === "NO_AVAILABLE_MACHINES") {
			console.error(chalk.red(err.message));
			console.error(chalk.gray("\nHint: pi-pods runpod gpus --available-only"));
		}
		state.pendingPodId = undefined;
		saveRunPodState(state);
		throw e;
	}

	state.pendingPodId = created.id;
	saveRunPodState(state);
	console.log(chalk.green(`✓ Pod created: ${created.id}`));

	// Poll briefly for initial info; runtime will come up later in waitForSshReady.
	for (let i = 0; i < 12; i++) {
		const info = await getPod(created.id).catch(() => null);
		if (info) return info;
		await sleep(2500);
	}
	throw new Error(`Pod ${created.id} created but details are not retrievable. Check https://runpod.io/console/pods`);
};

const waitForSshReady = async (podId: string): Promise<string> => {
	const start = Date.now();
	const budgetMs = 4 * 60 * 1000;
	let delay = 1000;
	console.log(chalk.cyan("Waiting for SSH to become available (up to 4 min)..."));

	while (Date.now() - start < budgetMs) {
		const info = await getPod(podId).catch(() => null);
		if (info?.runtime?.ports) {
			const ssh = info.runtime.ports.find((p) => p.privatePort === 22 && p.type === "tcp");
			if (ssh?.ip && ssh.publicPort) {
				const sshCmd = buildSshCmd(ssh.ip, ssh.publicPort);
				const probe = await sshExec(sshCmd, "echo ok");
				if (probe.exitCode === 0 && probe.stdout.includes("ok")) return sshCmd;
			}
		}
		await sleep(Math.min(delay, 10000));
		delay = Math.min(Math.round(delay * 1.6), 10000);
	}
	throw new Error(
		`Pod ${podId} did not become SSH-ready within 4 minutes. Check https://runpod.io/console/pods for status.`,
	);
};

const buildSshCmd = (ip: string, port: number): string =>
	`ssh -p ${port} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 root@${ip}`;

const setupMatches = async (sshCmd: string, vllmBuild: "release" | "nightly" | "gpt-oss"): Promise<boolean> => {
	const localHash = sha256File(SETUP_SCRIPT_PATH);
	const res = await sshExec(
		sshCmd,
		`if [ -f /root/venv/bin/activate ] && [ -f ${SETUP_MARKER} ]; then cat ${SETUP_MARKER}; fi`,
	);
	const remote = res.stdout.trim();
	if (remote.length === 0) return false;
	if (remote === localHash) return vllmBuild === "release";
	return remote === buildSetupMarker(localHash, vllmBuild);
};

const runPodSetup = async (
	sshCmd: string,
	podName: string,
	hfToken: string,
	piApiKey: string,
	vllmBuild: "release" | "nightly" | "gpt-oss",
): Promise<void> => {
	console.log(chalk.cyan("\nRunning pod_setup.sh (first time on this volume — 2-5 min)..."));
	const ok = await scpFile(sshCmd, SETUP_SCRIPT_PATH, "/tmp/pod_setup.sh");
	if (!ok) throw new Error("Failed to upload pod_setup.sh");

	// pod_setup.sh requires --models-path; we always use the volume mount.
	const setupCmd =
		`bash /tmp/pod_setup.sh --models-path '${VOLUME_MOUNT_PATH}'` +
		` --hf-token '${hfToken}' --vllm-api-key '${piApiKey}' --vllm '${vllmBuild}'`;
	const exitCode = await sshExecStream(sshCmd, setupCmd, { forceTTY: true, keepAlive: true });
	if (exitCode !== 0) throw new Error("pod_setup.sh failed — see output above");

	// Write setup marker with script SHA so we can skip next time.
	const localHash = sha256File(SETUP_SCRIPT_PATH);
	const marker = buildSetupMarker(localHash, vllmBuild);
	const mark = await sshExec(sshCmd, `echo -n '${marker}' > ${SETUP_MARKER}`);
	if (mark.exitCode !== 0) {
		console.log(chalk.yellow("⚠ Could not write setup marker — next warmup will re-run setup"));
	}

	const gpus = await refreshPodMetadata(sshCmd, podName, vllmBuild);
	const config = loadConfig();
	const pod = config.pods[podName];
	if (pod) {
		pod.setupComplete = true;
		pod.setupScriptHash = localHash;
		saveConfig(config);
	}
	console.log(chalk.green(`✓ Setup complete. Detected ${gpus.length} GPU(s).`));
};

const refreshPodMetadata = async (
	sshCmd: string,
	podName: string,
	vllmBuild: "release" | "nightly" | "gpt-oss",
): Promise<GPU[]> => {
	const gpus = await detectGpus(sshCmd);
	const config = loadConfig();
	const pod = config.pods[podName];
	if (pod) {
		pod.gpus = gpus;
		pod.vllmVersion = vllmBuild;
		saveConfig(config);
	}
	return gpus;
};

const detectGpus = async (sshCmd: string): Promise<GPU[]> => {
	const gpuResult = await sshExec(sshCmd, "nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader");
	const gpus: GPU[] = [];
	if (gpuResult.exitCode !== 0 || !gpuResult.stdout) {
		return gpus;
	}
	for (const line of gpuResult.stdout.trim().split("\n")) {
		const [id, name, memory] = line.split(",").map((s) => s.trim());
		if (id !== undefined) {
			gpus.push({ id: parseInt(id, 10), name: name || "Unknown", memory: memory || "Unknown" });
		}
	}
	return gpus;
};

const isRemoteProcessAlive = async (sshCmd: string, pid: number): Promise<boolean> => {
	const result = await sshExec(sshCmd, `ps -p ${pid} -o pid=`);
	return result.exitCode === 0 && result.stdout.trim().length > 0;
};

const resolveGpuType = async (input: string): Promise<GpuType> => {
	const gpu = input.trim();
	const types = await listGpuTypes();
	const exact = types.find((type) => type.id === gpu || type.displayName === gpu);
	if (exact) return exact;
	const fold = gpu.toLowerCase();
	const insensitive = types.find((type) => type.id.toLowerCase() === fold || type.displayName.toLowerCase() === fold);
	if (insensitive) return insensitive;
	throw new Error(`Unknown RunPod GPU type '${input}'. Use 'pi-pods runpod gpus' to list valid ids.`);
};

const resolveSpotBid = (gpuType: GpuType): number => {
	const bid = gpuType.lowestPrice?.minimumBidPrice;
	if (bid == null) {
		throw new Error(
			`Spot pricing is unavailable for GPU type '${gpuType.displayName}'. Omit --spot or choose another GPU.`,
		);
	}
	return bid;
};

const sha256File = (path: string): string => {
	const content = readFileSync(path);
	return createHash("sha256").update(content).digest("hex");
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

const buildSetupMarker = (hash: string, vllmBuild: "release" | "nightly" | "gpt-oss"): string => `${hash}:${vllmBuild}`;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const prompt = (q: string): Promise<string> =>
	new Promise((resolve) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		rl.question(q, (ans) => {
			rl.close();
			resolve(ans.trim());
		});
	});
