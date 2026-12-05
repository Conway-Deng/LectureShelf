import assert from 'node:assert/strict';
import test from 'node:test';
import { installCourseTour } from '../src/shelf-onboarding.mjs';

class Element {
  listeners = new Map();
  classList = new Set();
  hidden = false;
  open = false;
  textContent = '';
  value = '';
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  getClientRects() { return this.hidden ? [] : [1]; }
  getBoundingClientRect() { return { top: this.top ?? 20, left: 20, right: 120, bottom: (this.top ?? 20) + 40 }; }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.get('close')?.(); }
  focus() { this.focused = true; }
  click() { this.listeners.get('click')?.(); }
  constructor() { this.classList.remove = this.classList.delete.bind(this.classList); }
}

function workspace(language) {
  const entries = new Map();
  for (const key of ['course-tour','course-tour-help','workspace-language','course-tour-title','course-tour-body',
    'course-tour-count','course-tour-progress','course-tour-back','course-tour-next','course-tour-skip','app',
    'nav-import','import-drop','nav-courses','study-files','study-topics','nav-study','study-heading','nav-progress']) {
    entries.set(key, new Element());
  }
  const doc = { getElementById: key => entries.get(key), documentElement: { clientHeight: 640, clientWidth: 960 } };
  entries.get('workspace-language').value = language;
  entries.get('study-files').hidden = true;
  entries.get('study-topics').hidden = true;
  return doc;
}

test('course tour opens once, uses available targets, supports skip and focus, and can replay', () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key,value) => values.set(key,value) };
  const doc = workspace('zh');
  const $ = id => doc.getElementById(id);
  installCourseTour(doc, storage);
  assert.equal($('course-tour').open, true);
  assert.equal($('course-tour-count').textContent, '1 / 4');
  assert.equal($('course-tour-title').focused, true);
  assert.equal($('course-tour-help').textContent, '快速引导');
  assert.equal($('nav-import').classList.has('tour-target'), true);
  $('course-tour-next').click();
  $('course-tour-next').click();
  assert.equal($('nav-study').classList.has('tour-target'), true);
  $('study-heading').hidden = true;
  $('course-tour-next').click();
  assert.equal($('study-heading').classList.has('tour-target'), false);
  assert.equal($('nav-study').classList.has('tour-target'), true);
  assert.equal($('nav-progress').classList.has('tour-target'), false);
  // Regression: with both practice anchors visible, step 4 must still point at
  // the visible study space controls, not the unrelated local study plan card.
  const both = workspace('en');
  const both$ = id => both.getElementById(id);
  both$('study-files').hidden = false;
  both$('study-topics').hidden = false;
  const storageBoth = { getItem: () => undefined, setItem: () => {} };
  installCourseTour(both, storageBoth);
  both$('course-tour-next').click();
  both$('course-tour-next').click();
  both$('course-tour-next').click();
  assert.equal(both$('study-files').classList.has('tour-target'), true);
  assert.equal(both$('study-topics').classList.has('tour-target'), true);
  assert.equal(both$('study-heading').classList.has('tour-target'), false);
  $('nav-study').top = 1300;
  $('workspace-language').listeners.get('change')();
  assert.equal($('nav-study').classList.has('tour-target'), false);
  $('course-tour-skip').click();
  assert.equal($('course-tour').open, false);
  assert.equal($('nav-study').classList.has('tour-target'), false);
  assert.equal($('course-tour-help').focused, true);
  const reload = workspace('ms');
  installCourseTour(reload, storage);
  assert.equal(reload.getElementById('course-tour').open, false);
  reload.getElementById('course-tour-help').click();
  assert.equal(reload.getElementById('course-tour').open, true);
  assert.equal(reload.getElementById('course-tour-title').textContent, 'Tambah bahan pertama');
});
