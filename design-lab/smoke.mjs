/* Headless smoke for the checkout design page (single design).
   Run:  npm i --no-save jsdom && node design-lab/smoke.mjs
   Covers: page mounts error-free; checkout fires via paper tap-tap (guard
   blocks the first 700ms); delete fires via full slide and mid-slide snaps
   back; grace scenario hides checkout but keeps the delete slide; reset works. */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, 'checkout-v7.html'), 'utf-8');

const errors = [];
const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  url: 'http://localhost/design-lab'
});
const { window } = dom;
const { document } = window;
window.addEventListener('error', (e) => errors.push('pageerror: ' + e.message));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const scen = (name) => $(`.schip[data-scen="${name}"]`);
const vchip = (i) => $$('.vchip')[i];
const seal = () => $$('.seal.show').length;
function pt(el, type, x = 0) {
  const e = new window.PointerEvent(type, { clientX: x, clientY: 10, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
}

async function main() {
  if ($$('.vchip').length !== 10) errors.push('expected 10 feeling chips');
  if (!$('.dtrack')) errors.push('delete slide not mounted');
  if (!$('.dknob')) errors.push('delete knob not mounted');
  if (!$('.paper')) errors.push('paper not mounted');
  if (seal() !== 0) errors.push('seal visible on load');

  /* guard: a tap inside the first 700ms must not arm the paper */
  $('.paper').click();
  await sleep(50);
  if ($('.paper[class*="arm-"]') || document.body.classList.contains('dimmed')) errors.push('guard failed: paper armed during print guard');

  /* checkout: tap-tap after the guard */
  await sleep(900);
  $('.paper').click();
  await sleep(100);
  if (!$('.paper[class*="arm-"]') && !document.body.classList.contains('dimmed')) errors.push('first tap did not arm the paper');
  if (!$('.dtrack.gone')) errors.push('arming the paper did not hide the delete slide');
  $('.paper').click();
  await sleep(150);
  if (seal() !== 1) errors.push('checkout did not fire');
  if (!$('.dtrack.gone')) errors.push('after checkout fired, delete slide came back');
  const t1 = $('.seal.show .t1');
  if (t1 && t1.textContent !== '✓ تم الخروج') errors.push(`checkout seal text wrong: ${t1.textContent}`);
  if ($('.seal.show .t2')) errors.push('seal has details line — owner asked for stamp without details');

  /* reset brings the page back */
  $('.resetchip').click();
  await sleep(80);
  if (seal() !== 0) errors.push('reset did not clear the seal');
  if (!$('.paper')) errors.push('reset did not rebuild the paper');

  /* delete: mid slide snaps back, full slide fires with «اتمسحت» */
  const dtrack = $('.dtrack'), dknob = $('.dknob');
  Object.defineProperty(dtrack, 'clientWidth', { value: 320, configurable: true });
  Object.defineProperty(dknob, 'offsetWidth', { value: 96, configurable: true });
  dknob.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true }));
  dknob.dispatchEvent(new window.PointerEvent('pointermove', { clientX: 180, clientY: 10, bubbles: true }));
  dknob.dispatchEvent(new window.PointerEvent('pointerup', { clientX: 180, clientY: 10, bubbles: true }));
  await sleep(120);
  if (seal() !== 0) errors.push('mid slide deleted');
  dknob.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true }));
  dknob.dispatchEvent(new window.PointerEvent('pointermove', { clientX: -30, clientY: 10, bubbles: true }));
  await sleep(700);
  await sleep(150);
  if (seal() !== 1) errors.push('full slide delete did not fire');
  const t1d = $('.seal.show .t1');
  if (t1d && t1d.textContent !== '✓ اتمسحت') errors.push(`delete seal text wrong: ${t1d.textContent}`);

  /* grabbing the delete knob cancels the armed checkout */
  $('.resetchip').click();
  await sleep(900);
  const knob0 = $('.dknob');
  $('.paper').click();
  await sleep(80);
  if (!$('.dtrack.gone')) errors.push('arm did not hide slide (cancel test)');
  knob0.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true }));
  knob0.dispatchEvent(new window.PointerEvent('pointerup', { clientX: 250, clientY: 10, bubbles: true }));
  await sleep(80);
  if ($('.dtrack.gone')) errors.push('grabbing the knob did not bring the slide back');
  if ($('.paper[class*="arm-"]') || document.body.classList.contains('dimmed')) errors.push('grabbing the knob did not cancel the armed checkout');

  /* every feeling variant mounts and arms without errors */
  for (let v = 0; v < 10; v++) {
    vchip(v).click();
    await sleep(900);
    $('.paper').click();
    await sleep(80);
    if (!$('.paper[class*="arm-"]') && !document.body.classList.contains('dimmed')) {
      errors.push(`variant ${v + 1}: first tap gave no visual feedback`);
    }
    $('.paper').click();
    await sleep(150);
    if (seal() !== 1) errors.push(`variant ${v + 1}: checkout did not fire`);
    $('.resetchip').click();
    await sleep(80);
  }

  /* grace scenario: no checkout, slide still there */
  scen('grace').click();
  await sleep(120);
  if ($('.ghost')) errors.push('grace: checkout ghost present');
  if (!$('.dtrack')) errors.push('grace: delete slide missing');
  $('.paper').click();
  await sleep(100);
  if ($('.paper[class*="arm-"]') || document.body.classList.contains('dimmed')) errors.push('grace: paper clickable for checkout');

  if (errors.length) {
    console.error('FAIL');
    errors.forEach((e) => console.error(' -', e));
    process.exit(1);
  }
  console.log('DESIGN PAGE SMOKE: paper tap-tap checkout, slide-to-delete, guard, reset, grace — zero JS errors');
}

main().catch((e) => { console.error('FAIL (crash):', e); process.exit(1); });
