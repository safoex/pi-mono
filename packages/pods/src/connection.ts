import { createServer } from "net";
import type { Pod } from "./types.js";

interface ParsedSshCommand {
	sshBinary: string;
	sshArgs: string[];
	host: string;
}

const parseSshCommand = (sshCmd: string): ParsedSshCommand => {
	const sshParts = sshCmd.split(" ").filter((p) => p);
	const sshBinary = sshParts[0];
	const sshArgs = sshParts.slice(1);
	const host = sshArgs.find((p) => p.includes("@")) ?? "";

	return { sshBinary, sshArgs, host };
};

export const getModelBaseUrl = (pod: Pod, port: number): string => {
	if (pod.provider === "runpod") {
		return `http://127.0.0.1:${port}/v1`;
	}

	const { host } = parseSshCommand(pod.ssh);
	return `http://${host.split("@")[1] || "localhost"}:${port}/v1`;
};

export const getTunnelCommand = (pod: Pod, remotePort: number, localPort: number = remotePort): string => {
	const { sshBinary, sshArgs, host } = parseSshCommand(pod.ssh);
	const argsWithoutHost = sshArgs.filter((arg) => arg !== host);
	return [
		sshBinary,
		"-N",
		"-L",
		`${localPort}:127.0.0.1:${remotePort}`,
		"-o",
		"ExitOnForwardFailure=yes",
		...argsWithoutHost,
		host,
	].join(" ");
};

export const findFreeLocalPort = async (startPort: number): Promise<number> => {
	for (let port = startPort; port < startPort + 1000; port++) {
		const isFree = await new Promise<boolean>((resolve) => {
			const server = createServer();
			server.unref();
			server.on("error", () => resolve(false));
			server.listen(port, "127.0.0.1", () => {
				server.close(() => resolve(true));
			});
		});
		if (isFree) return port;
	}
	throw new Error(`Could not find a free local port starting at ${startPort}`);
};
