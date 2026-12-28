import { describe, expect, it } from "vitest";
import { dogGenotypes } from "../../db/schema.js";

/** postgres.js and the Neon driver hand bytea over as a Buffer or as "\x..." text. */
const read = (value: unknown) => dogGenotypes.genotypes.mapFromDriverValue(value as never);
const write = (value: Uint8Array) => dogGenotypes.genotypes.mapToDriverValue(value) as unknown;

const expectPlainBytes = (result: unknown, bytes: number[]) => {
  expect(Object.getPrototypeOf(result)).toBe(Uint8Array.prototype);
  expect(Array.from(result as Uint8Array)).toEqual(bytes);
};

/** A view into the middle of a larger buffer, as Node's Buffer pool produces. */
const slice = () => Buffer.from([9, 9, 0, 255, 16, 9]).subarray(2, 5);

describe("bytea column", () => {
  it("reads a Buffer as a plain Uint8Array", () => {
    expectPlainBytes(read(Buffer.from([0, 255, 16])), [0, 255, 16]);
  });

  it("reads only its own bytes from a slice of a larger pool", () => {
    const result = read(slice());
    expectPlainBytes(result, [0, 255, 16]);
    expect((result as Uint8Array).buffer.byteLength).toBe(3);
  });

  it("reads hex text", () => {
    expectPlainBytes(read("\\x00ff10"), [0, 255, 16]);
    expectPlainBytes(read("\\x"), []);
  });

  it("writes only the bytes of a view, as a Buffer", () => {
    const view = slice();
    const written = write(new Uint8Array(view.buffer, view.byteOffset, 3));
    expect(Buffer.isBuffer(written)).toBe(true);
    expect(Array.from(written as Buffer)).toEqual([0, 255, 16]);
  });
});
