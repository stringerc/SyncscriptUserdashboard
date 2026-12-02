import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { runAgenticTurn, type AgentProvider } from './loop';

/** Mock OpenAI-compatible SSE provider. Script queues canned responses;
 *  each entry is {deltas: string[], finish: string}. */
function ssePayload(deltas: string[], finish: string) {
  const lines = deltas.map(d => `data: ${JSON.stringify({ choices: [{ delta: { content: d }, finish_reason: null }] })}\n\n`);
  lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n`);
  lines.push('data: [DONE]\n\n');
  return lines.join('');
}

let server: http.Server;
let port = 0;
let script: Array<{ deltas: string[]; finish: string }> = [];
let requests = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests++;
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const step = script.shift();
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (step) res.end(ssePayload(step.deltas, step.finish));
      else res.end(ssePayload(['fallback.'], 'stop'));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as any).port;
});

afterAll(() => server.close());

const prov = (): AgentProvider => ({
  name: 'mock', url: `http://127.0.0.1:${port}/v1/chat/completions`,
  model: 'mock-1', key: 'test', protocol: 'openai', timeoutMs: 5000,
});

const baseDeps = (emitted: string[]) => ({
  providers: [prov()],
  executeTool: async () => ({ ok: true }),
  tools: [],
  maxSteps: 2,
  maxTokens: 100,
  emitToken: (t: string) => emitted.push(t),
  emit: () => {},
});

describe('segmented continuation', () => {
  it('continues a length-truncated final answer until finish_reason stop', async () => {
    requests = 0;
    script = [
      { deltas: ['The answer begins here and gets cut'], finish: 'length' },
      { deltas: [' mid-sentence because the cap hit.'], finish: 'stop' },
    ];
    const emitted: string[] = [];
    const result = await runAgenticTurn('sys', [{ role: 'user', content: 'explain' }], baseDeps(emitted));
    expect(result.content).toContain('The answer begins here');
    expect(result.content).toContain('mid-sentence because the cap hit');
    expect(result.finishReason).toBe('stop');
    expect(requests).toBe(2);
    // Continuation segment streamed live through emitToken.
    expect(emitted.join('')).toContain('mid-sentence');
  });

  it('stops on tail-overlap stall instead of looping', async () => {
    requests = 0;
    const repeated = 'the quick brown fox jumps over the lazy dog again and again';
    script = [
      { deltas: [repeated], finish: 'length' },
      { deltas: [repeated], finish: 'length' }, // overlaps tail → stall break
      { deltas: [repeated], finish: 'length' },
      { deltas: [repeated], finish: 'length' },
      { deltas: [repeated], finish: 'length' },
    ];
    const emitted: string[] = [];
    const result = await runAgenticTurn('sys', [{ role: 'user', content: 'explain' }], baseDeps(emitted));
    // First answer + at most one non-overlapping segment; never all 5.
    expect(requests).toBeLessThanOrEqual(3);
    expect(result.content.length).toBeLessThan(48_000);
  });

  it('does not continue on a clean stop', async () => {
    requests = 0;
    script = [{ deltas: ['Short complete answer.'], finish: 'stop' }];
    const emitted: string[] = [];
    const result = await runAgenticTurn('sys', [{ role: 'user', content: 'hi' }], baseDeps(emitted));
    expect(result.finishReason).toBe('stop');
    expect(requests).toBe(1);
  });
});
