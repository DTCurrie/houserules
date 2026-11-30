import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reverseWords } from '../src/reverse-words.js';
import { shout } from '../src/shout.js';
import { titleCase } from '../src/title.js';
import { whisper } from '../src/whisper.js';

describe('shout', () => {
  it('upper-cases and adds one bang by default', () => {
    assert.equal(shout('hi'), 'HI!');
  });

  it('adds the requested number of bangs', () => {
    assert.equal(shout('hi', { bang: 3 }), 'HI!!!');
  });

  it('adds no bang when bang is 0', () => {
    assert.equal(shout('hi', { bang: 0 }), 'HI');
  });

  it('repeats the text joined by single spaces with one trailing bang', () => {
    assert.equal(shout('go', { repeat: 2 }), 'GO GO!');
  });

  it('combines repeat and bang', () => {
    assert.equal(shout('go', { repeat: 3, bang: 2 }), 'GO GO GO!!');
  });

  it('accepts an empty options object', () => {
    assert.equal(shout('hi', {}), 'HI!');
  });

  for (const bang of [-1, 1.5, '2', NaN, null]) {
    it(`throws RangeError for bang ${String(bang)}`, () => {
      assert.throws(() => shout('hi', { bang }), RangeError);
    });
  }

  for (const repeat of [0, -1, 1.5, '2', NaN, null]) {
    it(`throws RangeError for repeat ${String(repeat)}`, () => {
      assert.throws(() => shout('hi', { repeat }), RangeError);
    });
  }

  for (const text of [1, null, undefined, ['hi']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => shout(text), TypeError);
    });
  }

  for (const options of [null, [], 'bang', 3]) {
    it(`throws TypeError for options ${JSON.stringify(options)}`, () => {
      assert.throws(() => shout('hi', options), TypeError);
    });
  }

  it('throws TypeError for an unknown option key', () => {
    assert.throws(() => shout('hi', { loud: true }), TypeError);
  });
});

describe('whisper', () => {
  it('lower-cases and adds three dots by default', () => {
    assert.equal(whisper('Hi There'), 'hi there...');
  });

  it('adds no dots when dots is 0', () => {
    assert.equal(whisper('OK', { dots: 0 }), 'ok');
  });

  for (const dots of [-1, 1.5, '2', NaN, null]) {
    it(`throws RangeError for dots ${String(dots)}`, () => {
      assert.throws(() => whisper('hi', { dots }), RangeError);
    });
  }

  for (const text of [1, null, undefined, ['hi']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => whisper(text), TypeError);
    });
  }

  for (const options of [null, [], 'dots', 3]) {
    it(`throws TypeError for options ${JSON.stringify(options)}`, () => {
      assert.throws(() => whisper('hi', options), TypeError);
    });
  }

  it('throws TypeError for an unknown option key', () => {
    assert.throws(() => whisper('hi', { quiet: true }), TypeError);
  });
});

describe('titleCase', () => {
  it('capitalizes each word and joins with single spaces', () => {
    assert.equal(titleCase('  hELLO   wORLD '), 'Hello World');
  });

  it('returns an empty string for empty text', () => {
    assert.equal(titleCase(''), '');
  });

  for (const text of [1, null, undefined, ['hi']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => titleCase(text), TypeError);
    });
  }
});

describe('reverseWords', () => {
  it('reverses the words joined by single spaces', () => {
    assert.equal(reverseWords(' one  two three '), 'three two one');
  });

  it('returns an empty string for empty text', () => {
    assert.equal(reverseWords(''), '');
  });

  for (const text of [1, null, undefined, ['hi']]) {
    it(`throws TypeError for text ${JSON.stringify(text)}`, () => {
      assert.throws(() => reverseWords(text), TypeError);
    });
  }
});
