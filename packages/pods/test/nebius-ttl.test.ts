import { describe, expect, it } from "vitest";
import { parseTtlDuration } from "../src/nebius/target.js";

describe("parseTtlDuration", () => {
	it("parses bare number as seconds", () => {
		expect(parseTtlDuration("90")).toBe(90);
	});

	it("parses seconds suffix", () => {
		expect(parseTtlDuration("90s")).toBe(90);
	});

	it("parses minutes suffix", () => {
		expect(parseTtlDuration("30m")).toBe(1800);
	});

	it("parses hours suffix", () => {
		expect(parseTtlDuration("2h")).toBe(7200);
	});

	it("parses days suffix", () => {
		expect(parseTtlDuration("1d")).toBe(86400);
	});

	it("parses 0 as 0", () => {
		expect(parseTtlDuration("0")).toBe(0);
	});

	it("parses 0s as 0", () => {
		expect(parseTtlDuration("0s")).toBe(0);
	});

	it("parses large values", () => {
		expect(parseTtlDuration("365d")).toBe(365 * 86400);
		expect(parseTtlDuration("72h")).toBe(72 * 3600);
		expect(parseTtlDuration("1440m")).toBe(1440 * 60);
	});

	it("throws for negative duration", () => {
		expect(() => parseTtlDuration("-1")).toThrow(/invalid ttl/i);
		expect(() => parseTtlDuration("-5m")).toThrow(/invalid ttl/i);
	});

	it("throws for empty string", () => {
		expect(() => parseTtlDuration("")).toThrow(/invalid ttl/i);
	});

	it("throws for unknown suffix", () => {
		expect(() => parseTtlDuration("10x")).toThrow(/invalid ttl/i);
		expect(() => parseTtlDuration("abc")).toThrow(/invalid ttl/i);
	});

	it("throws for non-numeric input", () => {
		expect(() => parseTtlDuration("foo")).toThrow(/invalid ttl/i);
	});

	it("throws for mixed invalid input", () => {
		expect(() => parseTtlDuration("12ab")).toThrow(/invalid ttl/i);
	});

	it("parses single digit", () => {
		expect(parseTtlDuration("5")).toBe(5);
		expect(parseTtlDuration("5s")).toBe(5);
	});

	it("parses two digit values", () => {
		expect(parseTtlDuration("42")).toBe(42);
		expect(parseTtlDuration("42m")).toBe(42 * 60);
		expect(parseTtlDuration("42h")).toBe(42 * 3600);
	});

	it("parses multi-digit values", () => {
		expect(parseTtlDuration("999")).toBe(999);
		expect(parseTtlDuration("999m")).toBe(999 * 60);
		expect(parseTtlDuration("999h")).toBe(999 * 3600);
	});
});
