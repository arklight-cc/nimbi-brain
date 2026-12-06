import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findIcon } from '../src/personaModule.ts';

describe("the character's icon", () => {
  it('is icon.png in the language folder, else at the top of the persona repository, else none', () => {
    const repo = mkdtempSync(join(tmpdir(), 'persona-'));
    const ja = join(repo, 'ja');
    mkdirSync(ja);
    expect(findIcon(ja)).toBeNull();
    writeFileSync(join(repo, 'icon.png'), 'x');
    expect(findIcon(ja)).toBe(join(repo, 'icon.png'));
    writeFileSync(join(ja, 'icon.png'), 'y');
    expect(findIcon(ja)).toBe(join(ja, 'icon.png'));
  });
});
