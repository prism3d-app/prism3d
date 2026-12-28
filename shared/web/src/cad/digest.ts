import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Check } from "./shape";

const digest = /^[0-9a-f]{64}$/;

export const isDigest: Check<string> = (value): value is string => typeof value === "string" && digest.test(value);

/** The browser's own SHA-256 is missing on a page opened over plain HTTP, as on many home networks. */
export const digestOf = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
