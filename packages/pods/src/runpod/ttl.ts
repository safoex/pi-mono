import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { scpFile, sshExec } from "../ssh.js";

// Paths on the remote pod (rootfs — ephemeral across recreations, survives reboot).
const KEY_PATH = "/root/.pi_runpod_key";
const PID_PATH = "/root/.pi_ttl.pid";
const DEADLINE_PATH = "/root/.pi_ttl.deadline";
const LOG_PATH = "/tmp/pi-ttl.log";

export const parseDuration = (input: string): number => {
	const m = input.trim().match(/^(\d+)\s*([smhd]?)$/i);
	if (!m) throw new Error(`Invalid duration: "${input}". Use e.g. "90", "30m", "2h", "1d".`);
	const n = parseInt(m[1], 10);
	switch (m[2].toLowerCase()) {
		case "":
		case "s":
			return n;
		case "m":
			return n * 60;
		case "h":
			return n * 3600;
		case "d":
			return n * 86400;
		default:
			throw new Error(`Invalid duration unit in "${input}"`);
	}
};

export const formatRemaining = (seconds: number): string => {
	if (seconds <= 0) return "expired";
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	if (h) return `${h}h${m}m`;
	if (m) return `${m}m${s}s`;
	return `${s}s`;
};

/**
 * Install a detached TTL watchdog on the pod. Kills any prior watchdog first.
 * The API key is written to a 600-perm file on the pod; the watchdog reads it
 * at run time so the key never appears in `ps`, bash history, or the log.
 */
export const installTtl = async (sshCmd: string, podId: string, ttlSeconds: number, apiKey: string): Promise<void> => {
	const cancelSnippet = `
		if [ -f ${PID_PATH} ]; then
			OLD_PID=$(cat ${PID_PATH} 2>/dev/null || true)
			if [ -n "$OLD_PID" ]; then
				kill -- -$OLD_PID 2>/dev/null || kill $OLD_PID 2>/dev/null || true
			fi
			rm -f ${PID_PATH} ${DEADLINE_PATH}
		fi
	`;

	await uploadApiKey(sshCmd, apiKey);

	const deadline = Math.floor(Date.now() / 1000) + ttlSeconds;

	const spawnWatchdog = `
		cat > /root/.pi_ttl_runner.sh << 'TTLEOF'
#!/usr/bin/env bash
set -u
sleep ${ttlSeconds}
RUNPOD_API_KEY=$(cat ${KEY_PATH} 2>/dev/null || true)
if [ -z "$RUNPOD_API_KEY" ]; then
  echo "[ttl] no key file, aborting" >&2
  exit 1
fi
POD_ID="${podId}"
curl -s -X POST https://api.runpod.io/graphql \\
  -H "Authorization: Bearer $RUNPOD_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d "{\\"query\\":\\"mutation { podStop(input: {podId: \\\\\\"$POD_ID\\\\\\"}) { id } }\\"}"
TTLEOF
		chmod +x /root/.pi_ttl_runner.sh
		echo ${deadline} > ${DEADLINE_PATH}
		nohup setsid /root/.pi_ttl_runner.sh >> ${LOG_PATH} 2>&1 </dev/null &
		echo $! > ${PID_PATH}
		disown 2>/dev/null || true
	`;

	const full = `${cancelSnippet}\n${spawnWatchdog}`;
	const res = await sshExec(sshCmd, `bash -lc ${shellQuote(full)}`);
	if (res.exitCode !== 0) {
		throw new Error(`Failed to install TTL watchdog: ${res.stderr || res.stdout}`);
	}
};

export const cancelTtl = async (sshCmd: string): Promise<boolean> => {
	const cmd = `
		if [ -f ${PID_PATH} ]; then
			PID=$(cat ${PID_PATH} 2>/dev/null || true)
			if [ -n "$PID" ]; then
				kill -- -$PID 2>/dev/null || kill $PID 2>/dev/null || true
			fi
			rm -f ${PID_PATH} ${DEADLINE_PATH}
			echo cancelled
		else
			echo none
		fi
	`;
	const res = await sshExec(sshCmd, `bash -lc ${shellQuote(cmd)}`);
	return res.stdout.trim() === "cancelled";
};

export const readTtlStatus = async (sshCmd: string): Promise<{ deadline: number; remaining: number } | null> => {
	const res = await sshExec(sshCmd, `cat ${DEADLINE_PATH} 2>/dev/null || true`);
	const n = parseInt(res.stdout.trim(), 10);
	if (!Number.isFinite(n) || n <= 0) return null;
	const remaining = n - Math.floor(Date.now() / 1000);
	return { deadline: n, remaining };
};

const uploadApiKey = async (sshCmd: string, apiKey: string): Promise<void> => {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-runpod-"));
	const tempFile = join(tempDir, "api-key");
	try {
		writeFileSync(tempFile, `${apiKey}\n`, { mode: 0o600 });
		const uploaded = await scpFile(sshCmd, tempFile, KEY_PATH);
		if (!uploaded) {
			throw new Error("Failed to upload RunPod API key file");
		}
		const chmod = await sshExec(sshCmd, `chmod 600 ${KEY_PATH}`);
		if (chmod.exitCode !== 0) {
			throw new Error(`Failed to secure remote key file: ${chmod.stderr || chmod.stdout}`);
		}
	} finally {
		rmSync(tempDir, { force: true, recursive: true });
	}
};

// Single-quote a string for safe passing as a single shell argv arg.
const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
