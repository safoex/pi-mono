import { spawn } from "child_process";

// ─── Error type ──────────────────────────────────────────────────────────────

/**
 * Error thrown when a Nebius CLI call fails.
 *
 * Exposes the full command that was attempted, exit code, and stderr
 * so callers can produce meaningful diagnostics without leaking secrets.
 */
export class NebiusCliError extends Error {
	constructor(
		message: string,
		public readonly command: string,
		public readonly exitCode: number | null,
		public readonly stderr: string,
	) {
		super(message);
		this.name = "NebiusCliError";
	}
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Check for sensitive flags in an argv array and redact them.
 */
const redactSensitive = (argv: string[]): string[] =>
	argv.map((part, idx) => {
		const flag = argv[idx - 1];
		if (flag === "--parent-id" || flag === "--vllm-api-key" || flag === "--hf-token") {
			return "***REDACTED***";
		}
		return part;
	});

/**
 * Run a nebius CLI command via spawn, collect stdout + stderr.
 * Supports an optional stdin callback for commands that read JSON from stdin.
 * Throws NebiusCliError on non-zero exit.
 */
const runNebius = (argv: string[], stdinData?: string): Promise<{ stdout: string; stderr: string }> =>
	new Promise((resolve, reject) => {
		const child = spawn(argv[0], argv.slice(1), {
			stdio: stdinData ? ["pipe", "pipe", "pipe"] : ["inherit", "pipe", "pipe"],
			env: { ...process.env },
		});

		const stdoutParts: Buffer[] = [];
		const stderrParts: Buffer[] = [];

		if (stdinData) {
			child.stdin?.write(stdinData);
			child.stdin?.end();
		}

		child.stdout?.on("data", (data: Buffer) => stdoutParts.push(data));
		child.stderr?.on("data", (data: Buffer) => stderrParts.push(data));

		child.on("close", (code) => {
			const stdout = Buffer.concat(stdoutParts).toString("utf-8").trim();
			const stderr = Buffer.concat(stderrParts).toString("utf-8").trim();
			const redacted = redactSensitive(argv);
			const display = redacted.join(" ");

			if (code !== 0 && code !== null) {
				reject(
					new NebiusCliError(
						`nebius command failed (exit ${code}): ${stderr || "no stderr"}`,
						display,
						code,
						stderr,
					),
				);
			} else {
				resolve({ stdout, stderr });
			}
		});

		child.on("error", (err) => {
			reject(new NebiusCliError(`Failed to spawn nebius CLI: ${err.message}`, argv[0], null, err.message));
		});
	});

/**
 * Parse JSON from nebius CLI stdout. Throws NebiusCliError if the text is
 * not valid JSON.
 */
const parseJson = (text: string, label: string): unknown => {
	if (!text.trim()) {
		throw new NebiusCliError(`Nebius CLI returned empty output for ${label}`, "", null, text);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new NebiusCliError(
			`Nebius CLI returned invalid JSON for ${label}: ${text.slice(0, 200)}`,
			"",
			null,
			text.slice(0, 400),
		);
	}
};

/**
 * Strip CIDR notation from an IP address string.
 * e.g. "1.2.3.4/32" → "1.2.3.4"
 */
const stripCidr = (ip: string): string => ip.split("/")[0];

// ─── Types ───────────────────────────────────────────────────────────────────

export interface NebiusNetworkInterface {
	nicId?: string;
	subnetId?: string;
	ipAddress?: string;
	sharePublicIp?: boolean;
	publicIp?: string;
}

export interface NebiusInstance {
	id: string;
	name?: string;
	status?: string;
	subnetId?: string;
	networkInterfaces?: NebiusNetworkInterface[];
	privateIp?: string;
	publicIp?: string;
	createdAt?: string;
	labels?: Record<string, string>;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Check that the `nebius` CLI is installed and responds to version queries.
 * Throws NebiusCliError if not available.
 */
export const assertNebiusCliAvailable = async (): Promise<void> => {
	try {
		await runNebius(["nebius", "version"]);
	} catch {
		const err = new NebiusCliError(
			"The nebius CLI is not installed or not responding. Install it from https://nebius.com or ensure it is on PATH.",
			"nebius version",
			null,
			"",
		);
		throw err;
	}
};

/**
 * Get the Nebius parent-id from the CLI config.
 * Command: `nebius config get parent-id`
 */
export const getParentId = async (): Promise<string> => {
	const { stdout } = await runNebius(["nebius", "config", "get", "parent-id"]);
	const trimmed = stdout.trim();
	if (!trimmed) {
		throw new NebiusCliError(
			"nebius config get parent-id returned empty output. Run `nebius login` first.",
			"nebius config get parent-id",
			0,
			"",
		);
	}
	return trimmed;
};

/**
 * Get a compute instance by ID.
 * Command: `nebius compute instance get <id> --format json`
 */
export const getInstance = async (instanceId: string): Promise<NebiusInstance | null> => {
	try {
		const { stdout } = await runNebius(["nebius", "compute", "instance", "get", instanceId, "--format", "json"]);
		const data = parseJson(stdout, "instance get");
		if (!data || typeof data !== "object") return null;
		const obj = data as Record<string, unknown>;
		return extractInstance(obj);
	} catch (e) {
		if (e instanceof NebiusCliError && e.exitCode === 0) throw e;
		// Instance not found is common during polling — treat as null.
		if (
			e instanceof NebiusCliError &&
			(e.stderr?.includes("not found") ||
				e.stderr?.includes("InvalidArgument") ||
				e.stderr?.includes("InstanceID is invalid"))
		)
			return null;
		throw e;
	}
};

/**
 * Start a stopped compute instance.
 * Command: `nebius compute instance start <id> --format json`
 */
export const startInstance = async (instanceId: string): Promise<void> => {
	await runNebius(["nebius", "compute", "instance", "start", instanceId, "--format", "json"]);
};

/**
 * Stop a running compute instance.
 * Command: `nebius compute instance stop <id> --format json`
 */
export const stopInstance = async (instanceId: string): Promise<void> => {
	await runNebius(["nebius", "compute", "instance", "stop", instanceId, "--format", "json"]);
};

/**
 * Delete a compute instance.
 * Command: `nebius compute instance delete <id> --format json`
 */
export const deleteInstance = async (instanceId: string): Promise<void> => {
	await runNebius(["nebius", "compute", "instance", "delete", instanceId, "--format", "json"]);
};

/**
 * Create a new Nebius compute instance and return the result.
 *
 * Sends the full request body as JSON via stdin (preferred approach).
 * Command: `nebius compute instance create --format json -`
 */
export interface CreateInstanceInput {
	parentId: string;
	platform: string;
	preset: string;
	subnetId: string;
	imageId?: string;
	imageFamily?: string;
	bootDiskGb: number;
	diskType: string;
	user?: string;
	sshPublicKey?: string;
	name: string;
	ttl?: string;
	labels?: Record<string, string>;
}

const normalizeDiskType = (diskType: string): string => {
	const normalized = diskType.trim().toUpperCase().replace(/-/g, "_");
	if (normalized === "NETWORK_SSD" || normalized === "SSD") return "NETWORK_SSD_NON_REPLICATED";
	return normalized;
};

const NEBIUS_DISK_ALLOCATION_UNIT_BYTES = 99857989632;

const toNebiusDiskSizeBytes = (diskGb: number): string => {
	const requestedBytes = diskGb * 1_000_000_000;
	const units = Math.max(1, Math.ceil(requestedBytes / NEBIUS_DISK_ALLOCATION_UNIT_BYTES));
	return String(units * NEBIUS_DISK_ALLOCATION_UNIT_BYTES);
};

export const createInstance = async (input: CreateInstanceInput): Promise<NebiusInstance> => {
	if (!input.imageId && !input.imageFamily) {
		throw new NebiusCliError(
			"Either imageId or imageFamily is required to create a Nebius boot disk.",
			"nebius compute instance create",
			null,
			"",
		);
	}

	const managedDiskSpec: Record<string, unknown> = {
		size_bytes: toNebiusDiskSizeBytes(input.bootDiskGb),
		type: normalizeDiskType(input.diskType),
	};
	if (input.imageId) {
		managedDiskSpec.source_image_id = input.imageId;
	} else if (input.imageFamily) {
		managedDiskSpec.source_image_family = {
			image_family: input.imageFamily,
		};
	}

	// Build spec object — minimal JSON body with required fields
	const spec: Record<string, unknown> = {
		resources: { platform: input.platform, preset: input.preset },
		network_interfaces: [
			{
				name: "eth0",
				subnet_id: input.subnetId,
				ip_address: {},
				public_ip_address: { static: true },
			},
		],
		boot_disk: {
			attach_mode: "READ_WRITE",
			device_id: "boot-disk",
			managed_disk: {
				name: `${input.name}-boot-disk`,
				spec: managedDiskSpec,
			},
		},
	};

	const userData = createUserData(input.user, input.sshPublicKey);
	if (userData) {
		spec.cloud_init_user_data = userData;
	}

	// Build metadata
	const metadata: Record<string, unknown> = {
		name: input.name,
		parent_id: input.parentId,
	};
	if (input.labels) {
		metadata.labels = input.labels;
	}

	// Build full request JSON
	const requestBody = JSON.stringify({ metadata, spec });

	// Use stdin for the request body
	const argv: string[] = ["nebius", "compute", "instance", "create", "--format", "json", "-"];

	const { stdout } = await runNebius(argv, requestBody);
	const data = parseJson(stdout, "instance create");
	if (!data || typeof data !== "object") {
		throw new NebiusCliError(
			"Nebius instance create returned unexpected output.",
			argv.join(" "),
			0,
			stdout.slice(0, 400),
		);
	}
	return extractInstance(data as Record<string, unknown>);
};

// ─── Internal helpers ────────────────────────────────────────────────────────

/**
 * Build cloud-init user-data as YAML text that adds an SSH key for login.
 */
const createUserData = (user: string | undefined, sshPublicKey: string | undefined): string => {
	if (!sshPublicKey) return "";
	const sshUser = user || "root";
	if (sshUser === "root") {
		return [
			`users:`,
			`  - name: root`,
			`    ssh_authorized_keys:`,
			`      - ${sshPublicKey}`,
			`   `,
			`write_files:`,
			`  - path: /etc/ssh/sshd_config.d/pi.conf`,
			`    content: "PermitRootLogin prohibit-password\\nPubkeyAuthentication yes\\n"`,
			"",
		].join("\n");
	}
	return [
		`users:`,
		`  - name: ${sshUser}`,
		`    sudo: ALL=(ALL) NOPASSWD:ALL`,
		`    shell: /bin/bash`,
		`    ssh_authorized_keys:`,
		`      - ${sshPublicKey}`,
		"",
	].join("\n");
};

/**
 * Extract instance fields from the Nebius JSON response.
 * Tolerates different nesting levels (metadata vs top-level).
 */
const extractInstance = (obj: Record<string, unknown>): NebiusInstance => {
	// Try metadata.id first, then top-level id.
	let id: string | undefined;
	if (typeof obj.id === "string") {
		id = obj.id;
	} else if (
		obj.metadata &&
		typeof obj.metadata === "object" &&
		"id" in obj.metadata &&
		typeof (obj.metadata as Record<string, unknown>).id === "string"
	) {
		id = (obj.metadata as Record<string, unknown>).id as string;
	}

	if (!id) {
		throw new NebiusCliError("Nebius response missing instance id", "", 0, JSON.stringify(obj).slice(0, 400));
	}

	// Name from metadata.name, then top-level name.
	let name: string | undefined;
	if (typeof obj.name === "string") {
		name = obj.name;
	} else if (
		obj.metadata &&
		typeof obj.metadata === "object" &&
		"name" in obj.metadata &&
		typeof (obj.metadata as Record<string, unknown>).name === "string"
	) {
		name = (obj.metadata as Record<string, unknown>).name as string;
	}

	// Status from status.state, status.status, or top-level status.
	let status: string | undefined;
	if (typeof obj.status === "string") {
		status = obj.status;
	} else if (obj.status && typeof obj.status === "object") {
		if (typeof (obj.status as Record<string, unknown>).state === "string") {
			status = (obj.status as Record<string, unknown>).state as string;
		} else if (typeof (obj.status as Record<string, unknown>).status === "string") {
			status = (obj.status as Record<string, unknown>).status as string;
		}
	}

	// Private IP from status.network_interfaces[0].ip_address.address (strip CIDR).
	let privateIp: string | undefined;
	if (obj.status && typeof obj.status === "object") {
		const statusObj = obj.status as Record<string, unknown>;
		if (Array.isArray(statusObj.network_interfaces) && statusObj.network_interfaces.length > 0) {
			const iface = statusObj.network_interfaces[0] as Record<string, unknown>;
			if (iface.ip_address && typeof iface.ip_address === "object") {
				const ipObj = iface.ip_address as Record<string, unknown>;
				if (typeof ipObj.address === "string") {
					privateIp = stripCidr(ipObj.address);
				}
			}
		}
	}

	// Public IP from status.network_interfaces[0].public_ip_address.address (strip CIDR).
	let publicIp: string | undefined;
	if (obj.status && typeof obj.status === "object") {
		const statusObj = obj.status as Record<string, unknown>;
		if (Array.isArray(statusObj.network_interfaces) && statusObj.network_interfaces.length > 0) {
			const iface = statusObj.network_interfaces[0] as Record<string, unknown>;
			if (iface.public_ip_address && typeof iface.public_ip_address === "object") {
				const ipObj = iface.public_ip_address as Record<string, unknown>;
				if (typeof ipObj.address === "string") {
					publicIp = stripCidr(ipObj.address);
				}
			}
		}
	}

	// Labels from metadata.labels, then top-level labels.
	let labels: Record<string, string> | undefined;
	if (obj.labels && typeof obj.labels === "object") {
		labels = obj.labels as Record<string, string>;
	} else if (
		obj.metadata &&
		typeof obj.metadata === "object" &&
		"labels" in obj.metadata &&
		typeof (obj.metadata as Record<string, unknown>).labels === "object"
	) {
		labels = (obj.metadata as Record<string, unknown>).labels as Record<string, string>;
	}

	// Network interfaces (for backwards compatibility with nested arrays).
	let networkInterfaces: NebiusNetworkInterface[] = [];
	if (Array.isArray(obj.network_interfaces)) {
		networkInterfaces = obj.network_interfaces.map((iface: unknown) => {
			if (typeof iface !== "object" || iface === null) return {};
			const i = iface as Record<string, unknown>;
			return {
				nicId: typeof i.nic_id === "string" ? i.nic_id : undefined,
				subnetId: typeof i.subnet_id === "string" ? i.subnet_id : undefined,
				ipAddress: typeof i.ip_address === "string" ? i.ip_address : undefined,
				sharePublicIp: i.share_public_ip === true,
				publicIp: typeof i.public_ip === "string" ? i.public_ip : undefined,
			};
		});
	}

	const createdAt = typeof obj.created_at === "string" ? (obj.created_at as string) : undefined;

	return {
		id,
		name,
		status,
		networkInterfaces: networkInterfaces.length > 0 ? networkInterfaces : undefined,
		privateIp,
		publicIp,
		createdAt,
		labels,
	};
};
