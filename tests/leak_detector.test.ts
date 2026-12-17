import { describe, expect, it } from 'vitest';
import { detectLeakedKeys } from '../src/web/lib/leak-detector';

// Synthetic keys only — never real credentials.
const FAKE_OPENAI = 'sk-proj-FAKEFAKEFAKEFAKEFAKEFAKE1234';
const FAKE_GITHUB = 'ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKE1234';
const FAKE_AWS = 'AKIAFAKEFAKEFAKE1234';

describe('leak detection — positives (3/3)', () => {
  it('flags an OpenAI-style key embedded in a log line', () => {
    const leaks = detectLeakedKeys(`2026-12-15 ERROR upstream auth failed key=${FAKE_OPENAI} retrying`);
    expect(leaks).toHaveLength(1);
    expect(leaks[0].provider).toBe('openai');
  });
  it('flags a GitHub token embedded in chat text', () => {
    const leaks = detectLeakedKeys(`hey use this token ${FAKE_GITHUB} for the repo please`);
    expect(leaks).toHaveLength(1);
    expect(leaks[0].provider).toBe('github');
  });
  it('flags an AWS access key embedded in a config snippet', () => {
    const leaks = detectLeakedKeys(`aws_access_key_id = ${FAKE_AWS}\nregion = us-east-1`);
    expect(leaks).toHaveLength(1);
    expect(leaks[0].provider).toBe('aws');
  });
  it('never returns the raw key, only a masked prefix', () => {
    const leaks = detectLeakedKeys(`log ${FAKE_OPENAI} end`);
    expect(JSON.stringify(leaks)).not.toContain(FAKE_OPENAI);
    expect(leaks[0].masked).toContain('…');
  });
});

describe('leak detection — negatives (3/3)', () => {
  it('ignores normal prose', () => {
    expect(detectLeakedKeys('the agent finished the task and saved the report')).toEqual([]);
  });
  it('ignores a bare key paste (intentional vault save)', () => {
    expect(detectLeakedKeys(FAKE_OPENAI)).toEqual([]);
  });
  it('ignores empty and placeholder text', () => {
    expect(detectLeakedKeys('')).toEqual([]);
    expect(detectLeakedKeys('sk-or-v1-…')).toEqual([]);
  });
});
