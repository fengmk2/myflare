import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { deploymentLimits } from './limits.ts';
import { DeploymentError } from './remote.ts';
import type { Mode } from './remote.ts';

type Limits = ReturnType<typeof deploymentLimits>;
interface Pending {
  email: string;
  mode: Mode;
  sha256: string;
  data: Buffer;
  received: number;
  timer: NodeJS.Timeout;
}

function one(req: IncomingMessage, key: string) {
  const values = req.headersDistinct[key];
  if (values?.length !== 1) {
    throw new DeploymentError(400, 'Missing or duplicate upload header.');
  }
  return values[0];
}

export async function readBody(req: IncomingMessage, max: number, expected?: number) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > max) {
    throw new DeploymentError(413, 'Upload exceeds the size limit.');
  }
  if (declared !== undefined && expected !== undefined && Number(declared) !== expected) {
    throw new DeploymentError(400, 'Chunk size does not match its range.');
  }
  let bytes = 0;
  const chunks: Array<Buffer> = [];
  try {
    // Keep the socket open on early exit so the client can receive a 413.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) {
        throw new DeploymentError(400, 'Expected a binary request body.');
      }
      bytes += chunk.length;
      if (bytes > max) {
        throw new DeploymentError(413, 'Upload exceeds the size limit.');
      }
      if (expected !== undefined && bytes > expected) {
        throw new DeploymentError(400, 'Invalid chunk length.');
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof DeploymentError) {
      throw error;
    }
    throw new DeploymentError(400, 'Incomplete request.');
  }
  if (!bytes || !req.complete || (expected !== undefined && bytes !== expected)) {
    throw new DeploymentError(400, 'Incomplete upload.');
  }
  return Buffer.concat(chunks, bytes);
}

// Each dashboard owns a bounded set of drafts. No JWTs or partial releases are persisted.
export class Uploads {
  readonly limits: Limits;
  private readonly pending = new Map<string, Pending>();

  constructor(limits = deploymentLimits()) {
    this.limits = limits;
  }

  clear() {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
    }
    this.pending.clear();
  }

  async receive(req: IncomingMessage, mode: Mode, email: string) {
    const type = req.headersDistinct['content-type'];
    if (type?.length !== 1 || req.headersDistinct['content-encoding']) {
      throw new DeploymentError(415, 'Expected an uncompressed deployment.');
    }
    const { maxDeploymentBytes, chunkBytes } = this.limits;
    if (/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(type[0])) {
      if (['x-myflare-upload', 'x-myflare-range', 'x-myflare-sha256'].some((k) => req.headersDistinct[k])) {
        throw new DeploymentError(400, 'Chunks require application/octet-stream.');
      }
      return readBody(req, maxDeploymentBytes);
    }
    if (type[0].toLowerCase() !== 'application/octet-stream') {
      throw new DeploymentError(415, 'Unsupported upload format.');
    }

    const id = one(req, 'x-myflare-upload');
    const sha256 = one(req, 'x-myflare-sha256');
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(one(req, 'x-myflare-range'));
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
      !/^[0-9a-f]{64}$/.test(sha256) ||
      !range
    ) {
      throw new DeploymentError(400, 'Invalid chunk headers.');
    }
    const [start, end, total] = range.slice(1).map(Number);
    if (total > maxDeploymentBytes || end - start + 1 > chunkBytes) {
      throw new DeploymentError(413, 'Package or chunk too large.');
    }
    if (end < start || end >= total) {
      throw new DeploymentError(400, 'Invalid chunk range.');
    }
    const body = await readBody(req, chunkBytes, end - start + 1);

    // Check offsets and append without yielding, including when concurrent requests finish together.
    let item = this.pending.get(id);
    if (!item) {
      if (start !== 0) {
        throw new DeploymentError(409, 'Unknown or expired upload. Start again.');
      }
      if (this.pending.size >= 2) {
        throw new DeploymentError(429, 'Too many unfinished uploads.');
      }
      const timer = setTimeout(() => this.pending.delete(id), 5 * 60_000).unref();
      item = { email, mode, sha256, data: Buffer.alloc(total), received: 0, timer };
      this.pending.set(id, item);
    }
    if (
      item.received !== start ||
      item.mode !== mode ||
      item.email !== email ||
      item.data.length !== total ||
      item.sha256 !== sha256
    ) {
      throw new DeploymentError(409, 'Chunk does not match the pending upload.');
    }
    item.received += body.copy(item.data, start);
    if (item.received < total) {
      item.timer.refresh();
      return { received: item.received, total };
    }
    clearTimeout(item.timer);
    this.pending.delete(id);
    if (createHash('sha256').update(item.data).digest('hex') !== sha256) {
      throw new DeploymentError(400, 'Deployment checksum mismatch. Start again.');
    }
    return item.data;
  }
}
