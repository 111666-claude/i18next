import { describe, it, expect } from 'vitest';
import Formatter from '../../src/Formatter.js';

describe('Formatter atomic snapshot registration', () => {
  it('publishes several formatters on one snapshot', () => {
    const formatter = new Formatter();
    formatter.addMany({
      upper: (v) => String(v).toUpperCase(),
      bang: (v) => `${v}!`,
    });

    expect(formatter.format('hi', 'upper', 'en')).to.equal('HI');
    expect(formatter.format('hi', 'bang', 'en')).to.equal('hi!');
  });

  it('normalizes names the same way add() does (lowercase, trimmed)', () => {
    const formatter = new Formatter();
    formatter.addMany({ '  My Format  ': (v) => `[${v}]` });
    expect(formatter.format('x', 'my format', 'en')).to.equal('[x]');
  });

  it('wraps every entry as cached when the cached flag is set', () => {
    const formatter = new Formatter({ cacheInBuiltFormats: true });
    let made = 0;
    formatter.addMany(
      {
        counted: () => {
          made += 1;
          return (v) => `${v}`;
        },
      },
      true,
    );

    formatter.format(1, 'counted', 'en', { interpolationkey: 'v', v: 1 });
    formatter.format(1, 'counted', 'en', { interpolationkey: 'v', v: 1 });
    expect(made).to.equal(1);
  });

  it('keeps the previously registered formatters when adding a batch', () => {
    const formatter = new Formatter();
    formatter.add('single', (v) => `single:${v}`);
    formatter.addMany({ batch: (v) => `batch:${v}` });

    expect(formatter.format('x', 'single', 'en')).to.equal('single:x');
    expect(formatter.format('x', 'batch', 'en')).to.equal('batch:x');
  });

  it('does not leave the old map mutated when building the new snapshot', () => {
    const formatter = new Formatter();
    formatter.add('keep', (v) => `keep:${v}`);
    const before = formatter.formats;

    // an empty batch still goes through copy-on-write: the visible map reference changes only when
    // there is something to publish, and never gets partially edited in place
    formatter.addMany({ added: (v) => `added:${v}` });
    expect(formatter.formats).not.toBe(before);
    expect(before.added).toBeUndefined();
    expect(typeof formatter.formats.keep).to.equal('function');
    expect(typeof formatter.formats.added).to.equal('function');
  });
});
