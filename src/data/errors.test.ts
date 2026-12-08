import { describe, it, expect } from "vitest";
import { DataLayerError } from "./errors";

describe("DataLayerError", () => {
  describe("constructor from AppError", () => {
    it("copies code, message, and recoverable from the AppError", () => {
      const err = new DataLayerError({
        code: "NetworkError",
        message: "Lost connection mid-flight",
        recoverable: true,
      });
      expect(err.code).toBe("NetworkError");
      expect(err.message).toBe("Lost connection mid-flight");
      expect(err.recoverable).toBe(true);
    });

    it("copies context when present", () => {
      const err = new DataLayerError({
        code: "Forbidden",
        message: "Insufficient power level",
        recoverable: false,
        context: { roomId: "!opsplan:agency.gov", required: 50 },
      });
      expect(err.context).toEqual({ roomId: "!opsplan:agency.gov", required: 50 });
    });

    it("leaves context undefined when the source AppError has none", () => {
      const err = new DataLayerError({
        code: "NotFound",
        message: "Room not found",
        recoverable: false,
      });
      expect(err.context).toBeUndefined();
    });

    it("sets the name to DataLayerError so console output is identifiable", () => {
      const err = new DataLayerError({
        code: "ServerError",
        message: "Backend exploded",
        recoverable: true,
      });
      expect(err.name).toBe("DataLayerError");
    });

    it("is a real Error subclass with a stack trace", () => {
      const err = new DataLayerError({
        code: "InvalidInput",
        message: "Empty room id",
        recoverable: false,
      });
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(DataLayerError);
      expect(typeof err.stack).toBe("string");
    });
  });

  describe(".of() convenience constructor", () => {
    it("defaults recoverable to false", () => {
      const err = DataLayerError.of("Forbidden", "Not allowed");
      expect(err.recoverable).toBe(false);
    });

    it("honors explicit recoverable=true", () => {
      const err = DataLayerError.of("Timeout", "Slow", { recoverable: true });
      expect(err.recoverable).toBe(true);
    });

    it("passes context through when supplied", () => {
      const err = DataLayerError.of("RateLimited", "Too many requests", {
        context: { retryAfterMs: 5000 },
      });
      expect(err.context).toEqual({ retryAfterMs: 5000 });
    });

    it("omits context when not supplied (does not set to undefined)", () => {
      const err = DataLayerError.of("NotFound", "Missing");
      expect(err.context).toBeUndefined();
    });
  });

  describe(".toAppError()", () => {
    it("round-trips through AppError without losing fields", () => {
      const original = DataLayerError.of("Conflict", "Already changed", {
        recoverable: true,
        context: { eventId: "$abc" },
      });
      const appError = original.toAppError();
      expect(appError).toEqual({
        code: "Conflict",
        message: "Already changed",
        recoverable: true,
        context: { eventId: "$abc" },
      });
    });

    it("omits context in the output when not present on the error", () => {
      const err = DataLayerError.of("NotAuthenticated", "Token expired");
      const appError = err.toAppError();
      expect("context" in appError).toBe(false);
    });
  });

  describe(".is() type guard", () => {
    it("returns true for DataLayerError instances", () => {
      const err = DataLayerError.of("Forbidden", "Nope");
      expect(DataLayerError.is(err)).toBe(true);
    });

    it("returns false for plain Error", () => {
      expect(DataLayerError.is(new Error("nope"))).toBe(false);
    });

    it("returns false for AppError-shaped plain objects", () => {
      const looksLikeOne = {
        code: "Forbidden",
        message: "Nope",
        recoverable: false,
      };
      expect(DataLayerError.is(looksLikeOne)).toBe(false);
    });

    it("returns false for null and undefined", () => {
      expect(DataLayerError.is(null)).toBe(false);
      expect(DataLayerError.is(undefined)).toBe(false);
    });

    it("returns false for primitives", () => {
      expect(DataLayerError.is("Forbidden")).toBe(false);
      expect(DataLayerError.is(42)).toBe(false);
    });
  });
});
