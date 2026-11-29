/** Thrown by {@link writeAll} when a write accepts no bytes, so the loop cannot make progress. */
export class WriteStalledError extends Error {
  constructor(
    readonly offset: number,
    readonly total: number,
  ) {
    super(`write made no progress at byte ${offset} of ${total}`)
    this.name = "WriteStalledError"
  }
}

/**
 * Write every byte of `bytes` through `write`, looping over short writes. A write that accepts
 * zero or fewer bytes would loop forever, so it throws {@link WriteStalledError}.
 */
export function writeAll(write: (bytes: Uint8Array, offset: number, length: number) => number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.length; ) {
    const n = write(bytes, done, bytes.length - done)
    if (!(n > 0)) throw new WriteStalledError(done, bytes.length)
    done += n
  }
}
