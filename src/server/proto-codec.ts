/**
 * Tiny proto3 codec for the handful of unary messages Passki encodes by hand.
 * Wire types: 0 = varint, 2 = length-delimited.
 */

export function encodeVarint(value: number | bigint): Uint8Array {
  let n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n) throw new Error('varint must be unsigned');
  const bytes: number[] = [];
  while (n > 0x7fn) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Uint8Array.from(bytes);
}

export function decodeVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.byteLength) {
    const b = buf[i]!;
    result |= BigInt(b & 0x7f) << shift;
    i += 1;
    if ((b & 0x80) === 0) return { value: result, next: i };
    shift += 7n;
    if (shift > 70n) throw new Error('varint too long');
  }
  throw new Error('truncated varint');
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function encodeKey(field: number, wire: 0 | 2): Uint8Array {
  return encodeVarint((field << 3) | wire);
}

export function encodeBytesField(field: number, bytes: Uint8Array): Uint8Array {
  return concat([encodeKey(field, 2), encodeVarint(bytes.byteLength), bytes]);
}

export function encodeStringField(field: number, value: string): Uint8Array {
  return encodeBytesField(field, new TextEncoder().encode(value));
}

export function encodeVarintField(field: number, value: number | bigint): Uint8Array {
  return concat([encodeKey(field, 0), encodeVarint(value)]);
}

export function encodeBoolField(field: number, value: boolean): Uint8Array {
  return encodeVarintField(field, value ? 1 : 0);
}

export function encodeMessage(parts: Uint8Array[]): Uint8Array {
  return concat(parts.filter((p) => p.byteLength > 0));
}

export interface ProtoField {
  field: number;
  wire: number;
  bytes?: Uint8Array;
  varint?: bigint;
}

export function decodeFields(buf: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < buf.byteLength) {
    const key = decodeVarint(buf, offset);
    offset = key.next;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (wire === 0) {
      const v = decodeVarint(buf, offset);
      fields.push({ field, wire, varint: v.value });
      offset = v.next;
    } else if (wire === 2) {
      const len = decodeVarint(buf, offset);
      offset = len.next;
      const end = offset + Number(len.value);
      if (end > buf.byteLength) throw new Error('truncated length-delimited field');
      fields.push({ field, wire, bytes: buf.subarray(offset, end) });
      offset = end;
    } else if (wire === 1) {
      if (offset + 8 > buf.byteLength) throw new Error('truncated 64-bit field');
      fields.push({ field, wire, bytes: buf.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > buf.byteLength) throw new Error('truncated 32-bit field');
      fields.push({ field, wire, bytes: buf.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

export function firstBytes(fields: ProtoField[], field: number): Uint8Array | undefined {
  return fields.find((f) => f.field === field && f.bytes)?.bytes;
}

export function allBytes(fields: ProtoField[], field: number): Uint8Array[] {
  return fields.filter((f) => f.field === field && f.bytes).map((f) => f.bytes!);
}

export function firstString(fields: ProtoField[], field: number): string {
  const bytes = firstBytes(fields, field);
  return bytes ? new TextDecoder().decode(bytes) : '';
}

export function allStrings(fields: ProtoField[], field: number): string[] {
  return allBytes(fields, field).map((b) => new TextDecoder().decode(b));
}

export function firstVarint(fields: ProtoField[], field: number): bigint | undefined {
  return fields.find((f) => f.field === field && f.varint !== undefined)?.varint;
}

export function firstBool(fields: ProtoField[], field: number): boolean {
  return (firstVarint(fields, field) ?? 0n) !== 0n;
}
