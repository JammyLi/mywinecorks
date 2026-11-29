/** 查價助手 bookmark (MyWines price helper), shared so it can be tested without a browser. */

/** Numbers as the site shows them for this currency (NT$ 12,000 · US$1,234.50 · $1,234). */
const CUR_RE: Record<string, string> = {
  TWD: '(?:NT\\\\$|TWD|NTD)\\\\s?([\\\\d,]{3,})',
  USD: '(?:US\\\\$|USD|\\\\$)\\\\s?([\\\\d,]+(?:\\\\.\\\\d\\\\d)?)',
};

/**
 * Bookmarklet: reads only the page the user is looking at, asks them to confirm the price, then
 * opens this app's /price/return with the price and the page address.
 */
export function bookmarkletCode(origin: string, currency: string, prompt: string): string {
  const cur = CUR_RE[currency] ?? `(?:${currency})\\\\s?([\\\\d,.]+)`;
  const js =
    `(function(){var t=document.body.innerText||'';` +
    `var m=t.match(new RegExp('Avg[^\\\\n]{0,40}?${cur}','i'))||t.match(new RegExp('${cur}'));` +
    `var g=m?m[1].replace(/,/g,''):'';var p=prompt(${JSON.stringify(prompt)},g);if(p===null)return;` +
    `location.href=${JSON.stringify(origin + '/price/return?price=')}+encodeURIComponent(p)+'&url='+encodeURIComponent(location.href);})();`;
  return 'javascript:' + js;
}
