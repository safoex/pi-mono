#!/usr/bin/env node
import chalk from "chalk";
import { spawn } from "child_process";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { listModels, showKnownModels, startModel, stopAllModels, stopModel, viewLogs } from "./commands/models.js";
import {
	type CreateServerFlags,
	createServer,
	type WarmupFlags as NebiusWarmupFlags,
	nebiusDestroy,
	nebiusLast,
	nebiusStatus,
	nebiusStop,
	nebiusWarmup,
	nebiusWith,
} from "./commands/nebius.js";
import { listPods, removePodCommand, setupPod, switchActivePod } from "./commands/pods.js";
import { promptModel } from "./commands/prompt.js";
import {
	runpodDestroy,
	runpodListGpus,
	runpodListVolumes,
	runpodShowConfig,
	runpodStatus,
	runpodStop,
	runpodTtlCancel,
	runpodWarmup,
} from "./commands/runpod.js";
import { getActivePod, loadConfig } from "./config.js";
import { findFreeLocalPort, getTunnelCommand } from "./connection.js";
import { reconcileTtls, watch } from "./nebius/ttl.js";
import type { WarmupFlags as RunPodWarmupFlags } from "./runpod/warmup.js";
import { sshExec, sshExecStream } from "./ssh.js";
import type { Pod } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const packageJson = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf-8"));

function printHelp() {
	console.log(`pi-pods v${packageJson.version} - Manage vLLM deployments on GPU pods

Pod Management:
  pi-pods pods setup <name> "<ssh>" --mount "<mount>"    Setup pod with mount command
    Options:
      --vllm release    Install latest vLLM release >=0.10.0 (default)
      --vllm nightly    Install vLLM nightly build (latest features)
      --vllm gpt-oss    Install vLLM 0.10.1+gptoss with PyTorch nightly (GPT-OSS only)
  pi-pods pods                                           List all pods (* = active)
  pi-pods pods active <name>                             Switch active pod
  pi-pods pods remove <name>                             Remove pod from local config
  pi-pods shell [<name>]                                 Open shell on pod (active or specified)
  pi-pods ssh [<name>] "<command>"                       Run SSH command on pod

RunPod Provisioning (requires RUNPOD_API_KEY):
  pi-pods runpod warmup [options]                        Provision/resume a RunPod pod, install TTL, load model
    --gpu <type>           GPU type id (e.g. "NVIDIA GeForce RTX 4090")
    --volume <id>          Network volume id
    --model <hf-id>        HuggingFace model to load after boot
    --model-name <name>    Local name for the model (defaults from --model)
    --ttl <dur>            Auto-pause window ("2h", "30m", "90s", "90")
    --disk <gb>            Container disk size (default: 50)
    --image <docker>       Docker image (default: runpod/pytorch CUDA 12.4)
    --name <pod-name>      Local pod registry name (default: "runpod")
    --cloud secure|community  Pod cloud type (default: secure)
    --spot                 Use spot/interruptible pods
    --vllm <build>         vLLM build: release | nightly | gpt-oss
    --vllm-arg <arg>       Repeatable custom arg passed to vllm serve
    --memory <percent>     Forwarded to model start
    --context <size>       Forwarded to model start
    --model-gpus <count>   Forwarded to model start
    --yes                  Skip cost confirmation
    --no-model             Provision only; skip model start
    --force-setup          Re-run pod_setup.sh even if marker matches
    All flags optional after first run — saved to ~/.pi/pods.json.
  pi-pods runpod stop [--name <n>]                       Pause pod (keeps volume, stops GPU billing)
  pi-pods runpod destroy [--name <n>] [--yes]            Terminate pod
  pi-pods runpod status [--name <n>]                     Show state, uptime, cost, TTL
  pi-pods runpod gpus [--available-only]                 List RunPod GPU types
  pi-pods runpod volumes                                 List your network volumes
  pi-pods runpod ttl-cancel [--name <n>]                 Kill the remote TTL watchdog
  pi-pods runpod config                                  Print saved last-used config

Nebius VM Provisioning (requires \`nebius\` CLI):
  pi-pods nebius create server <hf-model> --name <n> --platform <p> --preset <pre> --subnet-id <id>
    --image-id <id> | --image-family <family>            Create a Nebius VM
    Options:
      --ttl <dur>            Auto-pause window (default: "2h")
      --vllm <build>         vLLM build: release | nightly | gpt-oss
      --vllm-arg <arg>       Repeatable custom arg passed to vllm serve
      --memory <percent>     Forwarded to model start
      --context <size>       Forwarded to model start
      --model-gpus <count>   Forwarded to model start
      --parent-id <id>       Override default parent-id from config
      --user <user>          SSH user (default: root)
      --boot-disk <gb>       Boot disk size in GB (default: 500)
      --disk-type <type>     Disk type (default: network_ssd)
      --yes                  Skip any confirmation
      All flags optional after first run — saved to ~/.pi/pods.json.
  pi-pods nebius warmup [--name <n>] [--ttl <dur>] [--no-model] [--force-setup]  Warm up a server, start model
  pi-pods nebius with [--name <n>] -- <cmd>          Run local command with OpenAI env vars
  pi-pods nebius last                                  Show last-used server details
  pi-pods nebius status [--name <n>]                     Show server state, TTL, and model status
  pi-pods nebius stop [--name <n>]                       Stop the VM (preserves state)
  pi-pods nebius destroy [--name <n>] [--yes]            Destroy the VM and remove local state

Model Management:
  pi-pods start <model> --name <name> [options]          Start a model
    --memory <percent>   GPU memory allocation (30%, 50%, 90%)
    --context <size>     Context window (4k, 8k, 16k, 32k, 64k, 128k)
    --gpus <count>       Number of GPUs to use (predefined models only)
    --vllm <args...>     Pass remaining args to vLLM (ignores other options)
  pi-pods stop [<name>]                                  Stop model (or all if no name)
  pi-pods list                                           List running models
  pi-pods logs <name>                                    Stream model logs
  pi-pods tunnel <name> [--local-port <port>]            Open SSH tunnel to a model on the active pod
    --foreground         Keep the tunnel attached to this terminal
  pi-pods agent <name> ["<message>"...] [options]        Chat with model using agent & tools
  pi-pods agent <name> [options]                         Interactive chat mode
    --continue, -c       Continue previous session
    --json              Output as JSONL
    (All pi-agent options are supported)

  All model commands support --pod <name> to override the active pod.

Environment:
  HF_TOKEN         HuggingFace token for model downloads
  PI_API_KEY     API key for vLLM endpoints
  RUNPOD_API_KEY   RunPod API key (required for 'pi-pods runpod' commands)
  PI_CONFIG_DIR    Config directory (default: ~/.pi)`);
}

// Parse command line arguments
const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
	printHelp();
	process.exit(0);
}

if (args[0] === "--version" || args[0] === "-v") {
	console.log(packageJson.version);
	process.exit(0);
}

const command = args[0];
const subcommand = args[1];

// ─── Watcher mode (detached TTL watchdog) ─────────────────────────────────────

if (command === "--watcher" && args.length >= 3) {
	await watch(args);
	process.exit(0);
}

// Main command handler
try {
	// Handle "pi pods" commands
	if (command === "pods") {
		if (!subcommand) {
			// pi pods - list all pods
			listPods();
		} else if (subcommand === "setup") {
			// pi pods setup <name> "<ssh>" [--mount "<mount>"] [--models-path <path>] [--vllm release|nightly|gpt-oss]
			const name = args[2];
			const sshCmd = args[3];

			if (!name || !sshCmd) {
				console.error(
					'Usage: pi pods setup <name> "<ssh>" [--mount "<mount>"] [--models-path <path>] [--vllm release|nightly|gpt-oss]',
				);
				process.exit(1);
			}

			// Parse options
			const options: { mount?: string; modelsPath?: string; vllm?: "release" | "nightly" | "gpt-oss" } = {};
			for (let i = 4; i < args.length; i++) {
				if (args[i] === "--mount" && i + 1 < args.length) {
					options.mount = args[i + 1];
					i++;
				} else if (args[i] === "--models-path" && i + 1 < args.length) {
					options.modelsPath = args[i + 1];
					i++;
				} else if (args[i] === "--vllm" && i + 1 < args.length) {
					const vllmType = args[i + 1];
					if (vllmType === "release" || vllmType === "nightly" || vllmType === "gpt-oss") {
						options.vllm = vllmType;
					} else {
						console.error(chalk.red(`Invalid vLLM type: ${vllmType}`));
						console.error("Valid options: release, nightly, gpt-oss");
						process.exit(1);
					}
					i++;
				}
			}

			// If --mount provided but no --models-path, try to extract path from mount command
			if (options.mount && !options.modelsPath) {
				// Extract last part of mount command as models path
				const parts = options.mount.trim().split(" ");
				const lastPart = parts[parts.length - 1];
				if (lastPart?.startsWith("/")) {
					options.modelsPath = lastPart;
				}
			}

			await setupPod(name, sshCmd, options);
		} else if (subcommand === "active") {
			// pi pods active <name>
			const name = args[2];
			if (!name) {
				console.error("Usage: pi pods active <name>");
				process.exit(1);
			}
			switchActivePod(name);
		} else if (subcommand === "remove") {
			// pi pods remove <name>
			const name = args[2];
			if (!name) {
				console.error("Usage: pi pods remove <name>");
				process.exit(1);
			}
			removePodCommand(name);
		} else {
			console.error(`Unknown pods subcommand: ${subcommand}`);
			process.exit(1);
		}
	} else if (command === "runpod") {
		if (!subcommand || subcommand === "--help" || subcommand === "-h") {
			printHelp();
			process.exit(0);
		}

		if (subcommand === "warmup") {
			const flags: RunPodWarmupFlags = {};
			for (let i = 2; i < args.length; i++) {
				const a = args[i];
				const next = args[i + 1];
				if (a === "--gpu" && next !== undefined) {
					flags.gpu = next;
					i++;
				} else if (a === "--volume" && next !== undefined) {
					flags.volume = next;
					i++;
				} else if (a === "--model" && next !== undefined) {
					flags.model = next;
					i++;
				} else if (a === "--model-name" && next !== undefined) {
					flags.modelName = next;
					i++;
				} else if (a === "--ttl" && next !== undefined) {
					flags.ttl = next;
					i++;
				} else if (a === "--disk" && next !== undefined) {
					flags.disk = parseInt(next, 10);
					if (Number.isNaN(flags.disk)) {
						console.error(chalk.red("--disk must be an integer (GB)"));
						process.exit(1);
					}
					i++;
				} else if (a === "--image" && next !== undefined) {
					flags.image = next;
					i++;
				} else if (a === "--name" && next !== undefined) {
					flags.name = next;
					i++;
				} else if (a === "--cloud" && next !== undefined) {
					if (next !== "secure" && next !== "community") {
						console.error(chalk.red('--cloud must be "secure" or "community"'));
						process.exit(1);
					}
					flags.cloud = next;
					i++;
				} else if (a === "--spot") {
					flags.spot = true;
				} else if (a === "--vllm" && next !== undefined) {
					if (next !== "release" && next !== "nightly" && next !== "gpt-oss") {
						console.error(chalk.red('--vllm must be "release", "nightly", or "gpt-oss"'));
						process.exit(1);
					}
					flags.vllmBuild = next;
					i++;
				} else if (a === "--vllm-arg" && next !== undefined) {
					if (!flags.vllmArgs) flags.vllmArgs = [];
					flags.vllmArgs.push(next);
					i++;
				} else if (a === "--memory" && next !== undefined) {
					flags.memory = next;
					i++;
				} else if (a === "--context" && next !== undefined) {
					flags.context = next;
					i++;
				} else if (a === "--model-gpus" && next !== undefined) {
					flags.modelGpus = parseInt(next, 10);
					i++;
				} else if (a === "--yes") {
					flags.yes = true;
				} else if (a === "--no-model") {
					flags.noModel = true;
				} else if (a === "--force-setup") {
					flags.forceSetup = true;
				} else {
					console.error(chalk.red(`Unknown runpod warmup flag: ${a}`));
					process.exit(1);
				}
			}
			await runpodWarmup(flags);
		} else if (subcommand === "stop") {
			const nameIdx = args.indexOf("--name");
			const name = nameIdx !== -1 ? args[nameIdx + 1] : undefined;
			await runpodStop(name);
		} else if (subcommand === "destroy") {
			const nameIdx = args.indexOf("--name");
			const name = nameIdx !== -1 ? args[nameIdx + 1] : undefined;
			const yes = args.includes("--yes");
			await runpodDestroy(name, yes);
		} else if (subcommand === "status") {
			const nameIdx = args.indexOf("--name");
			const name = nameIdx !== -1 ? args[nameIdx + 1] : undefined;
			await runpodStatus(name);
		} else if (subcommand === "gpus") {
			await runpodListGpus(args.includes("--available-only"));
		} else if (subcommand === "volumes") {
			await runpodListVolumes();
		} else if (subcommand === "ttl-cancel") {
			const nameIdx = args.indexOf("--name");
			const name = nameIdx !== -1 ? args[nameIdx + 1] : undefined;
			await runpodTtlCancel(name);
		} else if (subcommand === "config") {
			runpodShowConfig();
		} else {
			console.error(`Unknown runpod subcommand: ${subcommand}`);
			process.exit(1);
		}
	} else if (command === "nebius") {
		// Reconcile TTLs before every nebius command.
		await reconcileTtls();

		if (!subcommand) {
			console.log(chalk.red("Error: Missing subcommand. Available: create, status, stop, destroy."));
			process.exit(1);
		}

		const remainingArgs = args.slice(args.indexOf(subcommand) + 1);

		if (subcommand === "create") {
			const idxName = remainingArgs.indexOf("--name");
			const serverName = idxName !== -1 ? remainingArgs[idxName + 1] : undefined;

			if (
				!serverName ||
				!remainingArgs.includes("--platform") ||
				!remainingArgs.includes("--preset") ||
				!remainingArgs.includes("--subnet-id")
			) {
				console.error(chalk.red("Missing required flags: --name, --platform, --preset, --subnet-id"));
				process.exit(1);
			}

			const serverKeywordIndex = remainingArgs.indexOf("server");
			const hfModel =
				serverKeywordIndex !== -1 && serverKeywordIndex + 1 < remainingArgs.length
					? remainingArgs[serverKeywordIndex + 1]
					: undefined;
			if (!hfModel || hfModel.startsWith("--")) {
				console.error(chalk.red("Usage: pi-pods nebius create server <hf-model> --name <n> ..."));
				process.exit(1);
			}

			const flags: CreateServerFlags = {
				serverName,
				hfModel: hfModel ?? "",
				platform: remainingArgs[remainingArgs.indexOf("--platform") + 1],
				preset: remainingArgs[remainingArgs.indexOf("--preset") + 1],
				subnetId: remainingArgs[remainingArgs.indexOf("--subnet-id") + 1],
			};

			const parseOptional = (flag: string): string | undefined => {
				const i = remainingArgs.indexOf(flag);
				return i !== -1 && i + 1 < remainingArgs.length ? remainingArgs[i + 1] : undefined;
			};

			flags.parentId = parseOptional("--parent-id");
			flags.user = parseOptional("--user");
			const bootDisk = parseOptional("--boot-disk");
			if (bootDisk !== undefined) {
				flags.bootDisk = Number(bootDisk);
				if (!Number.isFinite(flags.bootDisk) || flags.bootDisk < 1) {
					console.error(chalk.red("--boot-disk must be a positive number of GB"));
					process.exit(1);
				}
			}
			flags.diskType = parseOptional("--disk-type");
			flags.imageId = parseOptional("--image-id");
			flags.imageFamily = parseOptional("--image-family");
			flags.ttl = parseOptional("--ttl");
			flags.vllm = parseOptional("--vllm");
			flags.modelName = parseOptional("--model-name");
			flags.memory = parseOptional("--memory");
			flags.context = parseOptional("--context");
			const modelGpus = parseOptional("--model-gpus");
			if (modelGpus !== undefined) {
				flags.modelGpus = Number(modelGpus);
				if (!Number.isInteger(flags.modelGpus) || flags.modelGpus < 1) {
					console.error(chalk.red("--model-gpus must be a positive integer"));
					process.exit(1);
				}
			}
			flags.yes = remainingArgs.includes("--yes");

			// Collect vllm-arg
			flags.vllmArgs = [];
			for (let i = 0; i < remainingArgs.length; i++) {
				if (remainingArgs[i] === "--vllm-arg" && i + 1 < remainingArgs.length) {
					flags.vllmArgs.push(remainingArgs[i + 1]);
					i++;
				}
			}

			await createServer(flags);
		} else if (subcommand === "status") {
			// Positional server: pi-pods nebius status flower
			// Or --name: pi-pods nebius status --name flower
			let name: string | undefined;
			const nameIdx = remainingArgs.indexOf("--name");
			if (nameIdx !== -1) {
				name = nameIdx + 1 < remainingArgs.length ? remainingArgs[nameIdx + 1] : undefined;
			} else {
				name = remainingArgs.find((a) => !a.startsWith("--"));
			}
			await nebiusStatus(name);
		} else if (subcommand === "stop") {
			let name: string | undefined;
			const nameIdx = remainingArgs.indexOf("--name");
			if (nameIdx !== -1) {
				name = nameIdx + 1 < remainingArgs.length ? remainingArgs[nameIdx + 1] : undefined;
			} else {
				name = remainingArgs.find((a) => !a.startsWith("--"));
			}
			await nebiusStop(name);
		} else if (subcommand === "destroy") {
			let name: string | undefined;
			const nameIdx = remainingArgs.indexOf("--name");
			if (nameIdx !== -1) {
				name = nameIdx + 1 < remainingArgs.length ? remainingArgs[nameIdx + 1] : undefined;
			} else {
				name = remainingArgs.find((a) => !a.startsWith("--"));
			}
			const yes = remainingArgs.includes("--yes");
			await nebiusDestroy(name, yes);
		} else if (subcommand === "warmup") {
			const flags: NebiusWarmupFlags = {};
			let positional: string | undefined;
			for (let i = 0; i < remainingArgs.length; i++) {
				const a = remainingArgs[i];
				if (a === "--name" && i + 1 < remainingArgs.length) {
					positional = remainingArgs[i + 1];
					i++;
				} else if (a === "--ttl" && i + 1 < remainingArgs.length) {
					flags.ttl = remainingArgs[i + 1];
					i++;
				} else if (a === "--memory" && i + 1 < remainingArgs.length) {
					flags.memory = remainingArgs[i + 1];
					i++;
				} else if (a === "--context" && i + 1 < remainingArgs.length) {
					flags.context = remainingArgs[i + 1];
					i++;
				} else if (a === "--model-gpus" && i + 1 < remainingArgs.length) {
					const parsed = Number(remainingArgs[i + 1]);
					if (!Number.isInteger(parsed) || parsed < 1) {
						console.error(chalk.red("--model-gpus must be a positive integer"));
						process.exit(1);
					}
					flags.modelGpus = parsed;
					i++;
				} else if (a === "--vllm" && i + 1 < remainingArgs.length) {
					const vllm = remainingArgs[i + 1];
					if (vllm !== "release" && vllm !== "nightly" && vllm !== "gpt-oss") {
						console.error(chalk.red("--vllm must be release, nightly, or gpt-oss"));
						process.exit(1);
					}
					flags.vllm = vllm;
					i++;
				} else if (a === "--vllm-arg" && i + 1 < remainingArgs.length) {
					flags.vllmArgs ??= [];
					flags.vllmArgs.push(remainingArgs[i + 1]);
					i++;
				} else if (a === "--no-model") {
					flags.noModel = true;
				} else if (a === "--force-setup") {
					flags.forceSetup = true;
				} else if (!a.startsWith("--")) {
					positional = a;
				}
			}
			await nebiusWarmup(positional, flags);
		} else if (subcommand === "with") {
			// Parse: with [--name <n>] <server> -- <command...>
			// Or:    with <server> -- <command...>
			// Or:    with -- <command...> (use lastServer)
			let name: string | undefined;
			let server: string | undefined;
			let cmdStart = -1;

			for (let i = 0; i < remainingArgs.length; i++) {
				const a = remainingArgs[i];
				if (a === "--name" && i + 1 < remainingArgs.length) {
					name = remainingArgs[i + 1];
					i++;
				} else if (a === "--") {
					cmdStart = i + 1;
					break;
				} else if (!a.startsWith("--")) {
					server = a;
				}
			}

			const cmdArgv = cmdStart !== -1 ? remainingArgs.slice(cmdStart) : [];
			if (cmdArgv.length === 0) {
				console.error(
					"Usage: pi-pods nebius with [--name <server>] -- <command> [args...]\nUse -- to separate command from server name.",
				);
				process.exit(1);
			}
			await nebiusWith({ name: name ?? server, command: cmdArgv });
		} else if (subcommand === "last") {
			await nebiusLast();
		} else {
			console.error(`Unknown nebius subcommand: ${subcommand}`);
			process.exit(1);
		}
	} else {
		// Parse --pod override for model commands
		let podOverride: string | undefined;
		const podIndex = args.indexOf("--pod");
		if (podIndex !== -1 && podIndex + 1 < args.length) {
			podOverride = args[podIndex + 1];
			// Remove --pod and its value from args
			args.splice(podIndex, 2);
		}

		// Handle SSH/shell commands and model commands
		switch (command) {
			case "shell": {
				// pi shell [<name>] - open interactive shell
				const podName = args[1];
				let podInfo: { name: string; pod: Pod } | null = null;

				if (podName) {
					const config = loadConfig();
					const pod = config.pods[podName];
					if (pod) {
						podInfo = { name: podName, pod };
					}
				} else {
					podInfo = getActivePod();
				}

				if (!podInfo) {
					if (podName) {
						console.error(chalk.red(`Pod '${podName}' not found`));
					} else {
						console.error(chalk.red("No active pod. Use 'pi pods active <name>' to set one."));
					}
					process.exit(1);
				}

				console.log(chalk.green(`Connecting to pod '${podInfo.name}'...`));

				// Execute SSH in interactive mode
				const sshArgs = podInfo.pod.ssh.split(" ").slice(1); // Remove 'ssh' from command
				const sshProcess = spawn("ssh", sshArgs, {
					stdio: "inherit",
					env: process.env,
				});

				sshProcess.on("exit", (code) => {
					process.exit(code || 0);
				});
				break;
			}
			case "ssh": {
				// pi ssh [<name>] "<command>" - run command via SSH
				let podName: string | undefined;
				let sshCommand: string;

				if (args.length === 2) {
					// pi ssh "<command>" - use active pod
					sshCommand = args[1];
				} else if (args.length === 3) {
					// pi ssh <name> "<command>"
					podName = args[1];
					sshCommand = args[2];
				} else {
					console.error('Usage: pi ssh [<name>] "<command>"');
					process.exit(1);
				}

				let podInfo: { name: string; pod: Pod } | null = null;

				if (podName) {
					const config = loadConfig();
					const pod = config.pods[podName];
					if (pod) {
						podInfo = { name: podName, pod };
					}
				} else {
					podInfo = getActivePod();
				}

				if (!podInfo) {
					if (podName) {
						console.error(chalk.red(`Pod '${podName}' not found`));
					} else {
						console.error(chalk.red("No active pod. Use 'pi pods active <name>' to set one."));
					}
					process.exit(1);
				}

				console.log(chalk.gray(`Running on pod '${podInfo.name}': ${sshCommand}`));

				// Execute command and stream output
				const exitCode = await sshExecStream(podInfo.pod.ssh, sshCommand);
				process.exit(exitCode);
				break;
			}
			case "start": {
				// pi start <model> --name <name> [options]
				const modelId = args[1];
				if (!modelId) {
					// Show available models
					await showKnownModels();
					process.exit(0);
				}

				// Parse options
				let name: string | undefined;
				let memory: string | undefined;
				let context: string | undefined;
				let gpus: number | undefined;
				const vllmArgs: string[] = [];
				let inVllmArgs = false;

				for (let i = 2; i < args.length; i++) {
					if (inVllmArgs) {
						vllmArgs.push(args[i]);
					} else if (args[i] === "--name" && i + 1 < args.length) {
						name = args[i + 1];
						i++;
					} else if (args[i] === "--memory" && i + 1 < args.length) {
						memory = args[i + 1];
						i++;
					} else if (args[i] === "--context" && i + 1 < args.length) {
						context = args[i + 1];
						i++;
					} else if (args[i] === "--gpus" && i + 1 < args.length) {
						gpus = parseInt(args[i + 1], 10);
						if (Number.isNaN(gpus) || gpus < 1) {
							console.error(chalk.red("--gpus must be a positive number"));
							process.exit(1);
						}
						i++;
					} else if (args[i] === "--vllm") {
						inVllmArgs = true;
					}
				}

				if (!name) {
					console.error("--name is required");
					process.exit(1);
				}

				// Warn if --vllm is used with other parameters
				if (vllmArgs.length > 0 && (memory || context || gpus)) {
					console.log(
						chalk.yellow("⚠ Warning: --memory, --context, and --gpus are ignored when --vllm is specified"),
					);
					console.log(chalk.yellow("  Using only custom vLLM arguments"));
					console.log("");
				}

				await startModel(modelId, name, {
					pod: podOverride,
					memory,
					context,
					gpus,
					vllmArgs: vllmArgs.length > 0 ? vllmArgs : undefined,
				});
				break;
			}
			case "stop": {
				// pi stop [name] - stop specific model or all models
				const name = args[1];
				if (!name) {
					// Stop all models on the active pod
					await stopAllModels({ pod: podOverride });
				} else {
					await stopModel(name, { pod: podOverride });
				}
				break;
			}
			case "list":
				// pi list
				await listModels({ pod: podOverride });
				break;
			case "logs": {
				// pi logs <name>
				const name = args[1];
				if (!name) {
					console.error("Usage: pi logs <name>");
					process.exit(1);
				}
				await viewLogs(name, { pod: podOverride });
				break;
			}
			case "tunnel": {
				const name = args[1];
				if (!name) {
					console.error("Usage: pi-pods tunnel <name> [--local-port <port>] [--foreground]");
					process.exit(1);
				}

				let localPort: number | undefined;
				let foreground = false;
				for (let i = 2; i < args.length; i++) {
					if (args[i] === "--local-port" && i + 1 < args.length) {
						localPort = parseInt(args[i + 1], 10);
						if (Number.isNaN(localPort) || localPort < 1) {
							console.error(chalk.red("--local-port must be a positive integer"));
							process.exit(1);
						}
						i++;
					} else if (args[i] === "--foreground") {
						foreground = true;
					} else {
						console.error(chalk.red(`Unknown tunnel flag: ${args[i]}`));
						process.exit(1);
					}
				}

				const activePod = podOverride ? { name: podOverride, pod: loadConfig().pods[podOverride] } : getActivePod();
				if (!activePod?.pod) {
					console.error(chalk.red("No active pod. Use 'pi-pods pods active <name>' or pass --pod."));
					process.exit(1);
				}

				const model = activePod.pod.models[name];
				if (!model) {
					console.error(chalk.red(`Model '${name}' not found on pod '${activePod.name}'`));
					process.exit(1);
				}

				const tunnelPort = localPort ?? (await findFreeLocalPort(8002));
				const healthCheck = await sshExec(
					activePod.pod.ssh,
					`if ps -p ${model.pid} >/dev/null 2>&1 && curl -s -f http://localhost:${model.port}/health >/dev/null 2>&1; then echo ready; else echo dead; fi`,
				);
				if (healthCheck.stdout.trim() !== "ready") {
					console.error(chalk.red(`Model '${name}' is not running on pod '${activePod.name}'.`));
					console.error(chalk.yellow("Run `pi-pods list --pod <name>` or restart the model before tunneling."));
					process.exit(1);
				}

				const tunnelCommand = getTunnelCommand(activePod.pod, model.port, tunnelPort);
				const tunnelParts = tunnelCommand.split(" ");
				const sshBinary = tunnelParts[0];
				const sshArgs = foreground ? tunnelParts.slice(1) : ["-f", ...tunnelParts.slice(1)];

				console.log(chalk.green(`Opening tunnel for model '${name}' on pod '${activePod.name}'...`));
				console.log(chalk.gray(`OPENAI_BASE_URL=http://127.0.0.1:${tunnelPort}/v1`));
				console.log(chalk.gray(`OPENAI_MODEL=${model.model}`));
				if (!foreground) {
					console.log(chalk.gray("Tunnel is starting in the background."));
				}

				const sshProcess = spawn(sshBinary, sshArgs, {
					stdio: "inherit",
					env: process.env,
				});

				sshProcess.on("exit", (code) => {
					process.exit(code || 0);
				});
				break;
			}
			case "agent": {
				// pi agent <name> [messages...] [options]
				const name = args[1];
				if (!name) {
					console.error("Usage: pi agent <name> [messages...] [options]");
					process.exit(1);
				}

				const apiKey = process.env.PI_API_KEY;

				// Pass all args after the model name
				const agentArgs = args.slice(2);

				// If no messages provided, it's interactive mode
				await promptModel(name, agentArgs, {
					pod: podOverride,
					apiKey,
				}).catch(() => {
					// Error already handled in promptModel, just exit cleanly
					process.exit(0);
				});
				break;
			}
			default:
				console.error(`Unknown command: ${command}`);
				printHelp();
				process.exit(1);
		}
	}
} catch (error) {
	console.error("Error:", error);
	process.exit(1);
}
