import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getActiveWiringDigest,
  hydrateRuntimeWiring,
  inspectRuntimeWiring,
  isAllowedRuntimeKey,
  kickstartLaunchAgent,
  loadRuntimeConfig,
  setRuntimeWiring,
  unsetRuntimeWiring,
  validateRuntimeValue,
} from '../cortex-agent/runtime-wiring';
import {
  AUTONOMOUS_SERVICE_WIRING_SKILL,
  ensureBuiltinOperationalSkills,
  learnedSkillDigest,
  matchLearnedSkill,
} from '../cortex-agent/learned-skills';
import { turnLikelyNeedsTools, turnRequiresLiveToolVerification } from '../cortex-agent/loop';
import { blastLane, TIER2_RE } from '../cortex-agents/blast-lane';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('runtime-wiring secret-safe operational wiring layer', () => {
  it('enforces secret-key exclusions and non-secret allowlist + value validation', () => {
    for (const blocked of [
      'STRIPE_SECRET_KEY',
      'R2_SECRET_ACCESS_KEY',
      'HERMES_SERVICE_TOKEN',
      'OPENAI_API_KEY',
      'DATABASE_URL',
      'GITHUB_AUTH_CREDENTIAL',
      'ADMIN_PASSWORD',
    ]) {
      expect(isAllowedRuntimeKey(blocked)).toBe(false);
    }

    for (const allowed of [
      'HERMES_EXECUTOR_URL',
      'HERMES_BASE_URL_TARGET',
      'HERMES_LOCAL_PORT',
      'CORTEX_LORA_SERVE_URL',
      'OLLAMA_ADAPTED_MODEL',
      'CORTEX_CUSTOM_MODE',
    ]) {
      expect(isAllowedRuntimeKey(allowed)).toBe(true);
    }

    expect(validateRuntimeValue('HERMES_EXECUTOR_URL', 'http://127.0.0.1:18880')).toEqual({
      ok: true,
      value: 'http://127.0.0.1:18880',
    });
    expect(validateRuntimeValue('HERMES_EXECUTOR_URL', 'not-a-url').ok).toBe(false);
    expect(validateRuntimeValue('HERMES_EXECUTOR_URL', 'http://127.0.0.1:18880\nBAD=1').ok).toBe(false);
    expect(validateRuntimeValue('HERMES_LOCAL_PORT', '18880')).toEqual({ ok: true, value: '18880' });
    expect(validateRuntimeValue('HERMES_LOCAL_PORT', '70000').ok).toBe(false);
  });

  it('persists non-secret bindings, hydrates process.env, and cleanly unsets without touching secrets', () => {
    const stateDir = makeTempDir('runtime-wiring-state-');
    const prevUrl = process.env.HERMES_EXECUTOR_URL;
    try {
      delete process.env.HERMES_EXECUTOR_URL;

      const blockedSet = setRuntimeWiring(
        { key: 'HERMES_SERVICE_TOKEN', value: 'leaked-token', actor: 'test' },
        stateDir,
      );
      expect(blockedSet.ok).toBe(false);

      const res = setRuntimeWiring(
        {
          key: 'HERMES_EXECUTOR_URL',
          value: 'http://127.0.0.1:18880',
          actor: 'cortex-test',
          reason: 'wire live local executor',
        },
        stateDir,
      );
      expect(res.ok).toBe(true);
      expect(process.env.HERMES_EXECUTOR_URL).toBe('http://127.0.0.1:18880');
      expect(getActiveWiringDigest()).toContain('HERMES_EXECUTOR_URL=http://127.0.0.1:18880');

      const stored = loadRuntimeConfig(stateDir);
      expect(stored.bindings.HERMES_EXECUTOR_URL?.value).toBe('http://127.0.0.1:18880');

      delete process.env.HERMES_EXECUTOR_URL;
      const hydrated = hydrateRuntimeWiring(stateDir);
      expect(hydrated.loaded).toBe(1);
      expect(hydrated.keys).toContain('HERMES_EXECUTOR_URL');
      expect(process.env.HERMES_EXECUTOR_URL).toBe('http://127.0.0.1:18880');

      const unsetRes = unsetRuntimeWiring({ key: 'HERMES_EXECUTOR_URL', actor: 'cortex-test' }, stateDir);
      expect(unsetRes.ok).toBe(true);
      expect(unsetRes.removed).toBe(true);
      expect(process.env.HERMES_EXECUTOR_URL).toBeUndefined();
    } finally {
      if (prevUrl === undefined) delete process.env.HERMES_EXECUTOR_URL;
      else process.env.HERMES_EXECUTOR_URL = prevUrl;
    }
  });

  it('inspectRuntimeWiring exposes .env key names only (never secret values) and verifies real executor script on disk', async () => {
    const fakeRepo = makeTempDir('runtime-wiring-repo-');
    const stateDir = makeTempDir('runtime-wiring-inspect-');
    fs.writeFileSync(
      path.join(fakeRepo, '.env.local'),
      'STRIPE_SECRET_KEY="super-secret-value-never-leak"\nHERMES_LOCAL_PORT=18880\n',
    );
    const snap = await inspectRuntimeWiring({ repoRoot: fakeRepo, stateDir });
    expect(snap.ok).toBe(true);
    expect((snap as any).envKeyNamesPresent.dotEnvLocalKeys).toEqual(['HERMES_LOCAL_PORT', 'STRIPE_SECRET_KEY']);
    expect(JSON.stringify(snap)).not.toContain('super-secret-value-never-leak');

    const realSnap = await inspectRuntimeWiring({ repoRoot: process.cwd(), stateDir });
    expect((realSnap as any).hermesWiring.executorScriptExists).toBe(true);
  });

  it('restricts kickstartLaunchAgent to com.syncscript.* / com.cortex.* labels', async () => {
    const bad = await kickstartLaunchAgent('com.apple.Finder');
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('com.syncscript.* or com.cortex.*');

    const missing = await kickstartLaunchAgent('com.syncscript.nonexistent-test-agent');
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('not found');
  });

  it('degrades safely to no-ops in browser environments', async () => {
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as any).window;
    try {
      (globalThis as any).window = {};
      vi.resetModules();
      const mod = await import('../cortex-agent/runtime-wiring');
      expect(mod.hydrateRuntimeWiring()).toEqual({ loaded: 0, keys: [] });
      expect(mod.getActiveWiringDigest()).toBe('');
      expect(mod.setRuntimeWiring({ key: 'HERMES_EXECUTOR_URL', value: 'http://127.0.0.1:18880' }).ok).toBe(false);

      const skillsMod = await import('../cortex-agent/learned-skills');
      expect(skillsMod.listLearnedSkills()).toEqual([]);
      expect(skillsMod.ensureBuiltinOperationalSkills().skillOk).toBe(false);

      const rulesMod = await import('../cortex-agents/rules');
      expect(rulesMod.LOCAL_RULES_DIR).toBe('.cortex-runtime/rules');
      expect(rulesMod.relevantRules('wire hermes')).toBe('');

      const vitalsMod = await import('../cortex-agent/system-vitals');
      expect((vitalsMod.getSystemVitals() as any).browser).toBe(true);
    } finally {
      if (hadWindow) (globalThis as any).window = prevWindow;
      else delete (globalThis as any).window;
      vi.resetModules();
    }
  });

  it('seeds autonomous-service-wiring skill, triggers matching & routing gates, and runs in reversible lane', () => {
    const seeded = ensureBuiltinOperationalSkills({ force: true });
    expect(seeded.skillOk).toBe(true);
    expect(seeded.ruleOk).toBe(true);
    expect(seeded.slug).toBe(AUTONOMOUS_SERVICE_WIRING_SKILL.name);

    const prompt = 'Wire HERMES_EXECUTOR_URL to the local Hermes executor and verify it works';
    const match = matchLearnedSkill(prompt, 0.3);
    expect(match?.slug).toBe('autonomous-service-wiring');
    expect(learnedSkillDigest(prompt)).toContain('MATCHED PROCEDURE');

    expect(turnLikelyNeedsTools(prompt)).toBe(true);
    expect(turnRequiresLiveToolVerification(prompt)).toBe(true);

    const payload = { action: 'set', key: 'HERMES_EXECUTOR_URL', value: 'http://127.0.0.1:18880' };
    expect(TIER2_RE.test(JSON.stringify(payload))).toBe(false);
    expect(blastLane('runtime_wire', JSON.stringify(payload))).toBe('reversible');
  });
});
