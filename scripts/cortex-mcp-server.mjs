#!/usr/bin/env node
/**
 * Cortex MCP Server (Model Context Protocol Bridge for Antigravity & Devin)
 *
 * Exposes autonomous escalation, multi-IDE peer review, and self-healing tools
 * over stdio to any MCP-compliant IDE or host client (Antigravity IDE, Cursor, Claude Desktop).
 *
 * Usage:
 *   node scripts/cortex-mcp-server.mjs
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import {
  escalateProblemToIde,
  runMultiIdeConsensusGate,
} from '../src/utils/cortex-self-heal.ts';

const server = new Server(
  {
    name: 'cortex-fleet-mcp',
    version: '1.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'cortex_self_heal',
        description:
          'Escalate an anomaly or bug to Antigravity IDE and Devin for patch synthesis, execute automated test gates, and require a 2-IDE peer-review consensus (Claude Code + DeepSeek/Llama) before deployment.',
        inputSchema: {
          type: 'object',
          properties: {
            problemDescription: {
              type: 'string',
              description: 'Clear description of the error, bug, or invariant failure',
            },
            componentPath: {
              type: 'string',
              description: 'Relative path to the affected source file (e.g. src/components/cortex/useVisualizerVoice.ts)',
            },
            primaryTarget: {
              type: 'string',
              enum: ['antigravity', 'devin', 'auto'],
              description: 'Primary diagnostician to assign (default: antigravity)',
            },
            dryRun: {
              type: 'boolean',
              description: 'If true, synthesizes patch and runs multi-IDE audit without modifying disk or committing',
            },
            autoDeploy: {
              type: 'boolean',
              description: 'Whether to deploy if consensus is approved (default: true)',
            },
            background: {
              type: 'boolean',
              description: 'If true, forks self-healing into an autonomous background task and returns immediate acknowledgment',
            },
          },
          required: ['problemDescription'],
        },
      },
      {
        name: 'get_self_heal_tasks',
        description:
          'List active and completed background self-healing autonomous tasks with full audit debriefs.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'audit_code_patch',
        description:
          'Conduct an independent multi-IDE peer review on a candidate code diff using Claude Code and DeepSeek/Llama auditors.',
        inputSchema: {
          type: 'object',
          properties: {
            problemDescription: { type: 'string', description: 'Context of the fix' },
            componentPath: { type: 'string', description: 'Affected file path' },
            unifiedDiff: { type: 'string', description: 'Unified diff string to audit' },
            summary: { type: 'string', description: 'Summary of the proposed change' },
          },
          required: ['problemDescription', 'unifiedDiff'],
        },
      },
      {
        name: 'get_self_heal_history',
        description:
          'Retrieve the audit trail of past autonomous escalations, test gates, and peer-review consensus verdicts.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Number of records to return (default: 10)' },
          },
        },
      },
      {
        name: 'get_devin_session_status',
        description:
          'Query live Cognition Devin API session status, progress, and messages.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: 'Specific Devin session ID (omit to list recent sessions)' },
          },
        },
      },
      {
        name: 'cortex_fleet_status',
        description:
          'Live fleet observability: resonance snapshot (Kuramoto R, phase dispersion, GPD tail health), host health cache, and latest LLM trace summary. Read-only — the same data the dashboard renders.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'cortex_tool_execute',
        description:
          'Execute a governed Cortex host tool (read_file, write_file, run_command, web_search, list_dir, etc.) through the same /api/cortex/tools/execute bridge the mission engine uses — policy gates, volition veto, and workspace confinement all apply. Requires the SyncScript dev server running.',
        inputSchema: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'Tool name (e.g. read_file, list_dir, system_info)' },
            args: { type: 'object', description: 'Tool arguments object' },
          },
          required: ['tool'],
        },
      },
      {
        name: 'cortex_llm_traces',
        description:
          'Tail the LLM call trace log (.cortex-runtime/llm-traces.jsonl): provider, model, tier, latency, token usage, status per call. The audit trail for every model invocation.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Number of newest records to return (default: 25, max: 200)' },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const { name, arguments: args } = request.params;

    if (name === 'cortex_self_heal') {
      const outcome = await escalateProblemToIde({
        problemDescription: String(args?.problemDescription || ''),
        componentPath: args?.componentPath ? String(args.componentPath) : undefined,
        primaryTarget: args?.primaryTarget || 'antigravity',
        dryRun: Boolean(args?.dryRun),
        autoDeploy: args?.autoDeploy !== false,
        background: Boolean(args?.background),
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: outcome.success,
                stage: outcome.stage,
                diagnostician: outcome.diagnostician,
                patchSummary: outcome.patch?.summary,
                testGatePassed: outcome.testValidation?.passed,
                consensusStatus: outcome.consensus?.status,
                averageReviewerScore: outcome.consensus?.averageScore,
                reviewers: outcome.consensus?.reviewers,
                deployed: outcome.deployed,
                commitHash: outcome.commitHash,
                voiceSummary: outcome.voiceSummary,
                markdownSummary: outcome.markdownSummary,
                backgroundTaskId: outcome.backgroundTaskId,
                durationMs: outcome.durationMs,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'get_self_heal_tasks') {
      const { listSelfHealTasks } = await import('../src/utils/cortex-self-heal.ts');
      const tasks = listSelfHealTasks();
      return {
        content: [{ type: 'text', text: JSON.stringify(tasks, null, 2) }],
      };
    }

    if (name === 'audit_code_patch') {
      const patch = {
        diagnostician: 'Manual / External Submission',
        summary: String(args?.summary || 'External diff audit'),
        affectedFiles: args?.componentPath ? [String(args.componentPath)] : ['src/'],
        unifiedDiff: String(args?.unifiedDiff || ''),
        explanation: 'Auditing diff via dual-IDE consensus gate.',
      };

      const verdict = await runMultiIdeConsensusGate(
        {
          problemDescription: String(args?.problemDescription || ''),
          componentPath: args?.componentPath ? String(args.componentPath) : undefined,
        },
        patch
      );

      return {
        content: [{ type: 'text', text: JSON.stringify(verdict, null, 2) }],
      };
    }

    if (name === 'get_self_heal_history') {
      const limit = typeof args?.limit === 'number' ? args.limit : 10;
      const historyFile = resolve(process.cwd(), '.cache/cortex_self_heal_history.json');
      let records = [];
      if (existsSync(historyFile)) {
        try {
          records = JSON.parse(readFileSync(historyFile, 'utf8'));
        } catch {}
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(records.slice(-limit), null, 2) }],
      };
    }

    if (name === 'get_devin_session_status') {
      const { getDevinSessionStatus } = await import('../src/utils/cortex-self-heal.ts');
      const sessionId = args?.sessionId ? String(args.sessionId) : undefined;
      const statusRes = await getDevinSessionStatus(sessionId);
      return {
        content: [{ type: 'text', text: JSON.stringify(statusRes, null, 2) }],
      };
    }

    if (name === 'cortex_fleet_status') {
      const stateDir = process.env.CORTEX_AGENTS_STATE_DIR || resolve(process.cwd(), '.cortex-runtime');
      const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
      const resonance = readJson(join(stateDir, 'resonance', 'latest.json'));
      const health = readJson(resolve(process.cwd(), '.cache', 'cortex-health.json'));
      const vitals = readJson(join(stateDir, 'system-vitals.json'));
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            resonance: resonance ? {
              ts: resonance.ts || resonance.timestamp,
              R: resonance.R ?? resonance.kuramotoR ?? null,
              dispersion: resonance.dispersion ?? resonance.phaseDispersion ?? null,
              spectralEntropy: resonance.spectralEntropy ?? null,
              nodes: Array.isArray(resonance.nodes) ? resonance.nodes.length : undefined,
            } : { error: 'no resonance snapshot published yet' },
            health,
            workspaceRoots: vitals?.workspaceRoots || null,
            stateDir,
          }, null, 2),
        }],
      };
    }

    if (name === 'cortex_tool_execute') {
      const base = process.env.CORTEX_API_BASE || 'http://127.0.0.1:5173';
      const res = await fetch(`${base}/api/cortex/tools/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: String(args?.tool || ''), args: args?.args || {} }),
        signal: AbortSignal.timeout(60_000),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }

    if (name === 'cortex_llm_traces') {
      const limit = Math.min(Math.max(Number(args?.limit) || 25, 1), 200);
      const file = join(process.env.CORTEX_AGENTS_STATE_DIR || resolve(process.cwd(), '.cortex-runtime'), 'llm-traces.jsonl');
      let records = [];
      try {
        records = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      } catch {}
      return { content: [{ type: 'text', text: JSON.stringify(records, null, 2) }] };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Error: ${error.message}` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[Cortex Self-Heal MCP Bridge] Running on stdio.');
}

main().catch((err) => {
  console.error('[Cortex Self-Heal MCP Bridge] Fatal initialization error:', err);
  process.exit(1);
});

