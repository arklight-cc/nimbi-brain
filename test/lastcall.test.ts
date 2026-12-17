import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConversationLog } from '../src/memory/log.ts';

describe('the last call after a restart', () => {
  it('finds the main place\'s call that ended a little while ago, not an old one or another place\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lastcall-'));
    let t = new Date(2026, 11, 17, 23, 10).getTime();
    const log = await ConversationLog.open(join(dir, 'log.db'), { channelId: 'main', sessionGapMs: 60_000, now: () => t });
    log.addUser({ text: '動きのモデルを作ってる', source: 'voice', startedAt: t });
    const sid = log.sessionId!;
    log.endSession('main');
    log.addUser({ text: 'チャンネルの話', source: 'text', place: 'ch:1', startedAt: t + 1000 });
    log.endSession('ch:1');
    t += 30 * 60_000;
    expect(log.lastEndedMain(6 * 3_600_000)).toBe(sid);
    t += 7 * 3_600_000;
    expect(log.lastEndedMain(6 * 3_600_000)).toBeNull();
  });
});
