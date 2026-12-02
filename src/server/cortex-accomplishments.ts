/**
 * Cortex accomplishment ledger writer — extracted from vite.config.ts.
 * Shared by the tools executor and ambient/proactive paths.
 */
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

export const recordCortexAccomplishment = async (item: {
  title: string;
  impact?: string;
  category?: 'productivity' | 'engineering' | 'system' | 'strategy';
  source?: 'automated_tool' | 'user_directive' | 'dream_consolidation';
}) => {
  try {
    const accDir = path.join(os.homedir(), '.openclaw', 'memory', 'accomplishments');
    await fs.mkdir(accDir, { recursive: true });
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const filePath = path.join(accDir, `accomplishments-${todayStr}.json`);
    let data: any = {
      date: todayStr,
      velocityScore: 98,
      momentumSummary: 'Operational tasks completed cleanly with zero invariant drift.',
      trajectoryFocus: 'Advance core engineering vectors and sustain high-leverage execution.',
      items: []
    };
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      data = JSON.parse(raw);
    } catch { }

    const existing = (data.items || []).find((it: any) => it.title === item.title);
    if (!existing) {
      if (!Array.isArray(data.items)) data.items = [];
      data.items.push({
        id: `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        title: item.title,
        impact: item.impact || 'Completed host operation successfully.',
        category: item.category || 'productivity',
        source: item.source || 'automated_tool',
        verified: true,
      });
      data.velocityScore = Math.min(100, 90 + data.items.length * 2);
      await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
    }
  } catch (err: any) {
    console.warn('[cortex-accomplishments] Failed to record:', err?.message);
  }
};
