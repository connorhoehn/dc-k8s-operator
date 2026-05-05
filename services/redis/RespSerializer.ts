export type RespReply = string | number | null | RespReply[] | Buffer;

export function serializeReply(reply: RespReply): Buffer {
  if (reply === null) {
    return Buffer.from('$-1\r\n');
  }
  if (typeof reply === 'number') {
    return Buffer.from(`:${reply}\r\n`);
  }
  if (typeof reply === 'string') {
    return Buffer.from(`$${Buffer.byteLength(reply)}\r\n${reply}\r\n`);
  }
  if (Buffer.isBuffer(reply)) {
    return Buffer.concat([
      Buffer.from(`$${reply.length}\r\n`),
      reply,
      Buffer.from('\r\n'),
    ]);
  }
  if (Array.isArray(reply)) {
    const parts: Uint8Array[] = [Buffer.from(`*${reply.length}\r\n`)];
    for (const item of reply) {
      parts.push(serializeReply(item));
    }
    return Buffer.concat(parts);
  }
  return Buffer.from('-ERR unknown type\r\n');
}

export function serializeOk(): Buffer {
  return Buffer.from('+OK\r\n');
}

export function serializeError(msg: string): Buffer {
  return Buffer.from(`-ERR ${msg}\r\n`);
}

export function serializeSimpleString(str: string): Buffer {
  return Buffer.from(`+${str}\r\n`);
}

export function serializeInteger(n: number): Buffer {
  return Buffer.from(`:${n}\r\n`);
}
