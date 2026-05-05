export type RespValue = string | number | null | RespValue[] | Buffer;

export class RespParser {
  private buffer = Buffer.alloc(0);
  private readonly results: RespValue[][] = [];

  feed(data: Buffer): RespValue[][] {
    this.buffer = Buffer.concat([this.buffer, data]);

    const commands: RespValue[][] = [];
    let result = this.tryParse();
    while (result !== undefined) {
      if (Array.isArray(result)) {
        commands.push(result as RespValue[]);
      }
      result = this.tryParse();
    }
    return commands;
  }

  private tryParse(): RespValue | undefined {
    if (this.buffer.length === 0) return undefined;

    const type = String.fromCharCode(this.buffer[0]);
    switch (type) {
      case '+': return this.parseSimpleString();
      case '-': return this.parseError();
      case ':': return this.parseInteger();
      case '$': return this.parseBulkString();
      case '*': return this.parseArray();
      default: return this.parseInline();
    }
  }

  private parseSimpleString(): string | undefined {
    const idx = this.findCRLF();
    if (idx < 0) return undefined;
    const str = this.buffer.subarray(1, idx).toString();
    this.buffer = this.buffer.subarray(idx + 2);
    return str;
  }

  private parseError(): string | undefined {
    const idx = this.findCRLF();
    if (idx < 0) return undefined;
    const str = this.buffer.subarray(1, idx).toString();
    this.buffer = this.buffer.subarray(idx + 2);
    return str;
  }

  private parseInteger(): number | undefined {
    const idx = this.findCRLF();
    if (idx < 0) return undefined;
    const num = parseInt(this.buffer.subarray(1, idx).toString(), 10);
    this.buffer = this.buffer.subarray(idx + 2);
    return num;
  }

  private parseBulkString(): string | null | undefined {
    const idx = this.findCRLF();
    if (idx < 0) return undefined;
    const len = parseInt(this.buffer.subarray(1, idx).toString(), 10);
    if (len === -1) {
      this.buffer = this.buffer.subarray(idx + 2);
      return null;
    }
    const start = idx + 2;
    const end = start + len;
    if (this.buffer.length < end + 2) return undefined;
    const str = this.buffer.subarray(start, end).toString();
    this.buffer = this.buffer.subarray(end + 2);
    return str;
  }

  private parseArray(): RespValue[] | null | undefined {
    const idx = this.findCRLF();
    if (idx < 0) return undefined;
    const count = parseInt(this.buffer.subarray(1, idx).toString(), 10);
    if (count === -1) {
      this.buffer = this.buffer.subarray(idx + 2);
      return null;
    }

    const saved = this.buffer;
    this.buffer = this.buffer.subarray(idx + 2);

    const items: RespValue[] = [];
    for (let i = 0; i < count; i++) {
      const item = this.tryParse();
      if (item === undefined) {
        this.buffer = saved;
        return undefined;
      }
      items.push(item);
    }
    return items;
  }

  private parseInline(): RespValue[] | undefined {
    const idx = this.findCRLF();
    if (idx < 0) {
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx < 0) return undefined;
      const line = this.buffer.subarray(0, nlIdx).toString().trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      return line.split(/\s+/);
    }
    const line = this.buffer.subarray(0, idx).toString().trim();
    this.buffer = this.buffer.subarray(idx + 2);
    return line.split(/\s+/);
  }

  private findCRLF(): number {
    for (let i = 0; i < this.buffer.length - 1; i++) {
      if (this.buffer[i] === 0x0d && this.buffer[i + 1] === 0x0a) return i;
    }
    return -1;
  }
}
