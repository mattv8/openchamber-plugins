import { createHash } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';

export async function writeChecksum(archive: string): Promise<void> {
  const checksum = createHash('sha256').update(Buffer.from(await Bun.file(archive).arrayBuffer())).digest('hex');
  await Bun.write(resolve(dirname(archive), 'SHA256SUMS'), `${checksum}  ${basename(archive)}\n`);
}
