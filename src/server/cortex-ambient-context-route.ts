/**
 * Ambient macOS context sensor — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3). Poll cache state moves with the route.
 */
import { execFile } from 'child_process';
import {
  getWorldState, formatWorldStateHeader,
  probeMemorystatusFreePct,
} from '../lib/cortex-world-state';
interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
}

export function registerCortexAmbientContextRoute(server: any, deps: Deps): void {
  const { setCortexCors } = deps;
  // ── Ambient macOS Context Sensor (/api/cortex/ambient/context) ──
  let cachedAmbientContext: any = null;
  let lastAmbientContextPoll = 0;
      server.middlewares.use('/api/cortex/ambient/context', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        if (!setCortexCors(req, res)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'Cross-origin access forbidden' }));
        }
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'GET only' })); }

        const now = Date.now();
        if (cachedAmbientContext && now - lastAmbientContextPoll < 2000) {
          return res.end(JSON.stringify(cachedAmbientContext));
        }

        if (process.platform !== 'darwin') {
          cachedAmbientContext = {
            ok: true,
            app: 'Browser',
            title: 'Cortex Workspace',
            category: 'browser',
            label: 'Web & Research Context',
            suggestions: ['web_preview', 'vault_notes'],
            timestamp: now,
          };
          lastAmbientContextPoll = now;
          return res.end(JSON.stringify(cachedAmbientContext));
        }

        const jxaScript = `
          (() => {
            try {
              const se = Application("System Events");
              const front = se.applicationProcesses.where({frontmost: true})[0];
              if (!front) return JSON.stringify({ app: "Finder", title: "" });
              const appName = front.name();
              let title = "";
              try {
                const win = front.windows[0];
                title = win ? win.name() : "";
              } catch(e) {}
              return JSON.stringify({ app: appName, title: title });
            } catch(e) {
              return JSON.stringify({ app: "Finder", title: "" });
            }
          })()
        `;

        execFile('osascript', ['-l', 'JavaScript', '-e', jxaScript], { timeout: 1500 }, (err, stdout) => {
          let parsed = { app: 'Finder', title: '' };
          try {
            parsed = JSON.parse((stdout || '').trim());
          } catch { }

          const app = parsed.app || 'Finder';
          const title = parsed.title || '';
          const lowerApp = app.toLowerCase();

          let category = 'system';
          let label = 'Host System Context';
          let suggestions = ['system_vitals'];

          if (/cursor|code|windsurf|xcode|terminal|iterm|warp/.test(lowerApp)) {
            category = 'code';
            label = 'Code & Terminal Context';
            suggestions = ['git_telemetry', 'dev_sandbox', 'typecheck_guard'];
          } else if (/zoom|meet|teams|facetime|slack|webex/.test(lowerApp)) {
            category = 'meeting';
            label = 'Active Meeting Mode';
            suggestions = ['meeting_teleprompter', 'live_transcript'];
          } else if (/chrome|safari|arc|firefox|brave|edge/.test(lowerApp)) {
            category = 'browser';
            label = 'Web & Research Context';
            suggestions = ['web_preview', 'vault_notes', 'tab_dedupe'];
          } else if (/figma|photoshop|illustrator|canva/.test(lowerApp)) {
            category = 'design';
            label = 'Design & Canvas Context';
            suggestions = ['spatial_canvas', 'asset_palette'];
          } else if (/obsidian|notion|notes|bear/.test(lowerApp)) {
            category = 'notes';
            label = 'Knowledge Graph Context';
            suggestions = ['vault_graph', 'daily_log'];
          }

          cachedAmbientContext = {
            ok: true,
            app,
            title,
            category,
            label,
            suggestions,
            timestamp: now,
          };
          lastAmbientContextPoll = now;
          res.end(JSON.stringify(cachedAmbientContext));
        });
      });

}
