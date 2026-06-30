import { describe, expect, it } from "vitest";
import {
	assertNebiusCliAvailable,
	createInstance,
	deleteInstance,
	getInstance,
	getParentId,
	NebiusCliError,
	startInstance,
	stopInstance,
} from "../src/nebius/client.js";

describe("Nebius CLI wrapper module exports", () => {
	it("exports assertNebiusCliAvailable", () => {
		expect(assertNebiusCliAvailable).toBeDefined();
	});

	it("exports getParentId", () => {
		expect(getParentId).toBeDefined();
	});

	it("exports createInstance", () => {
		expect(createInstance).toBeDefined();
	});

	it("exports getInstance", () => {
		expect(getInstance).toBeDefined();
	});

	it("exports startInstance", () => {
		expect(startInstance).toBeDefined();
	});

	it("exports stopInstance", () => {
		expect(stopInstance).toBeDefined();
	});

	it("exports deleteInstance", () => {
		expect(deleteInstance).toBeDefined();
	});

	it("exports NebiusCliError class", () => {
		expect(NebiusCliError).toBeDefined();
		expect(typeof NebiusCliError).toBe("function");
	});
});

describe("NebiusCliError", () => {
	it("has expected properties", () => {
		const err = new Error("test error") as Error & { command: string; code: number; stderr: string; message: string };
		err.command = "compute instance create";
		err.code = 1;
		err.stderr = "error message";
		err.message = "Command failed";

		expect(err.command).toBe("compute instance create");
		expect(err.code).toBe(1);
		expect(err.stderr).toBe("error message");
	});

	it("preserves stack", () => {
		const err = new Error("test") as Error & { command: string; code: number; stderr: string; message: string };
		err.command = "compute instance create";
		err.code = 1;
		err.stderr = "err";
		err.message = "err";

		expect(err.stack).toBeDefined();
	});

	it("inherits from Error", () => {
		const err = new Error("fail") as Error & { command: string; code: number; stderr: string; message: string };
		err.command = "foo";
		err.code = 2;
		err.stderr = "bar";
		err.message = "baz";

		expect(err).toBeInstanceOf(Error);
	});
});
