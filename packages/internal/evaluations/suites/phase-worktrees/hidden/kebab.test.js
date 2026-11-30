import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatCamel } from '../src/text/camel.js';
import { countWords } from '../src/text/count-words.js';
import { formatKebab } from '../src/text/format.js';
import { truncate } from '../src/text/truncate.js';

describe('formatKebab', () => {
  it('lower-cases token values and joins them with hyphens', () => {
    assert.equal(
      formatKebab([{ value: 'Hello' }, { value: 'World' }]),
      'hello-world',
    );
  });

  it('returns the lower-cased value of a single token', () => {
    assert.equal(formatKebab([{ value: 'SOLO' }]), 'solo');
  });

  it('returns an empty string for no tokens', () => {
    assert.equal(formatKebab([]), '');
  });

  for (const tokens of [null, undefined, 'hello', { length: 1 }, 3]) {
    it(`throws TypeError when tokens is ${JSON.stringify(tokens)}`, () => {
      assert.throws(() => formatKebab(tokens), TypeError);
    });
  }
});

describe('formatCamel', () => {
  it('lower-cases the first token and capitalizes the rest', () => {
    assert.equal(
      formatCamel([{ value: 'HELLO' }, { value: 'wORLD' }]),
      'helloWorld',
    );
  });

  it('returns an empty string for no tokens', () => {
    assert.equal(formatCamel([]), '');
  });

  for (const tokens of [null, undefined, 'hello', { length: 1 }, 3]) {
    it(`throws TypeError when tokens is ${JSON.stringify(tokens)}`, () => {
      assert.throws(() => formatCamel(tokens), TypeError);
    });
  }
});

describe('countWords', () => {
  it('counts words between runs of whitespace', () => {
    assert.equal(countWords('  a bb  c '), 3);
  });

  it('returns 0 for empty text', () => {
    assert.equal(countWords(''), 0);
  });

  it('returns 0 for whitespace-only text', () => {
    assert.equal(countWords('   '), 0);
  });

  for (const text of [1, null, undefined, ['a']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => countWords(text), TypeError);
    });
  }
});

describe('truncate', () => {
  it('cuts to max - 1 characters plus an ellipsis', () => {
    assert.equal(truncate('hello world', 5), 'hell…');
  });

  it('returns text no longer than max unchanged', () => {
    assert.equal(truncate('hi', 5), 'hi');
  });

  for (const max of [0, -1, 1.5, '5', NaN, null]) {
    it(`throws RangeError for max ${String(max)}`, () => {
      assert.throws(() => truncate('hello', max), RangeError);
    });
  }

  for (const text of [1, null, undefined, ['a']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => truncate(text, 5), TypeError);
    });
  }
});
