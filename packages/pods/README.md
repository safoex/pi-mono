# pi-pods

Deploy and manage LLMs on GPU pods with automatic vLLM configuration for agentic workloads.

**Command name:** This package installs as `pi-pods`, not `pi`. The `pi` command is from the coding agent package (`@mariozechner/pi-coding-agent`).

## Installation

```bash
npm install -g @mariozechner/pi
```

## What is pi?

`pi` simplifies running large language models on remote GPU pods. It automatically:
- Sets up vLLM on fresh Ubuntu pods
- Configures tool calling for agentic models (Qwen, GPT-OSS, GLM, etc.)
- Manages multiple models on the same pod with "smart" GPU allocation
- Provides OpenAI-compatible API endpoints for each model
- Includes an interactive agent with file system tools for testing

## Quick Start

```bash
# Set required environment variables
export HF_TOKEN=your_huggingface_token      # Get from https://huggingface.co/settings/tokens
export PI_API_KEY=your_api_key              # Any string you want for API authentication

# Setup a DataCrunch pod with NFS storage (models path auto-extracted)
pi-pods pods setup dc1 "ssh root@1.2.3.4" \
  --mount "sudo mount -t nfs -o nconnect=16 nfs.fin-02.datacrunch.io:/your-pseudo /mnt/hf-models"

# Start a model (automatic configuration for known models)
pi-pods start Qwen/Qwen2.5-Coder-32B-Instruct --name qwen

# Send a single message to the model
pi-pods agent qwen "What is the Fibonacci sequence?"

# Interactive chat mode with file system tools
pi-pods agent qwen -i

# Use with any OpenAI-compatible client
export OPENAI_BASE_URL='http://1.2.3.4:8001/v1'
export OPENAI_API_KEY=$PI_API_KEY
```

## Prerequisites

- Node.js 18+
- HuggingFace token (for model downloads)
- GPU pod with:
  - Ubuntu 22.04 or 24.04
  - SSH root access
  - NVIDIA drivers installed
  - Persistent storage for models

## Supported Providers

### Primary Support

**DataCrunch** - Best for shared model storage
- NFS volumes sharable across multiple pods in same region
- Models download once, use everywhere
- Ideal for teams or multiple experiments

**RunPod** - Good persistent storage
- Network volumes persist independently
- Cannot share between running pods simultaneously
- Good for single-pod workflows

**Nebius** - Automatic VM provisioning
- Managed VMs with NVIDIA GPUs, no dashboard clicks
- Full lifecycle: create, warmup, stop, destroy
- TTL auto-pause with detached watchdog

### Also Works With
- Nebius Cloud — managed VMs with NVIDIA GPUs, automatic provisioning
- Vast.ai (volumes locked to specific machine)
- Prime Intellect (no persistent storage)
- AWS EC2 (with EFS setup)
- Any Ubuntu machine with NVIDIA GPUs, CUDA driver, and SSH

## Commands

### Pod Management

```bash
pi-pods pods setup <name> "<ssh>" [options]        # Setup new pod
  --mount "<mount_command>"                   # Run mount command during setup
  --models-path <path>                        # Override extracted path (optional)
  --vllm release|nightly|gpt-oss              # vLLM version (default: release)

pi-pods pods                                       # List all configured pods
pi-pods pods active <name>                         # Switch active pod
pi-pods pods remove <name>                         # Remove pod from local config
pi-pods shell [<name>]                             # SSH into pod
pi-pods ssh [<name>] "<command>"                   # Run command on pod
```

**Note**: When using `--mount`, the models path is automatically extracted from the mount command's target directory. You only need `--models-path` if not using `--mount` or to override the extracted path.

#### vLLM Version Options

- `release` (default): Stable vLLM release, recommended for most users
- `nightly`: Latest vLLM features, needed for newest models like GLM-4.5
- `gpt-oss`: Special build for OpenAI's GPT-OSS models only

### Model Management

```bash
pi-pods start <model> --name <name> [options]  # Start a model
  --memory <percent>      # GPU memory: 30%, 50%, 90% (default: 90%)
  --context <size>        # Context window: 4k, 8k, 16k, 32k, 64k, 128k
  --gpus <count>          # Number of GPUs to use (predefined models only)
  --pod <name>            # Target specific pod (overrides active)
  --vllm <args...>        # Pass custom args directly to vLLM

pi-pods stop [<name>]          # Stop model (or all if no name given)
pi-pods list                   # List running models with status
pi-pods logs <name>            # Stream model logs (tail -f)
```

### Agent & Chat Interface

```bash
pi-pods agent <name> "<message>"               # Single message to model
pi-pods agent <name> "<msg1>" "<msg2>"         # Multiple messages in sequence
pi-pods agent <name> -i                        # Interactive chat mode
pi-pods agent <name> -i -c                     # Continue previous session

# Standalone OpenAI-compatible agent (works with any API)
pi-agent --base-url http://localhost:8000/v1 --model llama-3.1 "Hello"
pi-agent --api-key sk-... "What is 2+2?"  # Uses OpenAI by default
pi-agent --json "What is 2+2?"            # Output event stream as JSONL
pi-agent -i                                # Interactive mode
```

The agent includes tools for file operations (read, list, bash, glob, rg) to test agentic capabilities, particularly useful for code navigation and analysis tasks.

## Predefined Model Configurations

`pi` includes predefined configurations for popular agentic models, so you do not have to specify `--vllm` arguments manually. `pi` will also check if the model you selected can actually run on your pod with respect to the number of GPUs and available VRAM. Run `pi start` without additional arguments to see a list of predefined models that can run on the active pod.

### Qwen Models
```bash
# Qwen2.5-Coder-32B - Excellent coding model, fits on single H100/H200
pi-pods start Qwen/Qwen2.5-Coder-32B-Instruct --name qwen

# Qwen3-Coder-30B - Advanced reasoning with tool use
pi-pods start Qwen/Qwen3-Coder-30B-A3B-Instruct --name qwen3

# Qwen3-Coder-480B - State-of-the-art on 8xH200 (data-parallel mode)
pi-pods start Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8 --name qwen-480b
```

### GPT-OSS Models
```bash
# Requires special vLLM build during setup
pi-pods pods setup gpt-pod "ssh root@1.2.3.4" --models-path /workspace --vllm gpt-oss

# GPT-OSS-20B - Fits on 16GB+ VRAM
pi-pods start openai/gpt-oss-20b --name gpt20

# GPT-OSS-120B - Needs 60GB+ VRAM
pi-pods start openai/gpt-oss-120b --name gpt120
```

### GLM Models
```bash
# GLM-4.5 - Requires 8-16 GPUs, includes thinking mode
pi-pods start zai-org/GLM-4.5 --name glm

# GLM-4.5-Air - Smaller version, 1-2 GPUs
pi-pods start zai-org/GLM-4.5-Air --name glm-air
```

### Custom Models with --vllm

For models not in the predefined list, use `--vllm` to pass arguments directly to vLLM:

```bash
# DeepSeek with custom settings
pi-pods start deepseek-ai/DeepSeek-V3 --name deepseek --vllm \
  --tensor-parallel-size 4 --trust-remote-code

# Mistral with pipeline parallelism
pi-pods start mistralai/Mixtral-8x22B-Instruct-v0.1 --name mixtral --vllm \
  --tensor-parallel-size 8 --pipeline-parallel-size 2

# Any model with specific tool parser
pi-pods start some/model --name mymodel --vllm \
  --tool-call-parser hermes --enable-auto-tool-choice
```

## DataCrunch Setup

DataCrunch offers the best experience with shared NFS storage across pods:

### 1. Create Shared Filesystem (SFS)
- Go to DataCrunch dashboard → Storage → Create SFS
- Choose size and datacenter
- Note the mount command (e.g., `sudo mount -t nfs -o nconnect=16 nfs.fin-02.datacrunch.io:/hf-models-fin02-8ac1bab7 /mnt/hf-models-fin02`)

### 2. Create GPU Instance
- Create instance in same datacenter as SFS
- Share the SFS with the instance
- Get SSH command from dashboard

### 3. Setup with pi
```bash
# Get mount command from DataCrunch dashboard
pi-pods pods setup dc1 "ssh root@instance.datacrunch.io" \
  --mount "sudo mount -t nfs -o nconnect=16 nfs.fin-02.datacrunch.io:/your-pseudo /mnt/hf-models"

# Models automatically stored in /mnt/hf-models (extracted from mount command)
```

### 4. Benefits
- Models persist across instance restarts
- Share models between multiple instances in same datacenter
- Download once, use everywhere
- Pay only for storage, not compute time during downloads

## RunPod Setup

RunPod offers good persistent storage with network volumes:

### 1. Create Network Volume (optional)
- Go to RunPod dashboard → Storage → Create Network Volume
- Choose size and region

### 2. Create GPU Pod
- Select "Network Volume" during pod creation (if using)
- Attach your volume to `/runpod-volume`
- Get SSH command from pod details

### 3. Setup with pi
```bash
# With network volume
pi-pods pods setup runpod "ssh root@pod.runpod.io" --models-path /runpod-volume

# Or use workspace (persists with pod but not shareable)
pi-pods pods setup runpod "ssh root@pod.runpod.io" --models-path /workspace
```

## RunPod Provisioning (`pi-pods runpod`)

If you have a RunPod API key and a network volume, `pi-pods` can provision, pause, resume, and destroy pods for you — no dashboard clicks. After a first run that remembers your GPU type / volume / model / TTL, the daily loop is just:

```bash
pi-pods runpod warmup      # create or resume the pod, load the model
# ... work ...
pi-pods runpod stop        # pause; volume kept, GPU billing stops
```

### Prerequisites
- `RUNPOD_API_KEY` — export your RunPod key: `export RUNPOD_API_KEY=rpa_xxx` ([get one here](https://runpod.io/console/user/settings))
- `HF_TOKEN` and `PI_API_KEY` as usual (for `pod_setup.sh` and model download)
- An SSH public key at `~/.ssh/id_ed25519.pub` or `~/.ssh/id_rsa.pub` — auto-injected into the pod as `PUBLIC_KEY`
- An existing network volume (for model caching across pod recreations)

### First warmup (cold)
```bash
export RUNPOD_API_KEY=...
export HF_TOKEN=...
export PI_API_KEY=...

# Discover values
pi-pods runpod gpus | grep 4090        # find the GPU type id
pi-pods runpod volumes                 # find your volume id

# Provision + load model (first time: all flags required)
pi-pods runpod warmup \
  --gpu "NVIDIA GeForce RTX 4090" \
  --volume vol_xxxxxxxx \
  --ttl 30m \
  --disk 50 \
  --model meta-llama/Llama-3.2-3B-Instruct \
  --model-name llama3
```

Expected flow:
1. Cost confirmation (est. $/hr based on `gpuTypes`).
2. Pod created, polls until SSH-ready (60–180s).
3. `pod_setup.sh` runs once — vLLM + PyTorch + FlashInfer installed into the volume (~2–5 min). Marker `/runpod-volume/.pi_setup_done` written so future warmups skip this.
4. TTL watchdog installed on the pod: auto-pauses itself at the TTL deadline.
5. `startModel` streams vLLM logs until `Application startup complete`.

### Subsequent warmups
No flags needed — saved under `config.runpod.lastConfig` in `~/.pi/pods.json`:
```bash
pi-pods runpod warmup      # resumes existing pod, re-installs TTL, re-loads model
```
Override any field ad-hoc:
```bash
pi-pods runpod warmup --ttl 4h --model Qwen/Qwen3-Coder-30B-A3B-Instruct --model-name qwen3
```

### Commands

```bash
pi-pods runpod warmup [flags]    # provision/resume + model load
pi-pods runpod stop              # pause (volume kept, GPU billing stops)
pi-pods runpod destroy --yes     # terminate (volume kept)
pi-pods runpod status            # state, uptime, cost, TTL remaining
pi-pods runpod gpus              # list GPU types (prices sorted ascending)
pi-pods runpod volumes           # list your network volumes
pi-pods runpod ttl-cancel        # stop the TTL watchdog, leave the pod running
pi-pods runpod config            # print saved last-used config
```

Warmup flags: `--gpu`, `--volume`, `--model`, `--model-name`, `--ttl`, `--disk`, `--image`, `--name`, `--cloud secure|community`, `--spot`, `--memory`, `--context`, `--model-gpus`, `--yes`, `--no-model`, `--force-setup`.


## Nebius Provisioning (`pi-pods nebius`)

Nebius Cloud provides managed VMs with NVIDIA GPUs. `pi-pods` can provision, pause, resume, and destroy VMs — no dashboard clicks.

### Prerequisites
- `nebius` CLI installed and authenticated
- `HF_TOKEN` and `PI_API_KEY` as usual (for `pod_setup.sh` and model download)
- An SSH public key at `~/.ssh/id_ed25519.pub` or `~/.ssh/id_rsa.pub` — auto-injected into the VM

### Quick Start
```bash
# Create + warmup (first time: most flags required)
pi-pods nebius create server Qwen/Qwen3-Coder-30B-A3B-Instruct \
  --name qwen \
  --platform N200 \
  --preset NVIDIA_H200_80GB \
  --subnet-id subnet_xxxxx \
  --ttl 2h \
  --boot-disk 500 \
  --disk-type network_ssd \
  --user root

# Warmup (positional server or omit for last-used)
pi-pods nebius warmup qwen              # warmup specific server
pi-pods nebius warmup                   # warmup last-used server

# Run a local command with OpenAI env vars injected
pi-pods nebius with qwen -- pi-agent "hello"       # run with specific server
pi-pods nebius with -- pi-agent "hello"            # run with last-used server

# Stop the VM (preserves state)
pi-pods nebius stop qwen                    # pause; VM kept

# When done: destroy
pi-pods nebius destroy qwen --yes           # terminate + remove local state

# Check status
pi-pods nebius status qwen                  # show instance, model, TTL
pi-pods nebius last                         # warmup + refresh TTL for last server
```

### Commands

```bash
pi-pods nebius create server <hf-model> [flags]   # Create a Nebius VM
pi-pods nebius warmup [server] [flags]            # Warm up a server, start model
pi-pods nebius with [server] -- <cmd>             # Run local command with OpenAI env vars
pi-pods nebius last                               # Warmup + refresh TTL for last-used server
pi-pods nebius status [server]                    # Show server state, TTL, and model status
pi-pods nebius stop [server]                      # Stop the VM (preserves state)
pi-pods nebius destroy [server] [--yes]           # Destroy the VM and remove local state
```

Omitting the server name on `warmup`, `with`, `status`, `stop`, and `destroy` uses the last-used server. Use `--` to separate the server name from the command in `with`.

Create/warmup flags: `--name`, `--platform`, `--preset`, `--subnet-id`, `--image-id`, `--image-family`, `--ttl`, `--vllm`, `--vllm-arg`, `--memory`, `--context`, `--model-gpus`, `--parent-id`, `--user`, `--boot-disk`, `--disk-type`, `--yes`, `--no-model`, `--force-setup`.

### TTL auto-pause
`--ttl 2h` installs a local detached watchdog process that stops the VM via the Nebius CLI after the deadline. Pausing stops all processes, so the watchdog is re-armed automatically on every `warmup`. TTL state is kept locally in `~/.pi/pods.json` — it survives restarts.

### Normal `pi-pods` commands work transparently
After warmup, the Nebius VM is registered under the local name (e.g. `qwen`) in `~/.pi/pods.json`, so every other command targets it without extra flags:
```bash
pi-pods pods                              # show all pods
pi-pods list                              # list running models
pi-pods agent qwen -i                     # chat with it
pi-pods ssh qwen "nvidia-smi"             # run anything on the VM
```

### Normal `pi-pods` commands work transparently
After warmup, the RunPod pod is registered under the local name `runpod` (or `--name <n>`) in `~/.pi/pods.json`, so every other command targets it without extra flags:
```bash
pi-pods pods                               # * runpod - 1x NVIDIA GeForce RTX 4090 - ssh ...
pi-pods list                               # llama3 running
pi-pods agent llama3 -i                    # chat with it
pi-pods ssh "nvidia-smi"                   # run anything on the pod
```

### Recovery
If warmup fails mid-flight (network drop, Ctrl-C after `createPod`), the pending pod ID is recorded. The next `pi-pods runpod warmup` prompts whether to terminate it so you don't keep getting billed.


## Multi-GPU Support

### Automatic GPU Assignment
When running multiple models, pi-pods automatically assigns them to different GPUs:
```bash
pi-pods start model1 --name m1  # Auto-assigns to GPU 0
pi-pods start model2 --name m2  # Auto-assigns to GPU 1
pi-pods start model3 --name m3  # Auto-assigns to GPU 2
```

### Specify GPU Count for Predefined Models
For predefined models with multiple configurations, use `--gpus` to control GPU usage:
```bash
# Run Qwen on 1 GPU instead of all available
pi-pods start Qwen/Qwen2.5-Coder-32B-Instruct --name qwen --gpus 1

# Run GLM-4.5 on 8 GPUs (if it has an 8-GPU config)
pi-pods start zai-org/GLM-4.5 --name glm --gpus 8
```

If the model doesn't have a configuration for the requested GPU count, you'll see available options.

### Tensor Parallelism for Large Models
For models that don't fit on a single GPU:
```bash
# Use all available GPUs
pi-pods start meta-llama/Llama-3.1-70B-Instruct --name llama70b --vllm \
  --tensor-parallel-size 4

# Specific GPU count
pi-pods start Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8 --name qwen480 --vllm \
  --data-parallel-size 8 --enable-expert-parallel
```

## API Integration

All models expose OpenAI-compatible endpoints:

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://your-pod-ip:8001/v1",
    api_key="your-pi-api-key"
)

# Chat completion with tool calling
response = client.chat.completions.create(
    model="Qwen/Qwen2.5-Coder-32B-Instruct",
    messages=[
        {"role": "user", "content": "Write a Python function to calculate fibonacci"}
    ],
    tools=[{
        "type": "function",
        "function": {
            "name": "execute_code",
            "description": "Execute Python code",
            "parameters": {
                "type": "object",
                "properties": {
                    "code": {"type": "string"}
                },
                "required": ["code"]
            }
        }
    }],
    tool_choice="auto"
)
```

## Standalone Agent CLI

`pi` includes a standalone OpenAI-compatible agent that can work with any API:

```bash
# Install globally to get pi-agent command
npm install -g @mariozechner/pi

# Use with OpenAI
pi-agent --api-key sk-... "What is machine learning?"

# Use with local vLLM
pi-agent --base-url http://localhost:8000/v1 \
         --model meta-llama/Llama-3.1-8B-Instruct \
         --api-key dummy \
         "Explain quantum computing"

# Interactive mode
pi-agent -i

# Continue previous session
pi-agent --continue "Follow up question"

# Custom system prompt
pi-agent --system-prompt "You are a Python expert" "Write a web scraper"

# Use responses API (for GPT-OSS models)
pi-agent --api responses --model openai/gpt-oss-20b "Hello"
```

The agent supports:
- Session persistence across conversations
- Interactive TUI mode with syntax highlighting
- File system tools (read, list, bash, glob, rg) for code navigation
- Both Chat Completions and Responses API formats
- Custom system prompts

## Tool Calling Support

`pi` automatically configures appropriate tool calling parsers for known models:

- **Qwen models**: `hermes` parser (Qwen3-Coder uses `qwen3_coder`)
- **GLM models**: `glm4_moe` parser with reasoning support
- **GPT-OSS models**: Uses `/v1/responses` endpoint, as tool calling (function calling in OpenAI parlance) is currently a [WIP with the `v1/chat/completions` endpoint](https://docs.vllm.ai/projects/recipes/en/latest/OpenAI/GPT-OSS.html#tool-use).
- **Custom models**: Specify with `--vllm --tool-call-parser <parser> --enable-auto-tool-choice`

To disable tool calling:
```bash
pi-pods start model --name mymodel --vllm --disable-tool-call-parser
```

## Memory and Context Management

### GPU Memory Allocation
Controls how much GPU memory vLLM pre-allocates:
- `--memory 30%`: High concurrency, limited context
- `--memory 50%`: Balanced (default)
- `--memory 90%`: Maximum context, low concurrency

### Context Window
Sets maximum input + output tokens:
- `--context 4k`: 4,096 tokens total
- `--context 32k`: 32,768 tokens total
- `--context 128k`: 131,072 tokens total

Example for coding workload:
```bash
# Large context for code analysis, moderate concurrency
pi-pods start Qwen/Qwen2.5-Coder-32B-Instruct --name coder \
  --context 64k --memory 70%
```

**Note**: When using `--vllm`, the `--memory`, `--context`, and `--gpus` parameters are ignored. You'll see a warning if you try to use them together.

## Session Persistence

The interactive agent mode (`-i`) saves sessions for each project directory:

```bash
# Start new session
pi-pods agent qwen -i

# Continue previous session (maintains chat history)
pi-pods agent qwen -i -c
```

Sessions are stored in `~/.pi/sessions/` organized by project path and include:
- Complete conversation history
- Tool call results
- Token usage statistics

## Architecture & Event System

The agent uses a unified event-based architecture where all interactions flow through `AgentEvent` types. This enables:
- Consistent UI rendering across console and TUI modes
- Session recording and replay
- Clean separation between API calls and UI updates
- JSON output mode for programmatic integration

Events are automatically converted to the appropriate API format (Chat Completions or Responses) based on the model type.

### JSON Output Mode

Use `--json` flag to output the event stream as JSONL (JSON Lines) for programmatic consumption:
```bash
pi-agent --api-key sk-... --json "What is 2+2?"
```

Each line is a complete JSON object representing an event:
```jsonl
{"type":"user_message","text":"What is 2+2?"}
{"type":"assistant_start"}
{"type":"assistant_message","text":"2 + 2 = 4"}
{"type":"token_usage","inputTokens":10,"outputTokens":5,"totalTokens":15,"cacheReadTokens":0,"cacheWriteTokens":0}
```

## Troubleshooting

### OOM (Out of Memory) Errors
- Reduce `--memory` percentage
- Use smaller model or quantized version (FP8)
- Reduce `--context` size

### Model Won't Start
```bash
# Check GPU usage
pi-pods ssh "nvidia-smi"

# Check if port is in use
pi-pods list

# Force stop all models
pi-pods stop
```

### Tool Calling Issues
- Not all models support tool calling reliably
- Try different parser: `--vllm --tool-call-parser mistral`
- Or disable: `--vllm --disable-tool-call-parser`

### Access Denied for Models
Some models (Llama, Mistral) require HuggingFace access approval. Visit the model page and click "Request access".

### vLLM Build Issues
If using `--vllm nightly` fails, try:
- Use `--vllm release` for stable version
- Check CUDA compatibility with `pi ssh "nvidia-smi"`

### Agent Not Finding Messages
If the agent shows configuration instead of your message, ensure quotes around messages with special characters:
```bash
# Good
pi-pods agent qwen "What is this file about?"

# Bad (shell might interpret special chars)
pi-pods agent qwen What is this file about?
```

## Advanced Usage

### Working with Multiple Pods
```bash
# Override active pod for any command
pi-pods start model --name test --pod dev-pod
pi-pods list --pod prod-pod
pi-pods stop test --pod dev-pod
```

### Custom vLLM Arguments
```bash
# Pass any vLLM argument after --vllm
pi-pods start model --name custom --vllm \
  --quantization awq \
  --enable-prefix-caching \
  --max-num-seqs 256 \
  --gpu-memory-utilization 0.95
```

### Monitoring
```bash
# Watch GPU utilization
pi-pods ssh "watch -n 1 nvidia-smi"

# Check model downloads
pi-pods ssh "du -sh ~/.cache/huggingface/hub/*"

# View all logs
pi-pods ssh "ls -la ~/.vllm_logs/"

# Check agent session history
ls -la ~/.pi/sessions/
```

## Environment Variables

- `HF_TOKEN` - HuggingFace token for model downloads
- `PI_API_KEY` - API key for vLLM endpoints
- `RUNPOD_API_KEY` - RunPod API key (required for `pi-pods runpod` commands)
- `PI_CONFIG_DIR` - Config directory (default: `~/.pi`)
- `OPENAI_API_KEY` - Used by `pi-agent` when no `--api-key` provided

## License

MIT