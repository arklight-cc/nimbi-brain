import { describe, expect, it } from 'vitest';
import { nimbiModules } from '../src/index.ts';

describe('the module catalog for nimbi run', () => {
  it('names each module by its id', () => {
    for (const [name, make] of Object.entries(nimbiModules)) expect(make().id).toBe(name);
  });
});
