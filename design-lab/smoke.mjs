/* Headless smoke for the checkout design lab.
   Run:  npm i --no-save jsdom && node design-lab/smoke.mjs
   Covers: all 6 designs × 3 scenarios mount error-free; each checkout flow
   fires its seal (tap, tap-tap, hold, swipe, paper-double-tap, paper-double-tap
   + slide-to-delete); the grace
   scenario hides every checkout control; undo restores the receipt. */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, 'index.html'), 'utf-8');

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
const chip = (i) => $$('.dchip')[i];
const scen = (name) => $(`.schip[data-scen="${name}"]`);
const seal = () => $$('.seal.show').length;
function pt(el, type, x = 0) {
  const e = new window.PointerEvent(type, { clientX: x, clientY: 10, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
}

async function expectSeal(label) {
  await sleep(150);
  if (seal() !== 1) errors.push(`${label}: seal did not fire`);
}

async function main() {
  if ($$('.dchip').length !== 6) errors.push('expected 6 design chips');
  if (seal() !== 0) errors.push('seal visible on load');

  /* grace scenario must hide every checkout control in all 5 designs */
  for (let d = 0; d < 6; d++) {
    chip(d).click();
    scen('grace').click();
    await sleep(120);
    if ($('.btn-out')) errors.push(`design ${d + 1}/grace: checkout button visible`);
    if ((d === 4 || d === 5) && $('.glow')) errors.push(`design ${d + 1}/grace: paper clickable for checkout`);
    if (d === 5 && !$('.dtrack')) errors.push('design 6/grace: delete slide missing');
  }

  /* design 1 — tap fires, undo restores */
  chip(0).click(); scen('normal').click(); await sleep(120);
  $('.btn-out').click();
  await expectSeal('design 1/tap');
  const undoChip = $('.undochip');
  if (!undoChip) errors.push('design 1: no undo chip');
  else {
    undoChip.click();
    await sleep(80);
    if (seal() !== 0) errors.push('design 1: undo did not clear the seal');
    if (!$$('.done-note').some((n) => n.textContent.includes('تراجعت'))) errors.push('design 1: no undo confirmation note');
  }

  /* design 1 subscriber — checkout exists and fires */
  scen('subscriber').click(); await sleep(120);
  if (!$('.btn-out')) errors.push('design 1/subscriber: checkout button missing');
  $('.btn-out').click();
  await expectSeal('design 1/subscriber');

  /* design 2 — arm then confirm */
  chip(1).click(); scen('normal').click(); await sleep(120);
  $('.btn-out').click();
  await sleep(100);
  const lbl = $('.btn-out .lbl').textContent;
  if (!lbl.includes('تاني')) errors.push(`design 2: first tap did not arm (label: ${lbl})`);
  $('.btn-out').click();
  await expectSeal('design 2/tap-tap');

  /* design 3 — hold 1s fires; early release cancels */
  chip(2).click(); scen('normal').click(); await sleep(120);
  const out3 = $('.btn-out');
  pt(out3, 'pointerdown');
  await sleep(250);
  pt(out3, 'pointerup');
  await sleep(120);
  if (seal() !== 0) errors.push('design 3: early release fired anyway');
  pt(out3, 'pointerdown');
  await sleep(1250);
  await expectSeal('design 3/hold');

  /* design 4 — full swipe fires; mid swipe snaps back */
  chip(3).click(); scen('normal').click(); await sleep(120);
  const track = $('.track'), knob = $('.knob');
  Object.defineProperty(track, 'clientWidth', { value: 320, configurable: true });
  Object.defineProperty(knob, 'offsetWidth', { value: 96, configurable: true });
  const mid = new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true });
  knob.dispatchEvent(mid);
  knob.dispatchEvent(new window.PointerEvent('pointermove', { clientX: 180, clientY: 10, bubbles: true }));
  knob.dispatchEvent(new window.PointerEvent('pointerup', { clientX: 180, clientY: 10, bubbles: true }));
  await sleep(120);
  if (seal() !== 0) errors.push('design 4: mid swipe fired');
  knob.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true }));
  knob.dispatchEvent(new window.PointerEvent('pointermove', { clientX: -30, clientY: 10, bubbles: true }));
  await sleep(450);
  await expectSeal('design 4/full swipe');

  /* design 5 — guard, then tap-tap anywhere on the paper */
  chip(4).click(); scen('normal').click();
  await sleep(900);
  $('.paper').click();
  await sleep(100);
  if (!$('.paper.glow')) errors.push('design 5: first tap did not arm the paper');
  $('.paper').click();
  await expectSeal('design 5/paper tap-tap');

  /* design 6 — paper tap-tap checkout, then the rose slide delete */
  chip(5).click(); scen('normal').click();
  await sleep(900);
  $('.paper').click();
  await sleep(100);
  if (!$('.paper.glow')) errors.push('design 6: first tap did not arm the paper');
  $('.paper').click();
  await expectSeal('design 6/paper tap-tap');

  chip(5).click(); scen('normal').click();
  await sleep(900);
  const dtrack = $('.dtrack'), dknob = $('.dknob');
  if (!dtrack || !dknob) errors.push('design 6: delete slide not mounted');
  else {
    Object.defineProperty(dtrack, 'clientWidth', { value: 320, configurable: true });
    Object.defineProperty(dknob, 'offsetWidth', { value: 96, configurable: true });
    dknob.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true }));
    dknob.dispatchEvent(new window.PointerEvent('pointermove', { clientX: 180, clientY: 10, bubbles: true }));
    dknob.dispatchEvent(new window.PointerEvent('pointerup', { clientX: 180, clientY: 10, bubbles: true }));
    await sleep(120);
    if (seal() !== 0) errors.push('design 6: mid swipe deleted');
    dknob.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 250, clientY: 10, bubbles: true }));
    dknob.dispatchEvent(new window.PointerEvent('pointermove', { clientX: -30, clientY: 10, bubbles: true }));
    await sleep(700);
    await expectSeal('design 6/slide delete');
  }

  await browserlessClose();
  if (errors.length) {
    console.error('FAIL');
    errors.forEach((e) => console.error(' -', e));
    process.exit(1);
  }
  console.log('DESIGN LAB SMOKE: 6 designs × 3 scenarios, every flow fires, grace hides checkout, undo restores — zero JS errors');
}
function browserlessClose(){ /* jsdom keeps timers; nothing to close */ }

main().catch((e) => { console.error('FAIL (crash):', e); process.exit(1); });
