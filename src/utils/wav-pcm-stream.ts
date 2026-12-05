/**
 * Streaming WAV → PCM Float32 pipeline.
 *
 * pocket-tts (and any chunked WAV endpoint) emits a standard 44-byte-ish RIFF
 * header then raw PCM frames as they are generated. Instead of buffering the
 * whole utterance, we parse the header once, then convert PCM blocks to
 * Float32 mono chunks the moment they arrive — time-to-first-audio drops from
 * full-synthesis-time to header+first-frame (~150-500ms).
 */

export interface PcmChunk {
  samples: Float32Array;
  sampleRate: number;
}

/** Async queue bridging the network pump and the gapless audio scheduler. */
export class PcmQueue {
  private chunks: PcmChunk[] = [];
  private waiters: Array<() => void> = [];
  private done = false;
  private failure: unknown = null;
  private truncatedFlag = false;

  push(chunk: PcmChunk) {
    this.chunks.push(chunk);
    this.wake();
  }

  close() {
    this.done = true;
    this.wake();
  }

  fail(err: unknown) {
    this.failure = err;
    this.done = true;
    this.wake();
  }

  /** Mark the stream as server-truncated (EOF before declared data size
   *  or pump failure after partial delivery). Consumers use this to
   *  re-synthesize the sentence whole instead of accepting a cutoff. */
  markTruncated() {
    this.truncatedFlag = true;
  }

  wasTruncated(): boolean {
    return this.truncatedFlag || this.failure != null;
  }

  private wake() {
    const pending = this.waiters.splice(0);
    for (const fn of pending) fn();
  }

  async *iterate(): AsyncGenerator<PcmChunk> {
    for (;;) {
      const chunk = this.chunks.shift();
      if (chunk) {
        yield chunk;
        continue;
      }
      if (this.failure) throw this.failure;
      if (this.done) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }
}

/** Buffered exact-length reader over a byte stream. */
class ByteReader {
  private parts: Uint8Array[] = [];
  private buffered = 0;
  private offset = 0;
  private eof = false;

  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async read(n: number): Promise<Uint8Array | null> {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      if (this.offset >= this.buffered) {
        if (this.eof) {
          if (this.parts.length === 0 && filled === 0) return null;
          break;
        }
        const { done, value } = await this.reader.read();
        if (done) {
          this.eof = true;
          continue;
        }
        if (value && value.byteLength) {
          this.parts.push(value);
          this.buffered += value.byteLength;
          this.offset = 0;
          // Compact consumed parts lazily — keep at most a few.
          if (this.parts.length > 8) {
            const merged = new Uint8Array(this.buffered - this.offset);
            let w = 0;
            for (let i = 0; i < this.parts.length; i++) {
              const p = this.parts[i];
              const start = i === 0 ? this.offset : 0;
              merged.set(p.subarray(start), w);
              w += p.byteLength - start;
            }
            this.parts = [merged];
            this.buffered = merged.byteLength;
            this.offset = 0;
          }
        }
        continue;
      }
      // Copy from current part.
      const part = this.parts[0];
      const avail = part.byteLength - this.offset;
      const take = Math.min(avail, n - filled);
      out.set(part.subarray(this.offset, this.offset + take), filled);
      this.offset += take;
      filled += take;
      if (this.offset >= part.byteLength) {
        this.parts.shift();
        this.buffered -= part.byteLength;
        this.offset = 0;
      }
    }
    if (filled === 0) return null;
    return filled === n ? out : out.subarray(0, filled);
  }
}

function u16(v: DataView, o: number) { return v.getUint16(o, true); }
function u32(v: DataView, o: number) { return v.getUint32(o, true); }

export interface WavFormat {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
}

/**
 * Parse a RIFF/WAVE header. Returns the format plus a ByteReader positioned at
 * the `data` chunk payload. Tolerates unknown extra chunks and unpatched
 * streamed sizes (reads to EOF rather than trusting declared lengths).
 */
export async function parseWavHeader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ format: WavFormat; data: ByteReader; dataSize: number }> {
  const br = new ByteReader(reader);
  const riff = await br.read(12);
  if (!riff || riff.byteLength < 12) throw new Error('not a WAV stream');
  const riffStr = String.fromCharCode(riff[0], riff[1], riff[2], riff[3]);
  const waveStr = String.fromCharCode(riff[8], riff[9], riff[10], riff[11]);
  if (riffStr !== 'RIFF' || waveStr !== 'WAVE') throw new Error('not a WAV stream');

  let format: WavFormat | null = null;
  let dataSize = 0;
  for (;;) {
    const head = await br.read(8);
    if (!head || head.byteLength < 8) throw new Error('WAV missing data chunk');
    const id = String.fromCharCode(head[0], head[1], head[2], head[3]);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const size = u32(dv, 4);
    if (id === 'fmt ') {
      const body = await br.read(Math.min(size, 40));
      if (!body || body.byteLength < 16) throw new Error('bad fmt chunk');
      const fdv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      format = {
        audioFormat: u16(fdv, 0),
        channels: u16(fdv, 2),
        sampleRate: u32(fdv, 4),
        bitsPerSample: u16(fdv, 14),
      };
      const consumed = body.byteLength;
      const remaining = size - consumed;
      if (remaining > 0) await br.read(remaining + (size & 1));
      else if (size & 1) await br.read(1);
    } else if (id === 'data') {
      if (!format) throw new Error('WAV data before fmt');
      if (format.audioFormat !== 1 && format.audioFormat !== 3) {
        throw new Error(`unsupported WAV encoding ${format.audioFormat}`);
      }
      dataSize = size;
      return { format, data: br, dataSize };
    } else {
      // Skip unknown chunk (pad to even).
      const skip = size + (size & 1);
      let left = skip;
      while (left > 0) {
        const part = await br.read(Math.min(left, 65536));
        if (!part) break;
        left -= part.byteLength;
      }
    }
  }
}

/** s16le PCM → mono Float32, honoring channel count. */
function pcmToFloat32(
  bytes: Uint8Array,
  channels: number,
  bitsPerSample: number,
  audioFormat: number,
): Float32Array {
  if (audioFormat === 3 && bitsPerSample === 32) {
    const n = Math.floor(bytes.byteLength / 4);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, n * 4);
    const frames = Math.floor(n / channels);
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += dv.getFloat32((i * channels + c) * 4, true);
      out[i] = sum / channels;
    }
    return out;
  }
  if (bitsPerSample !== 16) throw new Error(`unsupported bit depth ${bitsPerSample}`);
  const n = Math.floor(bytes.byteLength / 2);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  const frames = Math.floor(n / channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += dv.getInt16((i * channels + c) * 2, true) / 32768;
    out[i] = sum / channels;
  }
  return out;
}

// ~170ms at 24kHz mono — finer granularity than the old 341ms blocks so
// the gapless scheduler can place audio closer to arrival times and the
// first cushion flush needs less accumulated audio.
const PCM_BLOCK_BYTES = 8192;

/**
 * Pump a WAV byte stream into a PcmQueue of Float32 mono chunks.
 * Resolves when the stream ends; rejects on parse/IO errors.
 */
export async function pumpWavToPcm(
  body: ReadableStream<Uint8Array>,
  queue: PcmQueue,
  signal?: AbortSignal,
  /** Expected spoken-text length + speed — enables a plausibility check:
   *  a stream that ends far shorter than the text should take is a
   *  silent mid-word truncation even when the socket closed cleanly
   *  (the TTS engine itself stopped early — pocket-tts writes a 2GB
   *  placeholder data size so header checks can't catch it). */
  opts?: { textLen?: number; speed?: number; sampleRateHint?: number },
): Promise<void> {
  // Idle-stall watchdog: ByteReader.read() awaits the underlying stream
  // with no timeout, so a server that stops emitting bytes mid-utterance
  // (dead pocket worker, wedged tunnel) leaves the PcmQueue open forever
  // and the drain loop waiting indefinitely — the 90s speech watchdog
  // then kills the ENTIRE remaining queue. Wrap the reader so any gap
  // longer than IDLE_STALL_MS between resolved reads aborts the pump,
  // which marks the queue truncated and lets the blob fallback re-speak.
  // Healthy pocket streams deliver bytes every <1s; 20s of silence is
  // unambiguously dead.
  const IDLE_STALL_MS = 20_000;
  const rawReader = body.getReader();
  let lastByteAt = Date.now();
  const stallCtl = new AbortController();
  const stallTimer = setInterval(() => {
    if (Date.now() - lastByteAt > IDLE_STALL_MS) stallCtl.abort();
  }, 1000);
  (stallTimer as unknown as { unref?: () => void }).unref?.();
  const reader: ReadableStreamDefaultReader<Uint8Array> = {
    read: async () => {
      const r = await rawReader.read();
      lastByteAt = Date.now();
      return r;
    },
    cancel: (reason?: unknown) => rawReader.cancel(reason as never),
    closed: rawReader.closed,
    releaseLock: () => rawReader.releaseLock(),
  } as ReadableStreamDefaultReader<Uint8Array>;
  const onAbort = () => { try { reader.cancel(); } catch { } };
  signal?.addEventListener('abort', onAbort, { once: true });
  stallCtl.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const { format, data, dataSize } = await parseWavHeader(reader);
    const bytesPerFrame = format.channels * (format.bitsPerSample / 8);
    const blockFrames = Math.max(1, Math.floor(PCM_BLOCK_BYTES / bytesPerFrame));
    const blockBytes = blockFrames * bytesPerFrame;
    let payloadBytes = 0;
    let abortedMidPayload = false;
    let lastBlockRms = 0;
    let lastBlockSecs = 0;
    for (;;) {
      if (signal?.aborted) { abortedMidPayload = payloadBytes > 0; break; }
      const block = await data.read(blockBytes);
      if (!block || block.byteLength === 0) break;
      payloadBytes += block.byteLength;
      const samples = pcmToFloat32(block, format.channels, format.bitsPerSample, format.audioFormat);
      if (samples.length) {
        // RMS of the tail — a clean utterance ends in silence/fade; a
        // truncated one ends mid-phonation with energy still present.
        const tail = samples.subarray(Math.max(0, samples.length - 4800));
        let sum = 0;
        for (let i = 0; i < tail.length; i++) sum += tail[i] * tail[i];
        lastBlockRms = Math.sqrt(sum / Math.max(1, tail.length));
        lastBlockSecs = samples.length / format.sampleRate;
        queue.push({ samples, sampleRate: format.sampleRate });
      }
    }
    // Plausibility truncation check: expected bytes ≈ textLen/(15·speed)
    // seconds × ~48KB/s (24kHz s16 mono). If we got <50% of expected AND
    // the audio ends hot (not faded), the engine truncated generation.
    if (opts?.textLen && opts.textLen > 20) {
      const speed = Math.max(0.5, Math.min(2, opts.speed || 1));
      const expectedSecs = opts.textLen / (15 * speed);
      const expectedBytes = expectedSecs * (format.sampleRate * (format.bitsPerSample / 8) * format.channels);
      const gotSecs = payloadBytes / (format.sampleRate * (format.bitsPerSample / 8) * format.channels);
      if (expectedBytes > 0 && payloadBytes < expectedBytes * 0.5 && gotSecs > 0.5 && lastBlockRms > 0.015) {
        queue.markTruncated();
      }
    }
    // Abort mid-payload must mark truncation — previously it returned
    // cleanly, the queue closed unflagged, and schedulePcmQueue accepted
    // half an utterance as 'full' = the abrupt-cutoff bug through a
    // different door.
    if (abortedMidPayload) queue.markTruncated();
    // Declared-size check: streamed WAV headers sometimes carry a real
    // data length. EOF short of it means the server cut the utterance —
    // flag truncation so the consumer re-speaks the sentence whole
    // instead of accepting an abrupt mid-word stop.
    // pocket-tts writes a 2,000,000,000-byte placeholder for `data` on
    // EVERY streamed response (it can't know the length upfront) — any
    // implausibly large size is "unknown", not a target. Real sentence
    // WAVs are tens of MB at most; 1GiB is generous headroom.
    const PLAUSIBLE_MAX = 0x40000000;
    if (dataSize > 0 && dataSize < PLAUSIBLE_MAX && payloadBytes < dataSize) {
      queue.markTruncated();
    }
    queue.close();
  } catch (err) {
    queue.markTruncated();
    queue.fail(err);
    throw err;
  } finally {
    // Abort/error paths must still close the queue — otherwise consumers
    // waiting in iterate() hang forever and the drain stalls.
    clearInterval(stallTimer);
    queue.close();
    signal?.removeEventListener('abort', onAbort);
    stallCtl.signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { }
  }
}
