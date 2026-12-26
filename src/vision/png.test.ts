import { describe, expect, it } from "vitest";
import { decodePng, downscalePng, encodePng } from "./png.js";

function gradient(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([x % 256, y % 256, (x + y) % 256, 255], (y * width + x) * 4);
  return data;
}

describe("png", () => {
  it("round-trips an RGBA image", () => {
    const data = gradient(40, 30);
    const back = decodePng(encodePng({ width: 40, height: 30, data }));
    expect(back).toMatchObject({ width: 40, height: 30 });
    expect(back?.data.equals(data)).toBe(true);
  });

  it("shrinks the longest side to the limit and averages the pixels it merges", () => {
    const data = Buffer.alloc(8 * 4 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) data.set(x < 4 ? [200, 0, 0, 255] : [0, 0, 200, 255], (y * 8 + x) * 4);
    const scaled = downscalePng(encodePng({ width: 8, height: 4, data }), 4);
    expect(scaled).toMatchObject({ width: 4, height: 2, scale: 0.5 });
    const raster = decodePng(scaled!.png)!;
    expect([...raster.data.subarray(0, 4)]).toEqual([200, 0, 0, 255]);
    expect([...raster.data.subarray(12, 16)]).toEqual([0, 0, 200, 255]);
  });

  it("leaves a small image alone and refuses what it cannot read", () => {
    const png = encodePng({ width: 10, height: 10, data: gradient(10, 10) });
    expect(downscalePng(png, 512)?.png).toBe(png);
    expect(downscalePng(Buffer.from("not a png"), 512)).toBeUndefined();
  });
});

describe("screenshot edges", () => {
  it.each([[1024, 769], [769, 1024]])("keeps the far edge of a %ix%i screenshot when the short side rounds down", (width, height) => {
    const data = Buffer.alloc(width * height * 4);
    data.fill(255, data.length - 4);
    const scaled = downscalePng(encodePng({ width, height, data }), 256)!;
    expect(decodePng(scaled.png)!.data.at(-1)).toBeGreaterThan(0);
  });

  it("declines a short image header instead of throwing while reading its dimensions", () => {
    const png = encodePng({ width: 1, height: 1, data: Buffer.alloc(4) });
    png.writeUInt32BE(4, 8);
    expect(decodePng(png)).toBeUndefined();
  });
});
