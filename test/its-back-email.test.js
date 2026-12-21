import test from 'node:test';
import assert from 'node:assert/strict';
import { buildItsBack } from '../lib/its-back-email.js';

const A = { productTitle: 'A <b>&"Hub"', variantTitle: 'V <i>', productUrl: 'https://loamlabsusa.com/products/x?variant=1' };

test('the It\'s Back html is plain paragraphs: no style, container, max-width, background, border, table, image or shadow', () => {
  const { html } = buildItsBack(A);
  assert.equal(/<style|style=|container|max-width|background|border|<table|<img|box-shadow|cta|<h[1-6]|margin: ?auto/i.test(html), false);
});
test('it still escapes the product and variant names and keeps the product link', () => {
  const { html } = buildItsBack(A);
  assert.equal(html.includes('<b>'), false); assert.equal(html.includes('<i>'), false);
  assert.ok(html.includes('A &lt;b&gt;&amp;&quot;Hub&quot;')); assert.ok(html.includes('Variant: V &lt;i&gt;'));
  assert.ok(html.includes('<a href="https://loamlabsusa.com/products/x?variant=1">View Product</a>'));
});
test('no "Stock is limited" line in either version; the plain text keeps its words and link', () => {
  const { html, text } = buildItsBack(A);
  assert.equal(/stock is limited|don't miss out/i.test(html + text), false);
  assert.equal(text, 'Great news! The item you wanted, A <b>&"Hub" (V <i>), is back in stock. Shop now: https://loamlabsusa.com/products/x?variant=1');
});
