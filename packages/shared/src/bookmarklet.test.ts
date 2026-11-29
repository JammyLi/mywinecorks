import { describe, expect, it } from 'vitest';
import { bookmarkletCode } from './bookmarklet.ts';

/** Run the bookmark against a fake page; returns where it sends the browser. */
function run(currency: string, text: string, answer?: (guess: string) => string | null) {
  const code = bookmarkletCode('https://cellar.example', currency, '確認價格');
  expect(code.startsWith('javascript:')).toBe(true);
  expect(code).not.toContain('%'); // browsers percent-decode javascript: links
  const loc = { href: 'https://www.wine-searcher.com/find/krug+nv/1/taiwan' };
  let guess = '';
  new Function('document', 'prompt', 'location', code.slice('javascript:'.length))(
    { body: { innerText: text } },
    (_m: string, g: string) => ((guess = g), answer ? answer(g) : g),
    loc,
  );
  return { guess, href: loc.href };
}

describe('查價助手 bookmark', () => {
  it('reads the average NT$ price and sends it back with the page address', () => {
    const r = run('TWD', 'Krug Grande Cuvée NV\nAvg Price (ex-tax) NT$ 12,345 / 750ml\nNT$ 9,999 shop');
    expect(r.guess).toBe('12345');
    expect(r.href).toBe(
      'https://cellar.example/price/return?price=12345&url=' +
        encodeURIComponent('https://www.wine-searcher.com/find/krug+nv/1/taiwan'),
    );
  });
  it('falls back to the first price, reads US$ with cents, and does nothing on cancel', () => {
    expect(run('TWD', 'Offers: NT$ 8,800 and NT$ 9,100').guess).toBe('8800');
    expect(run('USD', 'Avg Price (ex-tax) $1,234.50 / 750ml').guess).toBe('1234.50');
    const cancelled = run('USD', 'Avg Price $99', () => null);
    expect(cancelled.href).toContain('wine-searcher.com');
  });
});
