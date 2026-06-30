// Core type definitions for pi

export interface GPU {
	id: number;
	name: string;
	memory: string;
}

export interface Model {
	model: string;
	port: number;
	gpu: number[]; // Array of GPU IDs for multi-GPU deployment
	pid: number;
}

export interface Pod {
	ssh: string;
	gpus: GPU[];
	models: Record<string, Model>;
	modelsPath?: string;
	vllmVersion?: "release" | "nightly" | "gpt-oss"; // Track which vLLM version is installed
	provider?: "runpod" | "nebius";
	providerPodId?: string;
	providerInstanceId?: string;
	setupComplete?: boolean;
	setupScriptHash?: string;
}

export interface RunPodConfig {
	gpu: string;
	volume: string;
	model?: string;
	modelName?: string;
	ttl?: string;
	disk: number;
	image: string;
	cloud: "secure" | "community";
	spot: boolean;
	vllmBuild?: "release" | "nightly" | "gpt-oss";
	vllmArgs?: string[];
	lmcache?: boolean;
	lmcacheDiskSize?: number;
}

export interface RunPodState {
	lastConfig: Partial<RunPodConfig>;
	currentPodId?: string;
	currentPodName?: string;
	pendingPodId?: string;
}

export interface NebiusServerState {
	instanceId: string;
	name: string;
	model: string;
	modelName?: string;
	ttl?: string;
	user: string;
	parentId: string;
	platform: string;
	preset: string;
	subnetId: string;
	imageId?: string;
	imageFamily?: string;
	bootDiskGb: number;
	diskType: string;
	vllmBuild?: "release" | "nightly" | "gpt-oss";
	vllmArgs?: string[];
	memory?: string;
	context?: string;
	modelGpus?: number;
	lastUsedAt?: number;
	ttlDeadline?: number;
	ttlPid?: number;
}

export interface NebiusState {
	lastServer?: string;
	servers: Record<string, NebiusServerState>;
}

export interface Config {
	pods: Record<string, Pod>;
	active?: string;
	runpod?: RunPodState;
	nebius?: NebiusState;
}
