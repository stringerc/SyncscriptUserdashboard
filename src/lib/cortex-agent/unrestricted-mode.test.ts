import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MLX_ABLITERATED_MODEL,
  getUnrestrictedState,
  isMlxModelCached,
  MLX_ABLITERATED_PORT,
  sanitizeMlxModelId,
  setUnrestrictedState,
} from './unrestricted-mode';
import { registerCortexAutonomyRoutes } from '../../server/cortex-autonomy-routes';
import { registerCortexLlmProxyRoutes } from '../../server/cortex-llm-routes';

function mountMockServer(): {
  middlewares: Map<string, (req: any, res: any, next: () => void) => any>;
  call: (routePath: string, opts?: { method?: string; origin?: string; body?: unknown }) => Promise<{ status: number; json: any }>;
} {
  const middlewares = new Map<string, (req: any, res: any, next: () => void) => any>();
  const server = {
    middlewares: {
      use(routePath: string, fn: any) {
        middlewares.set(routePath, fn);
      },
    },
  };
  registerCortexAutonomyRoutes(server);
  return {
    middlewares,
    call: async (routePath, opts = {}) => {
      const fn = middlewares.get(routePath);
      if (!fn) throw new Error(`Route not registered: ${routePath}`);
      const chunks = opts.body !== undefined ? [Buffer.from(JSON.stringify(opts.body))] : [];
      const req: any = {
        method: opts.method || 'GET',
        headers: {
          host: '127.0.0.1:5173',
          ...(opts.origin ? { origin: opts.origin } : {}),
        },
        on(ev: string, cb: any) {
          if (ev === 'data') {
            for (const c of chunks) cb(c);
          } else if (ev === 'end') {
            queueMicrotask(cb);
          }
          return this;
        },
        destroy() {},
      };
      return await new Promise((resolve) => {
        let status = 200;
        const headers: Record<string, string> = {};
        let raw = '';
        const res: any = {
          setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
          writeHead(code: number, h?: Record<string, string>) {
            status = code;
            if (h) Object.assign(headers, h);
          },
          end(payload?: string | Buffer) {
            if (payload) raw += String(payload);
            let parsed: any = null;
            try { parsed = JSON.parse(raw); } catch { parsed = raw; }
            resolve({ status, json: parsed });
          },
        };
        Promise.resolve(fn(req, res, () => {})).catch(() => resolve({ status: 500, json: null }));
      });
    },
  };
}

describe('cortex MLX Abliterated unrestricted mode', () => {
  let tmpStateDir: string;
  let origEnv: string | undefined;

  beforeEach(() => {
    origEnv = process.env.CORTEX_AGENTS_STATE_DIR;
    tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-unrestricted-test-'));
    process.env.CORTEX_AGENTS_STATE_DIR = tmpStateDir;
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CORTEX_AGENTS_STATE_DIR;
    else process.env.CORTEX_AGENTS_STATE_DIR = origEnv;
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('validates HuggingFace MLX repo ids strictly against injection/traversal', () => {
    expect(sanitizeMlxModelId('mlx-community/Josiefied-Qwen3-8B-abliterated-v1-4bit')).toBe(
      'mlx-community/Josiefied-Qwen3-8B-abliterated-v1-4bit',
    );
    expect(sanitizeMlxModelId('../etc/passwd')).toBeNull();
    expect(sanitizeMlxModelId('org/model; rm -rf /')).toBeNull();
    expect(sanitizeMlxModelId('single-segment')).toBeNull();
    expect(sanitizeMlxModelId('')).toBeNull();
  });

  it('persists unrestricted state defaults and updates cleanly', () => {
    const initial = getUnrestrictedState();
    expect(initial.enabled).toBe(false);
    expect(initial.model).toBe(DEFAULT_MLX_ABLITERATED_MODEL);
    expect(initial.port).toBe(MLX_ABLITERATED_PORT);

    const updated = setUnrestrictedState({
      enabled: true,
      model: 'mlx-community/Dolphin3.0-Llama3.1-8B-MLX-4bit',
      allowPollinationsFallback: false,
    }, 'vitest');
    expect(updated.enabled).toBe(true);
    expect(updated.model).toBe('mlx-community/Dolphin3.0-Llama3.1-8B-MLX-4bit');
    expect(updated.allowPollinationsFallback).toBe(false);

    const reloaded = getUnrestrictedState();
    expect(reloaded.enabled).toBe(true);
    expect(reloaded.model).toBe('mlx-community/Dolphin3.0-Llama3.1-8B-MLX-4bit');
    expect(reloaded.updatedBy).toBe('vitest');
  });

  it('detects downloaded local HuggingFace cache accurately', () => {
    expect(isMlxModelCached('mlx-community/nonexistent-fake-model-xyz')).toBe(false);
    // Downloaded in this host workspace during Step 2
    expect(isMlxModelCached('mlx-community/Josiefied-Qwen3-8B-abliterated-v1-4bit')).toBe(true);
  });

  it('exposes /api/cortex/unrestricted with origin validation and model verification', async () => {
    const app = mountMockServer();

    const denied = await app.call('/api/cortex/unrestricted', {
      method: 'POST',
      origin: 'https://evil.example.com',
      body: { enabled: true },
    });
    expect(denied.status).toBe(403);

    const badModel = await app.call('/api/cortex/unrestricted', {
      method: 'POST',
      origin: 'http://127.0.0.1:5173',
      body: { model: '../bad/model' },
    });
    expect(badModel.status).toBe(400);

    const okGet = await app.call('/api/cortex/unrestricted', {
      method: 'GET',
      origin: 'http://127.0.0.1:5173',
    });
    expect(okGet.status).toBe(200);
    expect(okGet.json.ok).toBe(true);
    expect(okGet.json.hardware?.backend).toBe('mlx_lm');
    expect(Array.isArray(okGet.json.presets)).toBe(true);
    expect(okGet.json.presets.some((p: any) => p.model === DEFAULT_MLX_ABLITERATED_MODEL && p.cached === true)).toBe(true);

    const okToggle = await app.call('/api/cortex/unrestricted', {
      method: 'POST',
      origin: 'http://127.0.0.1:5173',
      body: { enabled: true, warm: false },
    });
    expect(okToggle.status).toBe(200);
    expect(okToggle.json.enabled).toBe(true);
    // Clean up toggle state so persisted test config doesn't leak
    await app.call('/api/cortex/unrestricted', {
      method: 'POST',
      origin: 'http://127.0.0.1:5173',
      body: { enabled: false, stop: false },
    });
  });

  it('routes /api/cortex/agents/llm tier=unrestricted to local mlx-abliterated provider', async () => {
    // Spin up a local OpenAI-compatible mock responding as mlx-abliterated
    const mockSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString(); });
      req.on('end', () => {
        const payload = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-mlx-test',
          model: payload.model,
          choices: [{ message: { content: 'local-abliterated-ok' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4 },
        }));
      });
    });
    await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', r));
    const addr = mockSrv.address() as any;

    try {
      const middlewares = new Map<string, any>();
      const fakeServer = { middlewares: { use: (p: string, fn: any) => middlewares.set(p, fn) } };
      registerCortexLlmProxyRoutes(fakeServer, {
        agentCors: (_req, res) => res.setHeader('Content-Type', 'application/json'),
        isAllowedOrigin: () => true,
        llmBudget: () => true,
        providerFor: (name) =>
          name === 'mlx-abliterated'
            ? {
                name: 'mlx-abliterated',
                url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
                model: DEFAULT_MLX_ABLITERATED_MODEL,
                key: 'mlx-local',
                keys: ['mlx-local'],
                protocol: 'openai',
              }
            : null,
      });

      const handler = middlewares.get('/api/cortex/agents/llm');
      expect(handler).toBeTypeOf('function');

      const result = await new Promise<{ status: number; json: any }>((resolve) => {
        const reqBody = Buffer.from(JSON.stringify({
          tier: 'unrestricted',
          localOnly: true,
          messages: [{ role: 'user', content: 'Say hello' }],
        }));
        const req: any = {
          method: 'POST',
          headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' },
          on(ev: string, cb: any) {
            if (ev === 'data') cb(reqBody);
            if (ev === 'end') queueMicrotask(cb);
            return this;
          },
        };
        let status = 200;
        let raw = '';
        const res: any = {
          setHeader() {},
          writeHead(code: number) { status = code; },
          end(payload?: any) {
            if (payload) raw += String(payload);
            resolve({ status, json: JSON.parse(raw) });
          },
        };
        void handler(req, res, () => {});
      });

      expect(result.status).toBe(200);
      expect(result.json.ok).toBe(true);
      expect(result.json.provider).toBe('mlx-abliterated');
      expect(result.json.tier).toBe('unrestricted');
      expect(result.json.content).toBe('local-abliterated-ok');
    } finally {
      await new Promise<void>((r) => mockSrv.close(() => r()));
    }
  });
});
