import { randomUUID } from "crypto";
import { readFileSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { loadConfig, saveConfig } from "../config.js";
import { scpFile, sshExec } from "../ssh.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Non-interactive model start for Nebius servers.
 * Uploads model_run.sh, starts the model, updates pod config, returns PID.
 */
export interface ModelStartOptions {
	sshCmd: string;
	modelId: string;
	modelName: string;
	podName: string;
	vllmArgs?: string[];
	memory?: string;
	context?: string;
	modelGpus?: number;
	vllmBuild?: "release" | "nightly" | "gpt-oss";
}

export const startRemoteModel = async (opts: ModelStartOptions): Promise<number> => {
	const config = loadConfig();
	const pod = config.pods[opts.podName];
	if (!pod) {
		throw new Error(`Pod '${opts.podName}' not found.`);
	}

	if (!pod.modelsPath) {
		throw new Error(`Pod '${opts.podName}' does not have a models path configured`);
	}

	// Select GPUs.
	const availableGpus = pod.gpus.length > 0 ? pod.gpus.map((g) => g.id) : [];
	if (opts.modelGpus && availableGpus.length > 0 && opts.modelGpus > availableGpus.length) {
		throw new Error(
			`Requested ${opts.modelGpus} GPU(s), but only ${availableGpus.length} detected on '${opts.podName}'.`,
		);
	}
	const gpus = opts.modelGpus ? availableGpus.slice(0, opts.modelGpus) : availableGpus;

	// Determine port.
	const port = 8001 + Object.keys(pod.models || {}).length * 2;

	// Build vLLM args from flags.
	const vllmArgs: string[] = opts.vllmArgs ? [...opts.vllmArgs] : [];
	if (opts.memory) {
		const fraction = parseFloat(opts.memory.replace("%", "")) / 100;
		const existingIdx = vllmArgs.findIndex((a) => a.startsWith("--gpu-memory-utilization"));
		if (existingIdx !== -1) {
			vllmArgs.splice(existingIdx, 2);
		}
		vllmArgs.push("--gpu-memory-utilization", String(fraction));
	}
	if (opts.context) {
		const contextSizes: Record<string, number> = {
			"4k": 4096,
			"8k": 8192,
			"16k": 16384,
			"32k": 32768,
			"64k": 65536,
			"128k": 131072,
		};
		const maxTokens = contextSizes[opts.context] ?? parseInt(opts.context, 10);
		const existingIdx = vllmArgs.findIndex((a) => a.startsWith("--max-model-len"));
		if (existingIdx !== -1) {
			vllmArgs.splice(existingIdx, 2);
		}
		vllmArgs.push("--max-model-len", String(maxTokens));
	}

	// Read and customize model_run.sh script.
	const scriptPath = join(__dirname, "../../scripts/model_run.sh");
	let scriptContent = readFileSync(scriptPath, "utf-8");
	scriptContent = scriptContent
		.replace("{{MODEL_ID}}", opts.modelId)
		.replace("{{NAME}}", opts.modelName)
		.replace("{{PORT}}", String(port))
		.replace("{{VLLM_ARGS}}", vllmArgs.join(" "));

	// Write script to temp file, then scp.
	const tmpScriptPath = join("/tmp", `model_run_${opts.modelName}_${randomUUID()}.sh`);
	try {
		writeFileSync(tmpScriptPath, scriptContent);

		// Upload script.
		const uploadOk = await scpFile(opts.sshCmd, tmpScriptPath, `/tmp/model_run_${opts.modelName}.sh`);
		if (!uploadOk) throw new Error("Failed to upload model_run.sh");
		const chmodResult = await sshExec(opts.sshCmd, `chmod +x /tmp/model_run_${opts.modelName}.sh`);
		if (chmodResult.exitCode !== 0) throw new Error("Failed to mark model_run.sh executable");

		// Prepare environment.
		const env = [
			`HF_TOKEN='${process.env.HF_TOKEN}'`,
			`PI_API_KEY='${process.env.PI_API_KEY}'`,
			`HF_HUB_ENABLE_HF_TRANSFER=1`,
			`VLLM_NO_USAGE_STATS=1`,
			`PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`,
			`FORCE_COLOR=1`,
			`TERM=xterm-256color`,
			...(gpus.length > 0 ? [`CUDA_VISIBLE_DEVICES=${gpus.join(",")}`] : []),
		]
			.map((e) => `export ${e}`)
			.join("\n");

		// Start the model.
		const startCmd = `
			${env}
			mkdir -p ~/.vllm_logs
			cat > /tmp/model_wrapper_${opts.modelName}.sh << 'WRAPPER'
#!/bin/bash
script -e -q -f -c "/tmp/model_run_${opts.modelName}.sh" ~/.vllm_logs/${opts.modelName}.log
exit_code=$?
echo "Script exited with code $exit_code" >> ~/.vllm_logs/${opts.modelName}.log
exit $exit_code
WRAPPER
			chmod +x /tmp/model_wrapper_${opts.modelName}.sh
			nohup /tmp/model_wrapper_${opts.modelName}.sh </dev/null >/dev/null 2>&1 &
			echo $!
			exit 0
		`;

		const pidResult = await sshExec(opts.sshCmd, startCmd);
		const pid = parseInt(pidResult.stdout.trim(), 10);
		if (!pid) {
			throw new Error("Failed to start model runner");
		}

		// Save to config.
		const config = loadConfig();
		const currentPod = config.pods[opts.podName];
		if (currentPod) {
			currentPod.models = currentPod.models || {};
			currentPod.models[opts.modelName] = { model: opts.modelId, port, gpu: gpus, pid };
			saveConfig(config);
		}

		console.log(`Model runner started with PID: ${pid}`);
		return pid;
	} finally {
		// Clean up temp file.
		try {
			unlinkSync(tmpScriptPath);
		} catch {
			// Ignore cleanup errors.
		}
	}
};

/**
 * Check if a remote process is alive.
 */
export const isRemoteProcessAlive = async (sshCmd: string, pid: number): Promise<boolean> => {
	const result = await sshExec(sshCmd, `ps -p ${pid} -o pid=`);
	return result.exitCode === 0 && result.stdout.trim().length > 0;
};

/**
 * Check if the model's /health endpoint responds.
 */
export const checkHealth = async (sshCmd: string, port: number): Promise<boolean> => {
	const result = await sshExec(
		sshCmd,
		`curl -s -f http://localhost:${port}/health >/dev/null 2>&1 && echo ok || echo dead`,
	);
	return result.stdout.trim() === "ok";
};
