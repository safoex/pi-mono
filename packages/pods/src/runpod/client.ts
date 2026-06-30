// RunPod GraphQL/REST API client. Uses fetch — no external dependencies.

const GRAPHQL_URL = "https://api.runpod.io/graphql";

export class RunPodApiError extends Error {
	constructor(
		message: string,
		public readonly code?: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = "RunPodApiError";
	}
}

export const getApiKey = (): string => {
	const key = process.env.RUNPOD_API_KEY;
	if (!key) {
		throw new RunPodApiError(
			"RUNPOD_API_KEY is not set. Get a key from https://runpod.io/console/user/settings and export it:\n  export RUNPOD_API_KEY=rpa_xxx",
		);
	}
	return key;
};

export const runpodGql = async <T>(query: string, variables?: Record<string, unknown>): Promise<T> => {
	const apiKey = getApiKey();
	const res = await fetch(GRAPHQL_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ query, variables }),
	});

	if (res.status === 401) {
		throw new RunPodApiError("RUNPOD_API_KEY is invalid or expired", "UNAUTHORIZED", 401);
	}
	if (!res.ok) {
		const body = await res.text().catch(() => "");
		throw new RunPodApiError(`RunPod API error (HTTP ${res.status}): ${body.slice(0, 400)}`, undefined, res.status);
	}

	const body = (await res.json()) as { data?: T; errors?: Array<{ message: string; extensions?: { code?: string } }> };
	if (body.errors?.length) {
		const first = body.errors[0];
		throw new RunPodApiError(first.message, first.extensions?.code);
	}
	if (!body.data) {
		throw new RunPodApiError("RunPod API returned empty response");
	}
	return body.data;
};

// ─── Types consumed by the CLI ─────────────────────────────────────────────

export interface GpuType {
	id: string;
	displayName: string;
	memoryInGb: number;
	secureCloud: boolean;
	communityCloud: boolean;
	lowestPrice: {
		minimumBidPrice: number | null;
		uninterruptablePrice: number | null;
	} | null;
}

export interface NetworkVolume {
	id: string;
	name: string;
	size: number;
	dataCenterId: string;
}

export interface PodPort {
	ip: string;
	isIpPublic: boolean;
	privatePort: number;
	publicPort: number;
	type: string; // "tcp" | "http"
}

export interface PodRuntime {
	uptimeInSeconds: number;
	ports: PodPort[] | null;
}

export type PodStatus = "RUNNING" | "EXITED" | "TERMINATED" | "DEAD" | "CREATED" | "RESTARTING" | string;

export interface PodInfo {
	id: string;
	name: string | null;
	desiredStatus: PodStatus;
	imageName: string | null;
	machineId: string | null;
	costPerHr: number | null;
	runtime: PodRuntime | null;
}

export interface CreatePodInput {
	name: string;
	imageName: string;
	gpuTypeId: string;
	gpuCount: number;
	cloudType: "SECURE" | "COMMUNITY";
	containerDiskInGb: number;
	volumeInGb: number;
	networkVolumeId?: string;
	volumeMountPath: string;
	ports: string;
	env: Record<string, string>;
	supportPublicIp?: boolean;
	startSsh?: boolean;
	interruptible?: boolean;
	bidPerGpu?: number;
}

// ─── Queries / mutations ────────────────────────────────────────────────────

export const listGpuTypes = async (): Promise<GpuType[]> => {
	const data = await runpodGql<{ gpuTypes: GpuType[] }>(`
		query GpuTypes {
			gpuTypes {
				id
				displayName
				memoryInGb
				secureCloud
				communityCloud
				lowestPrice(input: { gpuCount: 1 }) {
					minimumBidPrice
					uninterruptablePrice
				}
			}
		}
	`);
	return data.gpuTypes;
};

export const listNetworkVolumes = async (): Promise<NetworkVolume[]> => {
	const data = await runpodGql<{ myself: { networkVolumes: NetworkVolume[] } }>(`
		query Myself {
			myself {
				networkVolumes {
					id
					name
					size
					dataCenterId
				}
			}
		}
	`);
	return data.myself.networkVolumes ?? [];
};

export const getPod = async (podId: string): Promise<PodInfo | null> => {
	const data = await runpodGql<{ pod: PodInfo | null }>(
		`
		query Pod($input: PodFilter!) {
			pod(input: $input) {
				id
				name
				desiredStatus
				imageName
				machineId
				costPerHr
				runtime {
					uptimeInSeconds
					ports {
						ip
						isIpPublic
						privatePort
						publicPort
						type
					}
				}
			}
		}
	`,
		{ input: { podId } },
	);
	return data.pod;
};

interface PodEnvInput {
	key: string;
	value: string;
}

export const createPod = async (input: CreatePodInput): Promise<{ id: string }> => {
	const envArray: PodEnvInput[] = Object.entries(input.env).map(([key, value]) => ({ key, value }));
	if (input.interruptible) {
		const data = await runpodGql<{ podRentInterruptable: { id: string } | null }>(
			`
			mutation DeploySpotPod($input: PodRentInterruptableInput) {
				podRentInterruptable(input: $input) {
					id
				}
			}
		`,
			{
				input: {
					name: input.name,
					imageName: input.imageName,
					gpuTypeId: input.gpuTypeId,
					gpuCount: input.gpuCount,
					bidPerGpu: input.bidPerGpu,
					cloudType: input.cloudType,
					containerDiskInGb: input.containerDiskInGb,
					volumeInGb: input.volumeInGb,
					networkVolumeId: input.networkVolumeId,
					volumeMountPath: input.volumeMountPath,
					ports: input.ports,
					env: envArray,
					supportPublicIp: input.supportPublicIp ?? true,
					startSsh: input.startSsh ?? true,
				},
			},
		);
		if (!data.podRentInterruptable) {
			throw new RunPodApiError(
				"No spot machines available for the requested GPU type. Try a different --gpu or omit --spot.",
				"NO_AVAILABLE_MACHINES",
			);
		}
		return data.podRentInterruptable;
	}

	const data = await runpodGql<{ podFindAndDeployOnDemand: { id: string } | null }>(
		`
		mutation DeployPod($input: PodFindAndDeployOnDemandInput) {
			podFindAndDeployOnDemand(input: $input) {
				id
			}
		}
	`,
		{
			input: {
				name: input.name,
				imageName: input.imageName,
				gpuTypeId: input.gpuTypeId,
				gpuCount: input.gpuCount,
				cloudType: input.cloudType,
				containerDiskInGb: input.containerDiskInGb,
				volumeInGb: input.volumeInGb,
				networkVolumeId: input.networkVolumeId,
				volumeMountPath: input.volumeMountPath,
				ports: input.ports,
				env: envArray,
				supportPublicIp: input.supportPublicIp ?? true,
				startSsh: input.startSsh ?? true,
			},
		},
	);
	if (!data.podFindAndDeployOnDemand) {
		throw new RunPodApiError(
			"No machines available for the requested GPU type. Try a different --gpu or --cloud community.",
			"NO_AVAILABLE_MACHINES",
		);
	}
	return data.podFindAndDeployOnDemand;
};

export const stopPod = async (podId: string): Promise<void> => {
	await runpodGql(
		`
		mutation StopPod($input: PodStopInput!) {
			podStop(input: $input) { id }
		}
	`,
		{ input: { podId } },
	);
};

export const resumePod = async (podId: string, gpuCount: number): Promise<void> => {
	await runpodGql(
		`
		mutation ResumePod($input: PodResumeInput!) {
			podResume(input: $input) { id }
		}
	`,
		{ input: { podId, gpuCount } },
	);
};

export const resumeBidPod = async (podId: string, gpuCount: number, bidPerGpu: number): Promise<void> => {
	await runpodGql(
		`
		mutation ResumeBidPod($input: PodBidResumeInput!) {
			podBidResume(input: $input) { id }
		}
	`,
		{ input: { podId, gpuCount, bidPerGpu } },
	);
};

export const terminatePod = async (podId: string): Promise<void> => {
	await runpodGql(
		`
		mutation TerminatePod($input: PodTerminateInput!) {
			podTerminate(input: $input)
		}
	`,
		{ input: { podId } },
	);
};
