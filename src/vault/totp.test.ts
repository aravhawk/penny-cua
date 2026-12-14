import { describe, expect, it } from "vitest";
import { base32Decode, generateTotp, hotp, parseTotpSecret, type TotpAlgorithm } from "./totp.js";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

const SEEDS: Record<TotpAlgorithm, string> = {
  SHA1: "12345678901234567890",
  SHA256: "12345678901234567890123456789012",
  SHA512: "1234567890123456789012345678901234567890123456789012345678901234",
};

describe("TOTP (RFC 6238 appendix B vectors, 8 digits)", () => {
  const vectors: [number, string, string, string][] = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  for (const [time, sha1, sha256, sha512] of vectors) {
    it(`T=${time}`, () => {
      const expected: Record<TotpAlgorithm, string> = { SHA1: sha1, SHA256: sha256, SHA512: sha512 };
      for (const algorithm of Object.keys(SEEDS) as TotpAlgorithm[]) {
        const params = { secret: Buffer.from(SEEDS[algorithm]), algorithm, digits: 8, period: 30 };
        expect(generateTotp(params, time * 1000).code).toBe(expected[algorithm]);
      }
    });
  }

  it("reports seconds until the window ends", () => {
    const params = parseTotpSecret(base32Encode(Buffer.from(SEEDS.SHA1)));
    expect(generateTotp(params, 59_000).expiresInSec).toBe(1);
    expect(generateTotp(params, 60_000).expiresInSec).toBe(30);
    expect(generateTotp(params, 75_500).expiresInSec).toBe(15);
  });
});

describe("HOTP (RFC 4226 appendix D)", () => {
  it("matches the published sequence", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    const params = { secret: Buffer.from(SEEDS.SHA1), algorithm: "SHA1" as const, digits: 6 };
    expected.forEach((code, i) => expect(hotp(params, BigInt(i))).toBe(code));
  });
});

describe("secret parsing", () => {
  it("decodes base32 ignoring case, spaces, dashes and padding", () => {
    expect(base32Decode("mfrg gzdf-mztw q2lk====").toString()).toBe("abcdefghij");
    expect(() => base32Decode("not*base32")).toThrow(/base32/);
    expect(() => base32Decode("   ")).toThrow(/empty/);
  });

  it("treats a bare seed as SHA1/6/30", () => {
    const p = parseTotpSecret("JBSWY3DPEHPK3PXP");
    expect(p).toMatchObject({ algorithm: "SHA1", digits: 6, period: 30 });
    expect(generateTotp(p, 0).code).toHaveLength(6);
  });

  it("parses otpauth URIs including issuer, algorithm, digits and period", () => {
    const p = parseTotpSecret("otpauth://totp/ACME%20Co:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ACME%20Co&algorithm=SHA256&digits=8&period=60");
    expect(p).toMatchObject({ algorithm: "SHA256", digits: 8, period: 60, issuer: "ACME Co", account: "alice@example.com" });
  });

  it("takes issuer from the label when the parameter is absent", () => {
    expect(parseTotpSecret("otpauth://totp/GitHub:bob?secret=JBSWY3DPEHPK3PXP")).toMatchObject({ issuer: "GitHub", account: "bob" });
  });

  it("rejects hotp, missing secret and out-of-range parameters", () => {
    expect(() => parseTotpSecret("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1")).toThrow(/totp/);
    expect(() => parseTotpSecret("otpauth://totp/x")).toThrow(/secret/);
    expect(() => parseTotpSecret("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=9")).toThrow(/digits/);
    expect(() => parseTotpSecret("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5")).toThrow(/algorithm/);
  });
});

describe("otpauth label with a broken percent-escape", () => {
  it("is reported as an invalid URI, not as a raw URIError", () => {
    const parse = () => parseTotpSecret("otpauth://totp/100%:bob?secret=JBSWY3DPEHPK3PXP");
    expect(parse).toThrow("Invalid otpauth URI");
    expect(parse).not.toThrow(URIError);
  });
});
