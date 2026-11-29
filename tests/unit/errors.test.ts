import { describe, it, expect } from "vitest";
import { toAppError, AppError, defaultCodeForStatus, handleRouteError } from "../../src/lib/errors.js";

describe("toAppError", () => {
  it("passes AppError through", () => {
    const e = new AppError(422, "limit", "CREDIT_LIMIT_EXCEEDED");
    expect(toAppError(e)).toBe(e);
  });
  it("maps unique violations to 409", () => {
    expect(toAppError(new Error("Unique constraint failed (P2002)")).status).toBe(409);
    expect(toAppError(new Error("barcode_key exists")).status).toBe(409);
  });
  it("maps DB connectivity to 503 without leaking strings", () => {
    const e = toAppError(new Error("Can't reach database server at localhost:5432"));
    expect(e.status).toBe(503);
    expect(e.code).toBe("DB_NOT_CONFIGURED");
  });
  it("sanitizes marathon messages", () => {
    const e = toAppError(new Error("x".repeat(600)));
    expect(e.message).toBe("Internal Server Error");
    expect(e.status).toBe(500);
  });
  it("gives unknown exceptions an INTERNAL_ERROR code", () => {
    expect(toAppError(new Error("boom")).code).toBe("INTERNAL_ERROR");
  });
});

describe("error codes fall back by status", () => {
  it("defaults codes for AppErrors constructed without one", () => {
    expect(new AppError(400, "x").code).toBe("VALIDATION");
    expect(new AppError(401, "x").code).toBe("UNAUTHORIZED");
    expect(new AppError(403, "x").code).toBe("FORBIDDEN");
    expect(new AppError(404, "x").code).toBe("NOT_FOUND");
    expect(new AppError(409, "x").code).toBe("CONFLICT");
    expect(new AppError(410, "x").code).toBe("NOT_FOUND");
    expect(new AppError(422, "x").code).toBe("VALIDATION");
    expect(new AppError(500, "x").code).toBe("INTERNAL_ERROR");
    expect(new AppError(503, "x").code).toBe("DB_NOT_CONFIGURED");
    expect(new AppError(418, "x").code).toBe("INTERNAL_ERROR");
  });

  it("keeps explicit codes intact", () => {
    expect(new AppError(409, "x", "PHONE_TAKEN").code).toBe("PHONE_TAKEN");
    expect(defaultCodeForStatus(404)).toBe("NOT_FOUND");
  });

  it("handleRouteError always emits a code", () => {
    let payload: unknown;
    const c = { json: (data: unknown, status: number) => { payload = data; return { data, status }; } };
    handleRouteError(c, new Error("boom"));
    expect(payload).toMatchObject({ error: "boom", code: "INTERNAL_ERROR" });
  });
});
