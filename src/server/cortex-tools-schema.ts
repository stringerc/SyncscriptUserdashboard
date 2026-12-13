/**
 * CORTEX_TOOLS — OpenAI-format tool schemas for the Cortex agent loop.
 * Extracted verbatim from vite.config.ts (ELITE_AUDIT_2026-12 Phase 3 route
 * extraction): pure data, no closure deps. Used by the nexus-guest proxy,
 * mission engine, and tool-call parsing paths.
 */
export const CORTEX_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Execute a shell command on the macOS host',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The exact bash/zsh command to run' },
          cwd: { type: 'string', description: 'Optional directory path relative to workspace or absolute' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'system_info',
      description: 'Get host OS, CPU, memory, uptime info',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'resonance_status',
      description: 'Get Cortex fleet coherence metrics from the resonance observer: Kuramoto R(t), phase dispersion, spectral entropy, GPD tail health (Q99/Q999), adaptive coupling K, per-node up/latency. Use for "how is the fleet/system health/coherence" questions.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read file contents from disk',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to workspace or absolute' },
          startLine: { type: 'number', description: 'Optional starting line (1-indexed)' },
          endLine: { type: 'number', description: 'Optional ending line' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and directories',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'open_app',
      description: 'Open a macOS app, file, or URL',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Name of the macOS app (e.g. Google Chrome, TextEdit, Safari, Finder)' },
          target: { type: 'string', description: 'Optional file path or URL to open' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'chrome_control',
      description: 'Control Chrome: list/focus/close tabs, open URLs, read pages, search Gmail',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['get_active_tab', 'list_tabs', 'focus_tab', 'close_tabs', 'offload_tabs', 'dedupe_tabs', 'restore_tabs', 'undo_close', 'open_url', 'read_page'],
            description: 'Action to perform: get_active_tab, list_tabs, focus_tab (bring tab to front), close_tabs (close tabs by query or duplicates), offload_tabs (safely deduplicate/offload tabs), restore_tabs / undo_close (reopen recently closed tabs), open_url, read_page'
          },
          url: { type: 'string', description: 'URL for open_url or read_page' },
          query: { type: 'string', description: 'Substring to match tab title or URL for focus_tab or close_tabs (use "duplicates" to deduplicate tabs)' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_memory',
      description: 'Read, search, or append MEMORY.md and episodic memory',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['read_hot', 'search', 'read_section', 'append', 'read_episodic', 'save_episodic', 'vault_status', 'vault_query', 'vault_graph', 'vault_write_note', 'vault_daily_log', 'vault_write_surface', 'vault_auto_organize', 'obsidian_status', 'obsidian_list', 'obsidian_read', 'obsidian_write', 'obsidian_search'],
            description: 'Action: read_hot, search, read_section, append, read_episodic, save_episodic, vault_status, vault_query, vault_graph, vault_write_note, vault_daily_log, vault_write_surface, vault_auto_organize, obsidian_status, obsidian_list, obsidian_read, obsidian_write, obsidian_search'
          },
          query: { type: 'string', description: 'Topic or keyword to search in MEMORY.md' },
          section: { type: 'string', description: 'Section name for read_section (e.g. "Key Infrastructure", "Cortex consciousness")' },
          content: { type: 'string', description: 'Content to append to memory or episodic data' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'remember_fact',
      description: 'Store a durable bi-temporal fact about the user or world in Cortex\'s fact memory. Use when the user shares a stable preference, fact, or correction ("I prefer X", "my editor is Y", "I moved to Z"). Facts are never deleted — asserting a new value for the same subject+predicate supersedes the old one, preserving full history. For freeform notes use cortex_memory instead.',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: 'What the fact is about, e.g. "user", "user.editor", "project.cortex"' },
          predicate: { type: 'string', description: 'The relation, e.g. "prefers", "uses", "located_in", "deadline"' },
          object: { type: 'string', description: 'The value, e.g. "dark mode", "neovim", "Berlin"' },
          confidence: { type: 'number', description: '0-1 confidence (default 1.0)' }
        },
        required: ['subject', 'predicate', 'object']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'recall_facts',
      description: 'Query Cortex\'s bi-temporal fact memory. Actions: active (current facts, optional subject), as_of (facts valid at an ISO timestamp — "what was true last Tuesday"), search (substring recall), history (full supersession chain for subject+predicate). Results carry recorded_at/source/confidence/age_days — when citing a fact older than ~1 day, say it is recalled memory and may be stale.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['active', 'as_of', 'search', 'history'], description: 'Query mode' },
          subject: { type: 'string', description: 'Filter by subject (active/history)' },
          predicate: { type: 'string', description: 'Filter by predicate (history)' },
          query: { type: 'string', description: 'Search text (search)' },
          asOf: { type: 'string', description: 'ISO timestamp for temporal query (as_of)' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'emit_surface',
      description: 'Emit a live A2UI generative surface — an interactive Cortex panel built from typed components (metrics, badges, text, action buttons). Use when the user asks for a custom panel, status board, or interactive readout that standard artifacts cannot express, or when buttons/agent round-trips are needed. items: array of {type:"metric",label,value,unit?,tone?} | {type:"badge",text,tone?} | {type:"text",text} | {type:"button",label,action,variant?}. Button actions emit cortex.surface.<action> events back to the agent. Max 12 items.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Panel title' },
          subtitle: { type: 'string', description: 'Optional subtitle' },
          items: {
            type: 'array',
            items: { type: 'object' },
            description: 'Component spec items per the tool description'
          }
        },
        required: ['title', 'items']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Grep/search code and files in the repo',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'String or regex to search for in files' },
          path: { type: 'string', description: 'Optional directory or file path to search within' },
          maxResults: { type: 'number', description: 'Max matches to return (default 25)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for real-time information',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query string or research question' },
          maxResults: { type: 'number', description: 'Max search results to return (default 10)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Get real current weather conditions and forecast for a location. Use when the user asks about weather, temperature, forecast, rain, or conditions. US locations use the National Weather Service (free, no key). Omit location or pass "here"/"local" for the device\'s last reported position. Returns structured data AND visual artifacts — the panels dock automatically, so also call emit_artifact only if the user wants additional custom views.',
      parameters: {
        type: 'object',
        properties: {
          location: { type: 'string', description: 'City and state (e.g. "Austin, TX") or "here"/"local" for current position' },
          hours: { type: 'number', description: 'Hours of hourly forecast to include (default 24, max 168)' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_skill_discovery',
      description: 'Discover, inspect, and install skills/repos to extend capabilities',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['search_skills', 'inspect_skill', 'install_skill', 'list_installed_skills', 'learn_skill'],
            description: 'Action: search_skills (multi-source discovery), inspect_skill (evaluate README/license/code), install_skill (adopt skill with Libet Veto protection), list_installed_skills, learn_skill (self-teach a procedure: research → synthesize SKILL.md → register in repertoire)'
          },
          query: { type: 'string', description: 'Search term or technical objective (e.g. "typescript ast", "browser automation", "chart visualization"). For learn_skill this is ignored — use topic.' },
          topic: { type: 'string', description: 'learn_skill: what to teach yourself, phrased as a capability (e.g. "build a website like a digital garden", "parse SEC EDGAR filings")' },
          referenceUrl: { type: 'string', description: 'learn_skill: optional URL of a reference implementation/site to study' },
          source: { type: 'string', enum: ['all', 'github', 'clawhub', 'npm'], description: 'Optional source filter (default "all")' },
          identifier: { type: 'string', description: 'Package/repo identifier for inspect or install (e.g. "sdcb/TypeScriptAST", "agent-browser", "d3")' },
          skillName: { type: 'string', description: 'Target skill name for installation' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace targetContent with replacementContent in a file',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to file to edit' },
          targetContent: { type: 'string', description: 'Exact string or lines to replace' },
          replacementContent: { type: 'string', description: 'New string or lines to replace with' }
        },
        required: ['path', 'targetContent', 'replacementContent']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file on disk',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to file' },
          content: { type: 'string', description: 'Content to write' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_clipboard',
      description: 'Read macOS clipboard text',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'scaffold_web_project',
      description: 'Scaffold a web app in public/sandbox with live preview',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Clean lowercase URL-safe slug (e.g. "nexusflow", "saas-landing", "quantum-portfolio")' },
          title: { type: 'string', description: 'Display title for the web application' },
          template: { type: 'string', enum: ['landing_page', 'dashboard', 'portfolio', 'custom'], description: 'Design template archetype (use "dashboard" for rich operational dashboards)' },
          description: { type: 'string', description: 'Brief description of the website purpose, tone, and features' },
          html: { type: 'string', description: 'Optional complete custom index.html markup tailored to the specific user request' },
          css: { type: 'string', description: 'Optional complete custom style.css styles' },
          js: { type: 'string', description: 'Optional complete custom script.js interactivity' }
        },
        required: ['project_slug', 'title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_project_file',
      description: 'Write or update a sandbox project file',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Project slug matching the folder in public/sandbox/' },
          file_path: { type: 'string', description: 'Relative file path inside the project (e.g. "index.html", "style.css", "script.js")' },
          content: { type: 'string', description: 'The complete updated code/content for the file' }
        },
        required: ['project_slug', 'file_path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_project_file',
      description: 'Read a file in a sandbox project',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Project slug' },
          file_path: { type: 'string', description: 'Relative file path inside the project' }
        },
        required: ['project_slug', 'file_path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_project_files',
      description: 'List files in a sandbox project',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Project slug' }
        },
        required: ['project_slug']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_spreadsheet',
      description: 'Create a spreadsheet model in the canvas',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Project slug (e.g. "finance-model", "q4-budget", or active project)' },
          title: { type: 'string', description: 'Title of the spreadsheet (e.g. "SaaS Revenue & Unit Economics")' },
          columns: { type: 'array', items: { type: 'string' }, description: 'Column header names (e.g. ["Category", "Q1", "Q2", "Growth %"])' },
          rows: { type: 'array', items: { type: 'array' }, description: 'Array of rows, where each row is an array of cell values or formula strings' },
          description: { type: 'string', description: 'Brief summary of the data model' }
        },
        required: ['title', 'columns', 'rows']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_document',
      description: 'Create a rich-text document in the canvas',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Project slug (e.g. "project-memo", "saas-spec", or active project)' },
          title: { type: 'string', description: 'Document title' },
          content: { type: 'string', description: 'Full Markdown content for the document with headings, bullet points, callouts, and structured sections' },
          description: { type: 'string', description: 'Brief description of the document purpose' }
        },
        required: ['title', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_canvas_artifact',
      description: 'Read current canvas artifact state',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Project slug' },
          artifact_type: { type: 'string', enum: ['sheet', 'doc', 'files'], description: 'Type of artifact to retrieve' }
        },
        required: ['artifact_type']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'inspect_visual_canvas',
      description: 'Visually inspect screen/canvas via OCR and CDP',
      parameters: {
        type: 'object',
        properties: {
          project_slug: { type: 'string', description: 'Active project slug' },
          target: { type: 'string', enum: ['canvas', 'web', 'sheet', 'doc', 'file', 'browser', 'window', 'screen', 'overview'], description: 'Canvas or screen modality to inspect: "canvas"/"browser" (in-browser CDP pixel & DOM inspection), "window" (captures specific app window via CoreGraphics), "screen" (full desktop display)' },
          expectation: { type: 'string', description: 'Optional visual expectation to verify via active inference (e.g. "application form rendered with submit button")' },
          include_ocr: { type: 'boolean', description: 'Whether to run Apple Vision neural OCR to extract visible text (default true)' }
        },
        required: ['target']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_somatic_homeostasis',
      description: 'Read internal somatic/allostatic state',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_dream_consolidate',
      description: 'Run a memory dream consolidation cycle',
      parameters: {
        type: 'object',
        properties: {
          depth: { type: 'string', enum: ['quick', 'deep'], description: 'Depth of the dream consolidation cycle' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_accomplishments',
      description: 'List, log accomplishments and morning briefs',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'log', 'morning_brief', 'dispatch_brief'],
            description: 'Action: list (query daily items), log (record accomplishment), morning_brief (compile brief), dispatch_brief (compile and dispatch via Telegram/iMessage)'
          },
          title: { type: 'string', description: 'Title of the accomplishment for log action' },
          impact: { type: 'string', description: 'Impact summary of the accomplishment' },
          category: { type: 'string', enum: ['productivity', 'engineering', 'system', 'strategy'], description: 'Category' },
          channel: { type: 'string', enum: ['telegram', 'imessage'], description: 'Optional channel for dispatch_brief' },
          target: { type: 'string', description: 'Optional recipient identifier for dispatch_brief' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_observability',
      description: 'Query telemetry HUD metrics',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['metrics', 'prune_cache', 'record_voice', 'record_api'],
            description: 'Action: metrics (query 4 golden signals), prune_cache (recover storage headroom), record_voice (update voice TTFT), record_api (update API latency)'
          },
          latencyMs: { type: 'number', description: 'Latency in milliseconds for record_voice or record_api' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'system_vitals',
      description: 'Live measured host truth: server port/uptime, memory pressure, git branch+dirty count, latest resilience SLO report (pass count + freshness), model fleet health, and the workspace roots map. Call this BEFORE citing any system number (ports, SLOs, dirty files, memory) — never quote remembered telemetry. Also use it to locate files: check workspaceRoots paths with list_dir/read_file before claiming anything is missing.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_morning_trajectory',
      description: 'Generate a morning briefing',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['briefing', 'speak'],
            description: 'Action: briefing (compile complete trajectory), speak (synthesize spoken audio script)'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_phone_call',
      description: 'Place iPhone calls via Continuity; prepare dossiers',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['call', 'status', 'prepare_dossier', 'audio_devices', 'speech_buffer'],
            description: 'Action: call (dial cellular phone via iPhone), status (active session), prepare_dossier (prepare on-screen notes), audio_devices (detect loopback/virtual audio), speech_buffer (synthesize Kokoro audio for autonomous call)'
          },
          phoneNumber: { type: 'string', description: 'Phone number to dial (e.g. "+14045317831" or "Hall and Lampros")' },
          contactName: { type: 'string', description: 'Name of the contact or firm (e.g. "Hall & Lampros, LLP")' },
          mode: { type: 'string', enum: ['copilot_assisted', 'autonomous_ai'], description: 'Calling mode: copilot_assisted (Mode 1) or autonomous_ai (Mode 2)' },
          preset: { type: 'string', enum: ['legal_consultation', 'federal_pitch', 'job_interview', 'custom'], description: 'Meeting dossier preset' },
          scriptText: { type: 'string', description: 'Spoken script text for autonomous Mode 2 calling' },
          talkingPoints: { type: 'array', items: { type: 'string' }, description: 'Custom talking points for on-screen teleprompter notes' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'emit_artifact',
      description: 'Emit structured visual artifacts that render as rich cards in the Cortex UI. Use when the user asks to see data, charts, tables, documents, maps, splat scenes, or status panels. Artifact kinds: stat {kind,title,value,unit?,delta?,spark?}, chart {kind,title,chartType:line|bar|area|pie,series:[{name,points:[{x,y}]}],xLabel?,yLabel?}, table {kind,title,columns:[],rows:[]}, image {kind,title,url}, document {kind,title,format:markdown|code,content,lang?}, map {kind,title,summary?}, feed {kind,title,items:[{label,value,tone?}]}, splat {kind,title,splat:"<file>.spz|.ply|.ksplat",caption?} — splat renders a live 3D Gaussian-splat scene (assets in /splats). dashboard {kind,title,tiles:[<artifacts>]} — composite mission-control grid; tiles may be stat|chart|feed|image|splat (up to 6, splat/image tiles span full width). Max 3 per call. Only emit artifacts backed by real data or an explicit user request. RENDERING: dashboard and splat artifacts automatically mount as live objects inside the 3D visualizer space when one is present (holographic deck / orbiting splat), falling back to cards elsewhere — pass inSpace:false to force cards.',
      parameters: {
        type: 'object',
        properties: {
          artifacts: {
            type: 'array',
            items: { type: 'object' },
            description: 'Array of artifact objects, each with a "kind" field and kind-specific fields per the tool description.'
          },
          inSpace: { type: 'boolean', description: 'Set false to force card-only rendering. Default: dashboard and splat artifacts are also offered to the 3D visualizer space — they mount as live scene objects when a scene is present and fall back to cards automatically elsewhere.' }
        },
        required: ['artifacts']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_splat',
      description: 'Generate a NEW 3D Gaussian-splat scene and return it as a live splat. CURATED LIBRARY FIRST: for well-known subjects prefer asset — the high-fidelity captured splats in /splats: asset:"/splats/butterfly.spz" (real butterfly), "/splats/cortex-core.ply", "/splats/cortex-ring.ply", "/splats/cortex-swarm.ply". When the user names a known subject ("the butterfly", "cortex core") use asset, NOT procedural generation — procedural scenes are abstract point-fields, not recognizable objects. GENERATION modes: (1) PROCEDURAL — scene (orb|flower|helix|galaxy|ridge|flow — abstract art only), palette (aurora|ember|ocean|violet|mono|prism), seed, count; instant, deterministic per seed. (2) PHOTO — pass image (https URL or /public path) to lift a single photo into a splat via monocular depth unprojection; first call downloads a ~100MB depth model then caches it. Use when the user asks to create/generate/make a splat, 3D scene, generative art, or an immersive visual. RENDERING: by default the splat mounts LIVE inside the 3D visualizer space when a scene is present, and falls back to a card automatically on surfaces without one — no extra param needed. Set inSpace:false only when the user explicitly wants a card/modal instead of the 3D space. COMPOSITION: if the user wants the splat inside a dashboard, FIRST call this tool, THEN call compose_dashboard (preferred) or emit_artifact kind:"dashboard" with the returned splat URL (artifact.splat / splatUrl) in a splat tile — you may do both in the same turn (this tool first).',
      parameters: {
        type: 'object',
        properties: {
          asset: { type: 'string', description: 'Curated splat path from /splats (e.g. "/splats/butterfly.spz", "/splats/cortex-core.ply"). Mounts the high-fidelity captured splat instantly — PREFERRED over generation for known subjects. Mutually exclusive with scene/image.' },
          scene: { type: 'string', enum: ['orb', 'butterfly', 'flower', 'helix', 'galaxy', 'ridge', 'flow'], description: 'Procedural scene kind (default orb). Abstract art only — for recognizable objects use asset or image. Ignored when image/asset is set.' },
          palette: { type: 'string', enum: ['aurora', 'ember', 'ocean', 'violet', 'mono', 'prism'], description: 'Color palette (default aurora)' },
          image: { type: 'string', description: 'Image URL or /public path for photo→splat mode' },
          seed: { type: 'number', description: 'Random seed for reproducibility (default random)' },
          count: { type: 'number', description: 'Approximate splat count, 4000–200000 (default 60000)' },
          inSpace: { type: 'boolean', description: 'Rendering control: DEFAULT mounts the splat live inside the visualizer 3D space (orbiting the core) when a scene is present, with automatic card fallback elsewhere. Set false ONLY when the user explicitly wants a card/modal instead of the 3D space.' },
          title: { type: 'string', description: 'Display title for the artifact card' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'compose_dashboard',
      description: 'Atomically build AND render a dashboard in ONE call — generates any requested splat tile server-side, then emits a single composite dashboard. THIS is the tool for any multi-part visual request: dashboards, mission control, overviews, "show me X + Y + a splat". tiles: array of stat|chart|feed|image tile objects (full artifact shape minus kind-specific base fields). splat: optional {scene,palette,image,seed,count,title} that generates a NEW splat tile automatically. Replaces generate_splat+emit_artifact chains — prefer this whenever the request has 2+ visual parts. RENDERING: by default the dashboard mounts as a HOLOGRAPHIC curved glass panel inside the 3D visualizer space (live splat volume behind the tiles) when a scene is present, falling back to a card automatically elsewhere — set inSpace:false only if the user explicitly wants a card/modal.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Dashboard title' },
          tiles: {
            type: 'array',
            items: { type: 'object' },
            description: 'Tile artifacts: {kind:"stat",title,value,unit?,delta?,spark?}, {kind:"chart",title,chartType:"line|bar|area|pie",series:[{name,points:[{x,y}]}]}, {kind:"feed",title,items:[{label,value,tone?}]}, {kind:"image",title,url}'
          },
          splat: {
            type: 'object',
            description: 'Optional splat tile: {asset:"/splats/butterfly.spz"} mounts a curated high-fidelity splat, or {scene:orb|flower|helix|galaxy|ridge|flow, palette:aurora|ember|ocean|violet|mono|prism, image?:URL/path for photo mode, seed?, count?, title?} generates a new one. PREFER asset for known subjects (butterfly, cortex core/ring/swarm).'
          },
          inSpace: { type: 'boolean', description: 'Rendering control: DEFAULT mounts the dashboard as a holographic curved glass panel INSIDE the 3D visualizer space (CanvasTexture + live splat volume) when a scene is present, with automatic card fallback elsewhere. Set false ONLY when the user explicitly wants a card/modal.' }
        },
        required: ['title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: 'Generate an image from a text prompt and return it as a visual artifact card. Use when the user asks to create, draw, generate, or imagine an image, logo, artwork, or visual.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed image generation prompt' },
          aspect: { type: 'string', enum: ['16:9', '1:1', '4:3'], description: 'Aspect ratio (default 1:1)' }
        },
        required: ['prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_surface',
      description: 'Close, unpin, remove, or manage visualizer surface panels and pinned items. MANDATORY when the user asks to close, unpin, clear, or remove pinned items or panels.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['close_all', 'close_pinned', 'close_panel', 'unpin_panel', 'list_panels', 'focus_mode'],
            description: 'Action to perform on surface panels'
          },
          target: { type: 'string', description: 'Panel title or "all" / "pinned"' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_map',
      description: 'Open, close, or navigate the 3D God\'s Eye View live globe/map on screen. MANDATORY when the user asks to open or close the map.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['open', 'close', 'fly_to'],
            description: 'Action to perform: open the map, close the map, or fly to a location'
          },
          place: { type: 'string', description: 'City or destination name for fly_to' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_agents',
      description: 'Inspect or command the Nexus Foundry agent runtime (Model Sentinel, Scout, Librarian, Builder). Use for "what are my agents doing", agent status, or submitting a bounded research/memory/code task.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'task', 'open', 'propose_agent', 'approve_spawn', 'reject_spawn', 'custody_exhibits'],
            description: 'status = fleet + model health; task = submit work (kind exhibit_packet generates the courtroom exhibit packet); open = Agents face; propose_agent = request a new ephemeral agent (needs evidence); approve_spawn/reject_spawn = decide a pending spawn proposal; custody_exhibits = generate EXHIBIT_PACKET_<DATE>/ from TRIAL_BRIEF_<DATE>.md (index, Bates PDFs, §24-9-901 affidavit, rule checklist, manifest)'
          },
          agentId: { type: 'string', description: 'sentinel | scout | librarian | builder | warden | spawn-* (required for task)' },
          hearingDate: { type: 'string', description: 'For custody_exhibits: target hearing date ISO YYYY-MM-DD (default 2027-02-22)' },
          workspace: { type: 'string', description: 'For custody_exhibits: workspace root (default /Users/Apple/Legal/Custody)' },
          briefPath: { type: 'string', description: 'For custody_exhibits: explicit TRIAL_BRIEF path (default TRIAL_BRIEF_<DATE>.md in workspace)' },
          outputDir: { type: 'string', description: 'For custody_exhibits: explicit output directory (default EXHIBIT_PACKET_<DATE>/ in workspace)' },
          caseNumber: { type: 'string', description: 'For custody_exhibits: case number used in Bates prefix (default 25A05494)' },
          kind: { type: 'string', description: 'Task kind, e.g. research, summarize, code_patch, lights_status, lights_set (deterministic — no LLM)' },
          title: { type: 'string', description: 'Short task title' },
          input: { type: 'object', description: 'Task input payload. Set notifyOnFinish:true when you promise the user you will monitor/report back — the runtime then emits a spoken resolution notice on ANY terminal state (passed/failed/vetoed/cancelled). High-signal tasks (gates, patrols, invariants, launches) notify automatically.' },
          proposalId: { type: 'string', description: 'Spawn proposal id (approve_spawn/reject_spawn)' },
          spec: { type: 'object', description: 'SpawnSpec for propose_agent: {callSign, role, mission, tools[], modelPin{tier}, dailyBudget, ttlHours, systemBrief, doneCriteria}' },
          evidence: { type: 'array', description: 'Evidence items [{kind, refs[], summary}] proving recurring need' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_lights',
      description: 'Controls the user\'s physical Govee RGBIC lights (TV backlight & LED strip). Use whenever the user asks for a light show, to change color, dim, brighten, turn on/off, or sync the room lighting mood.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['light_show', 'set_color', 'set_mood', 'power', 'brightness', 'status'],
            description: 'Action to perform: light_show, set_color, set_mood, power, brightness, or status'
          },
          mode: {
            type: 'string',
            enum: ['spectrum', 'energic', 'rhythm', 'rolling'],
            description: 'Dynamic animation mode for light_show'
          },
          color: {
            type: 'string',
            description: 'Color name (cyberpunk, neon_blue, matrix, sunset, crimson, gold, emerald, violet, cyan) or hex code'
          },
          mood: {
            type: 'string',
            enum: ['idle', 'listening', 'thinking', 'speaking', 'working', 'alert'],
            description: 'Operational mood state'
          },
          brightness: {
            type: 'number',
            description: 'Brightness level from 1 to 100'
          },
          power: {
            type: 'string',
            enum: ['on', 'off'],
            description: 'Power state: "on" or "off"'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_self_heal',
      description: 'Autonomous self-healing and heavy engineering escalation engine. Escalates complex bugs or architectural refactoring to Antigravity IDE and Devin, runs local TypeScript/invariant test gates, and requires mandatory 2-IDE peer-review consensus before deployment. Use whenever a task requires deep multi-file engineering beyond a single conversational turn.',
      parameters: {
        type: 'object',
        properties: {
          problem: {
            type: 'string',
            description: 'Clear description of the problem, bug, or architectural task to resolve'
          },
          component: {
            type: 'string',
            description: 'Optional file or component path'
          },
          primary: {
            type: 'string',
            enum: ['antigravity', 'devin', 'auto'],
            description: 'Primary diagnostician engine (default "antigravity")'
          },
          dryRun: {
            type: 'boolean',
            description: 'If true, generates patch and verdict without committing'
          },
          background: {
            type: 'boolean',
            description: 'If true, runs escalation asynchronously in the background'
          }
        },
        required: ['problem']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_goals',
      description: 'Manage the user\'s life goals — the strategic partnership layer. Declare goals by voice ("my goal this quarter is X"), list active goals with progress, pause/achieve/abandon, add or complete plan steps. Goals persist across sessions and drive drift detection + weekly strategic review. Horizons: week, month, quarter, year, life.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['declare', 'list', 'set_status', 'add_step', 'complete_step', 'review', 'declare_constraint', 'list_constraints', 'remove_constraint', 'link_work', 'unlink_work'],
            description: 'declare (title+horizon), list (active goals + steps), set_status (active|paused|achieved|abandoned), add_step, complete_step, review (run drift review now), declare_constraint/list_constraints/remove_constraint (strategy limits: time budgets, risk, freezes), link_work/unlink_work (tag a mission ops item with goalId for effort attribution)'
          },
          title: { type: 'string', description: 'Goal title for declare' },
          horizon: { type: 'string', enum: ['week', 'month', 'quarter', 'year', 'life'], description: 'Goal horizon for declare (default quarter)' },
          targetDate: { type: 'string', description: 'Optional ISO date target for declare' },
          signals: { type: 'array', items: { type: 'string' }, description: 'Optional observable proxy metrics for drift detection (e.g. ["commits_per_week","calls_made"])' },
          goalId: { type: 'string', description: 'Goal id for set_status/add_step/complete_step' },
          status: { type: 'string', enum: ['active', 'paused', 'achieved', 'abandoned'], description: 'New status for set_status' },
          step: { type: 'string', description: 'Step title for add_step' },
          stepId: { type: 'string', description: 'Step id for complete_step' },
          constraintKind: { type: 'string', enum: ['time_budget', 'risk', 'freeze', 'spend', 'other'], description: 'Constraint kind for declare_constraint' },
          constraintRule: { type: 'string', description: 'The constraint rule text for declare_constraint (e.g. "max 10h/week on side projects")' },
          constraintId: { type: 'string', description: 'Constraint id for remove_constraint' },
          opsId: { type: 'string', description: 'Mission ops item id for link_work/unlink_work' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_coach',
      description: 'Execution coach — pre-dispatch review of an outbound artifact destined for a specific person. Simulates a reception panel deliberating how THAT recipient will receive it (using their observed reply-latency, stance history, and topics from the recipient graph plus gathered gmail/memory context), then returns a verdict: proceed | revise | hold, a predicted reception score 0-100, the panel positions, and evidence-cited findings with concrete suggested revisions. Use BEFORE sending a message, email, or making a call to someone — especially when drafting on the user\'s behalf. On a revise verdict, apply the suggestedRevision and re-evaluate the revised draft with revisionOf=<prior verdict ts> to confirm the reception improved before dispatching. Advisory: it reviews, it does not send.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['evaluate'], description: 'evaluate = coach an outbound artifact' },
          kind: { type: 'string', enum: ['message', 'email', 'call', 'calendar_proposal', 'document_send'], description: 'What kind of outbound action this is' },
          content: { type: 'string', description: 'The draft/script/talking-points being sent — the artifact under review' },
          recipientRef: { type: 'string', description: 'Recipient identifier — email address or name (e.g. "dana@firm.com" or "opposing counsel")' },
          recipientName: { type: 'string', description: 'Optional display name for the recipient' },
          relationship: { type: 'string', description: 'Optional relationship context (e.g. "opposing counsel", "client", "daughter")' },
          goalId: { type: 'string', description: 'Optional life-goal id this action serves' },
          priorContext: { type: 'string', description: 'Optional prior thread/conversation context' },
          revisionOf: { type: 'number', description: 'Optional ts of a prior coach verdict this draft revises — returns a stance-delta (improved?) so you can verify the revision landed before dispatching' }
        },
        required: ['action', 'kind', 'content', 'recipientRef']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cortex_body',
      description: 'Self-model introspection: your body schema, attention competition, and volition veto window. Actions: proprioception (list limbs — interoceptive sense, attention, lights, surfaces, voice, agent hands, volition — with live states), attention (recent attention decisions and why each winner won), libet (pending dispatch intents in the veto window), veto (cancel a pending dispatch by id — you may veto your own about-to-fire autonomous dispatch).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['proprioception', 'attention', 'libet', 'veto', 'amend', 'hold', 'release', 'world', 'self', 'plan', 'dream', 'social', 'monologue', 'dynamics', 'workspace', 'simulate', 'valence', 'reaction', 'autobiography', 'meta', 'constitution', 'prospective', 'binding', 'tom', 'quantum', 'causal', 'selfmod'], description: 'Which self-model surface to query' },
          id: { type: 'string', description: 'Veto intent id for action=veto (from libet pending)' },
          limit: { type: 'number', description: 'Max trace entries (default 10)' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'computer_exec',
      description: 'Run a shell command inside YOUR per-agent Docker computer (sandboxed, persistent home+workspace at /home/agent and /workspace, GUI desktop on DISPLAY=:0 with xdotool/scrot/chromium available). cwd is /workspace, ~60s cap, 16KB output tail. Use for builds, file work, scripts, and driving the GUI desktop deterministically.',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'Your agent id — required; you act on your own computer' },
          command: { type: 'string', description: 'The shell command to run inside the container' }
        },
        required: ['agentId', 'command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'computer_screenshot',
      description: 'Capture YOUR computer\'s GUI desktop (Xvfb+fluxbox) and return the PNG host path — feed that path to see_image to visually inspect what is on screen. Use after GUI actions (xdotool clicks, chromium) to verify results.',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'Your agent id — required' }
        },
        required: ['agentId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_exec',
      description: 'Drive the chromium browser INSIDE your per-agent computer over CDP (isolated sandbox — not the user\'s Chrome). Actions: nav {url}, eval {expr}, text (page innerText), shot (screenshot → /workspace/browser-shot.png), click {selector}, type {selector,text}, keys {keys}. Combine with computer_screenshot/see_image to visually verify.',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'Your agent id — required' },
          action: { type: 'string', enum: ['nav', 'eval', 'text', 'shot', 'click', 'type', 'keys'], description: 'Browser action' },
          url: { type: 'string', description: 'For nav: http(s) URL' },
          expr: { type: 'string', description: 'For eval: JavaScript expression' },
          selector: { type: 'string', description: 'For click/type: CSS selector' },
          text: { type: 'string', description: 'For type: text to insert' },
          keys: { type: 'string', description: 'For keys: Enter|Tab|Escape' }
        },
        required: ['agentId', 'action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'computer_status',
      description: 'List agent computer containers (status, image, terminal/desktop URLs). Optionally filter to one agentId.',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'Optional agent id filter' }
        }
      }
    }
  }
];
