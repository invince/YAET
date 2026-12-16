import {parseAsciinema, planReplay} from './asciinema';

const HEADER = JSON.stringify({version: 2, width: 80, height: 24, title: 'demo'});

describe('parseAsciinema', () => {
  it('parses header and events, keeping their order', () => {
    const text = [
      HEADER,
      JSON.stringify([0, 'o', '$ ls\r\n']),
      JSON.stringify([0.5, 'i', 'ls\r']),
      JSON.stringify([1, 'r', '100x30']),
    ].join('\n');
    const {header, events, skipped} = parseAsciinema(text);
    expect(header.version).toBe(2);
    expect(header.title).toBe('demo');
    expect(skipped).toBe(0);
    expect(events.map((e) => e.type)).toEqual(['o', 'i', 'r']);
  });

  it('skips malformed lines instead of failing a truncated recording', () => {
    const text = [HEADER, '[0, "o", "a"]', 'not json', '[1, "o"]'].join('\n');
    const {events, skipped} = parseAsciinema(text);
    expect(skipped).toBe(2);
    expect(events.length).toBe(1);
  });

  it('rejects empty input and a non-v2 header', () => {
    expect(() => parseAsciinema('')).toThrowError(/empty recording/);
    expect(() => parseAsciinema('garbage')).toThrowError(/invalid recording header/);
    expect(() => parseAsciinema(JSON.stringify({version: 1}))).toThrowError(/unsupported asciinema version: 1/);
  });
});

describe('planReplay', () => {
  const events = [
    {time: 0, type: 'o', data: 'a'},
    {time: 0.5, type: 'i', data: 'ignored'},
    {time: 1, type: 'o', data: 'b'},
    {time: 60, type: 'r', data: '100x30'},
  ];

  it('keeps output and resize, drops input, and computes delays', () => {
    const steps = planReplay(events);
    expect(steps.map((s) => s.type)).toEqual(['o', 'o', 'r']);
    expect(steps[0].delayMs).toBe(0);
    expect(steps[1].delayMs).toBe(1000);
    expect(steps[2].delayMs).toBe(5000); // 59s idle gap is capped at the 5s default
  });

  it('caps long idle gaps and honours speed', () => {
    const capped = planReplay(events, {maxWaitMs: 2000});
    expect(capped[2].delayMs).toBe(2000);
    const fast = planReplay([{time: 0, type: 'o', data: 'a'}, {time: 2, type: 'o', data: 'b'}], {speed: 2});
    expect(fast[1].delayMs).toBe(1000);
  });

  it('instant collapses every delay to zero', () => {
    expect(planReplay(events, {instant: true}).every((s) => s.delayMs === 0)).toBe(true);
  });
});
