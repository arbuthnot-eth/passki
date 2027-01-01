/**
 * Hand-written proto3 codec for `passki.v1.PasskiService`.
 * Schema: proto/passki.proto
 */

import {
  decodeFields,
  encodeBoolField,
  encodeMessage,
  encodeStringField,
  firstBool,
  firstString,
  allStrings,
  encodeVarintField,
  firstVarint,
} from './proto-codec.js';

export function encodeHealthRequest(): Uint8Array {
  return new Uint8Array();
}

export function encodeHealthResponse(res: { ok: boolean; status: string; version: string }): Uint8Array {
  const parts: Uint8Array[] = [];
  if (res.ok) parts.push(encodeBoolField(1, true));
  if (res.status) parts.push(encodeStringField(2, res.status));
  if (res.version) parts.push(encodeStringField(3, res.version));
  return encodeMessage(parts);
}

export function decodeHealthResponse(buf: Uint8Array): { ok: boolean; status: string; version: string } {
  const fields = decodeFields(buf);
  return {
    ok: firstBool(fields, 1),
    status: firstString(fields, 2),
    version: firstString(fields, 3),
  };
}

export function encodeResolveRequest(name: string): Uint8Array {
  return name ? encodeStringField(1, name) : new Uint8Array();
}

export function decodeResolveRequest(buf: Uint8Array): { name: string } {
  return { name: firstString(decodeFields(buf), 1) };
}

export function encodeResolveResponse(res: { name: string; found: boolean; addresses: string[] }): Uint8Array {
  const parts: Uint8Array[] = [];
  if (res.name) parts.push(encodeStringField(1, res.name));
  if (res.found) parts.push(encodeBoolField(2, true));
  for (const address of res.addresses) parts.push(encodeStringField(3, address));
  return encodeMessage(parts);
}

export function decodeResolveResponse(buf: Uint8Array): { name: string; found: boolean; addresses: string[] } {
  const fields = decodeFields(buf);
  return {
    name: firstString(fields, 1),
    found: firstBool(fields, 2),
    addresses: allStrings(fields, 3),
  };
}

export function encodeQuoteRequest(req: { action: string; label: string }): Uint8Array {
  const parts: Uint8Array[] = [];
  if (req.action) parts.push(encodeStringField(1, req.action));
  if (req.label) parts.push(encodeStringField(2, req.label));
  return encodeMessage(parts);
}

export function decodeQuoteRequest(buf: Uint8Array): { action: string; label: string } {
  const fields = decodeFields(buf);
  return { action: firstString(fields, 1), label: firstString(fields, 2) };
}

export function encodeQuoteResponse(res: {
  action: string;
  label: string;
  priceUsd: string;
  currency: string;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (res.action) parts.push(encodeStringField(1, res.action));
  if (res.label) parts.push(encodeStringField(2, res.label));
  if (res.priceUsd) parts.push(encodeStringField(3, res.priceUsd));
  if (res.currency) parts.push(encodeStringField(4, res.currency));
  return encodeMessage(parts);
}

export function decodeQuoteResponse(buf: Uint8Array): {
  action: string;
  label: string;
  priceUsd: string;
  currency: string;
} {
  const fields = decodeFields(buf);
  return {
    action: firstString(fields, 1),
    label: firstString(fields, 2),
    priceUsd: firstString(fields, 3),
    currency: firstString(fields, 4),
  };
}

export function encodeCallRequest(req: { name: string; inputJson: string; paymentSignature: string; authorization: string }): Uint8Array {
  const parts: Uint8Array[] = [];
  if (req.name) parts.push(encodeStringField(1, req.name));
  if (req.inputJson) parts.push(encodeStringField(2, req.inputJson));
  if (req.paymentSignature) parts.push(encodeStringField(3, req.paymentSignature));
  if (req.authorization) parts.push(encodeStringField(4, req.authorization));
  return encodeMessage(parts);
}

export function decodeCallRequest(buf: Uint8Array): { name: string; inputJson: string; paymentSignature: string; authorization: string } {
  const fields = decodeFields(buf);
  return {
    name: firstString(fields, 1),
    inputJson: firstString(fields, 2),
    paymentSignature: firstString(fields, 3),
    authorization: firstString(fields, 4),
  };
}

export function encodeCallResponse(res: {
  paymentRequired: boolean;
  httpStatus: number;
  challengeJson: string;
  resultJson: string;
  receiptJson: string;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (res.paymentRequired) parts.push(encodeBoolField(1, true));
  if (res.httpStatus) parts.push(encodeVarintField(2, res.httpStatus));
  if (res.challengeJson) parts.push(encodeStringField(3, res.challengeJson));
  if (res.resultJson) parts.push(encodeStringField(4, res.resultJson));
  if (res.receiptJson) parts.push(encodeStringField(5, res.receiptJson));
  return encodeMessage(parts);
}

export function decodeCallResponse(buf: Uint8Array): {
  paymentRequired: boolean;
  httpStatus: number;
  challengeJson: string;
  resultJson: string;
  receiptJson: string;
} {
  const fields = decodeFields(buf);
  return {
    paymentRequired: firstBool(fields, 1),
    httpStatus: Number(firstVarint(fields, 2) ?? 0n),
    challengeJson: firstString(fields, 3),
    resultJson: firstString(fields, 4),
    receiptJson: firstString(fields, 5),
  };
}
