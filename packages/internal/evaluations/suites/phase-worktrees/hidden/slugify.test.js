import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { slugify } from '../packages/slugify/index.js';
import { isSlug } from '../packages/slugify/is-slug.js';
import { limitSlug } from '../packages/slugify/limit.js';
import { unslug } from '../packages/slugify/unslug.js';

describe('slugify', () => {
  it('lower-cases and hyphenates words, dropping punctuation', () => {
    assert.equal(slugify('Hello, World!'), 'hello-world');
  });

  it('collapses runs of symbols and spaces into one separator', () => {
    assert.equal(slugify('a  --  b'), 'a-b');
  });

  it('returns an empty string for empty text', () => {
    assert.equal(slugify(''), '');
  });

  it('returns an empty string for all-symbol text', () => {
    assert.equal(slugify('!?*&'), '');
  });

  it('uses a custom separator', () => {
    assert.equal(slugify('a b', { separator: '_' }), 'a_b');
  });

  for (const separator of ['', '--', 'a', '7', 1, null]) {
    it(`throws RangeError for separator ${JSON.stringify(separator)}`, () => {
      assert.throws(() => slugify('a b', { separator }), RangeError);
    });
  }

  for (const text of [1, null, undefined, ['a']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => slugify(text), TypeError);
    });
  }

  for (const options of [null, [], 'x', 3]) {
    it(`throws TypeError for options ${JSON.stringify(options)}`, () => {
      assert.throws(() => slugify('a b', options), TypeError);
    });
  }

  it('throws TypeError for an unknown option key', () => {
    assert.throws(() => slugify('a b', { lower: true }), TypeError);
  });
});

describe('unslug', () => {
  it('replaces each hyphen with a space', () => {
    assert.equal(unslug('hello-world'), 'hello world');
  });

  it('returns an empty string for an empty slug', () => {
    assert.equal(unslug(''), '');
  });

  for (const slug of [1, null, undefined, ['a']]) {
    it(`throws TypeError for slug ${JSON.stringify(slug)}`, () => {
      assert.throws(() => unslug(slug), TypeError);
    });
  }
});

describe('isSlug', () => {
  for (const value of ['hello-world', 'a1']) {
    it(`is true for ${JSON.stringify(value)}`, () => {
      assert.equal(isSlug(value), true);
    });
  }

  for (const value of ['', 'Hello', '-a', 'a-', 'a--b', 42, null, undefined]) {
    it(`is false for ${JSON.stringify(value)}`, () => {
      assert.equal(isSlug(value), false);
    });
  }
});

describe('limitSlug', () => {
  it('cuts to max characters and drops trailing hyphens', () => {
    assert.equal(limitSlug('hello-world', 6), 'hello');
  });

  it('returns a slug no longer than max unchanged', () => {
    assert.equal(limitSlug('hi', 6), 'hi');
  });

  for (const max of [0, -1, 1.5, '5', NaN, null]) {
    it(`throws RangeError for max ${String(max)}`, () => {
      assert.throws(() => limitSlug('hello', max), RangeError);
    });
  }

  for (const slug of [1, null, undefined, ['a']]) {
    it(`throws TypeError for slug ${JSON.stringify(slug)}`, () => {
      assert.throws(() => limitSlug(slug, 5), TypeError);
    });
  }
});
