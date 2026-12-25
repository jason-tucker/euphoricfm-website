// HLS-first playback with the one-shot MP3 fallback (src/scripts/stream-audio.ts),
// plus the Web Player's picker/download rules (src/lib/player-data.ts). The
// engine runs from source against a fake <audio> element.
//
//   node --test test/stream-fallback.test.mjs

import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { createStreamEngine } from '../src/scripts/stream-audio.ts';
import * as playerData from '../src/lib/player-data.ts';
import { site } from '../src/site.config.ts';

const HLS = 'https://euphoric.fm/hls/euphoricfm/live.m3u8';
const MP3 = 'https://euphoric.fm/listen/euphoricfm/radio.mp3';
const LIMIT = 10_000;
const MIDPLAY_LIMIT = 20_000;

const flush = () => new Promise((r) => setImmediate(r));
const domError = (name) => Object.assign(new Error(name), { name });

// Just enough of HTMLMediaElement: assigning src aborts the pending play()
// and clears error/currentTime, as the media load algorithm does.
class FakeAudio {
  canPlay = 'maybe';
  paused = true;
  ended = false;
  error = null;
  currentTime = 0;
  plays = [];
  #src = '';
  #listeners = {};
  get src() { return this.#src; }
  set src(v) {
    this.#abort();
    Object.assign(this, { paused: true, ended: false, error: null, currentTime: 0 });
    this.#src = v;
  }
  removeAttribute() { this.src = ''; }
  load() {}
  canPlayType() { return this.canPlay; }
  addEventListener(name, fn) { (this.#listeners[name] ||= []).push(fn); }
  emit(name) { for (const fn of this.#listeners[name] || []) fn({ type: name }); }
  play() {
    this.paused = false;
    return new Promise((resolve, reject) => this.plays.push({ src: this.#src, resolve, reject, done: false }));
  }
  pause() { this.#abort(); this.paused = true; }
  #abort() {
    for (const p of this.plays) if (!p.done) { p.done = true; p.reject(domError('AbortError')); }
  }
  get last() { return this.plays.at(-1); }
  /** The stream each play() call asked for, without the cache-buster. */
  get asked() { return this.plays.map((p) => p.src.replace(/\?t=\d+$/, '')); }
  async succeed() { this.last.done = true; this.last.resolve(); await flush(); }
  async reject(name) { this.last.done = true; this.last.reject(domError(name)); await flush(); }
  advance(t = 0.3) { this.currentTime = t; this.emit('timeupdate'); }
  async mediaError() { this.error = { code: 4 }; this.emit('error'); await flush(); }
}

let captured = 0;
class FakeAudioContext {
  state = 'running';
  destination = {};
  createMediaElementSource() { captured++; return { connect() {} }; }
  createAnalyser() { return { connect() {}, frequencyBinCount: 128, getByteFrequencyData() {} }; }
}

const setup = ({ vendor = 'Google Inc.', chosen = HLS } = {}) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  captured = 0;
  const fxListeners = [];
  globalThis.window = { AudioContext: FakeAudioContext };
  globalThis.document = {
    documentElement: { style: { setProperty() {}, removeProperty() {} } },
    addEventListener: (_n, fn) => fxListeners.push(fn),
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  Object.defineProperty(globalThis, 'navigator', { value: { vendor }, configurable: true });
  const audio = new FakeAudio();
  const state = { chosen, errors: [], sources: [], playing: false };
  const engine = createStreamEngine({
    audio,
    getStreamUrl: () => state.chosen,
    getFallbackUrl: () => MP3,
    onSource: (url) => state.sources.push(url),
    onChange: (p) => { state.playing = p; },
    onPlayError: (e) => state.errors.push(e.name),
  });
  const press = async () => { void engine.toggle(); await flush(); };
  const fx = (on) => { for (const fn of fxListeners) fn({ detail: { on } }); return flush(); };
  return { audio, engine, state, press, fx };
};
afterEach(() => mock.timers.reset());

const tick = async (ms) => { mock.timers.tick(ms); await flush(); };

test('config: HLS is the live playlist, MP3 stays the direct stream', () => {
  assert.equal(site.azuracast.hlsUrl, HLS);
  assert.equal(site.azuracast.streamUrl, MP3);
});

test('HLS is requested first and stays when it plays', async () => {
  const { audio, state, press } = setup();
  await press();
  await audio.succeed();
  for (let i = 1; i <= 6; i++) { audio.advance(i * 5); await tick(5000); }
  assert.deepEqual(audio.asked, [HLS]);
  assert.equal(state.playing, true);
  assert.deepEqual(state.errors, []);
});

test('fallback: canPlayType is empty', async () => {
  const { audio, state, press } = setup();
  audio.canPlay = '';
  await press();
  assert.deepEqual(audio.asked, [MP3]);
  assert.equal(state.sources.at(-1), MP3);
});

for (const [name, fail] of [
  ['play() rejects', (a) => a.reject('NotSupportedError')],
  ['an error event, then the rejection', async (a) => { const old = a.last; await a.mediaError(); old.reject(domError('NotSupportedError')); await flush(); }],
  ['a stall: play() never settles', () => tick(LIMIT)],
  ['a stall: play() resolves but time never moves', async (a) => { await a.succeed(); await tick(LIMIT); }],
  ['an error after playback began', async (a) => { await a.succeed(); a.advance(); await a.mediaError(); }],
  ['the live stream ending', async (a) => { await a.succeed(); a.advance(); a.ended = true; a.emit('ended'); await flush(); }],
]) {
  test(`fallback: ${name} moves to MP3 exactly once, with no toast`, async () => {
    const { audio, state, press } = setup();
    await press();
    await fail(audio);
    assert.deepEqual(audio.asked, [HLS, MP3]);
    // MP3 can take a minute to start: no short limit, no second fallback.
    await tick(LIMIT * 9);
    assert.deepEqual(audio.asked, [HLS, MP3]);
    await audio.succeed();
    assert.equal(state.playing, true);
    assert.equal(state.sources.at(-1), MP3);
    assert.deepEqual(state.errors, []);
  });
}

test('the stall limit is not early', async () => {
  const { audio, press } = setup();
  await press();
  await tick(LIMIT - 1);
  assert.deepEqual(audio.asked, [HLS]);
});

// Seen in a real browser: segments stop arriving, no error event ever fires.
test('fallback: playback freezes after it began, with no error event', async () => {
  const { audio, state, press } = setup();
  await press();
  await audio.succeed();
  for (let i = 1; i <= 30; i++) { audio.advance(i); await tick(1000); }
  assert.deepEqual(audio.asked, [HLS], 'steady playback is left alone');
  audio.emit('timeupdate'); // the position no longer moves
  await tick(MIDPLAY_LIMIT - 1001);
  assert.deepEqual(audio.asked, [HLS]);
  await tick(1);
  assert.deepEqual(audio.asked, [HLS, MP3]);
  await audio.succeed();
  assert.equal(state.playing, true);
  assert.deepEqual(state.errors, []);
});

test('a pause from outside the page is not a freeze', async () => {
  const { audio, press } = setup();
  await press();
  await audio.succeed();
  audio.advance();
  audio.pause();
  await tick(MIDPLAY_LIMIT * 2);
  assert.deepEqual(audio.asked, [HLS]);
});

test('a failed HLS is remembered for the page session; retryHls() forgets it', async () => {
  const { audio, engine, press } = setup();
  await press();
  await audio.reject('NotSupportedError');
  await audio.succeed();
  await press(); // stop
  await press();
  assert.deepEqual(audio.asked, [HLS, MP3, MP3]);
  await press();
  engine.retryHls();
  await press();
  assert.equal(audio.asked.at(-1), HLS);
});

test('NotAllowedError never falls back', async () => {
  const { audio, state, press } = setup();
  await press();
  await audio.reject('NotAllowedError');
  await tick(LIMIT * 2);
  assert.deepEqual(audio.asked, [HLS]);
  assert.deepEqual(state.errors, ['NotAllowedError']);
  await press();
  assert.equal(audio.asked.at(-1), HLS, 'not remembered as an HLS failure');
});

test('stop during start: no fallback, no toast', async () => {
  const { audio, state, press } = setup();
  await press();
  await press(); // stop (also the second half of a double click)
  await tick(LIMIT * 2);
  assert.deepEqual(audio.asked, [HLS]);
  assert.equal(state.playing, false);
  assert.deepEqual(state.errors, []);
});

test('stop, then a late error / ended / timer from that attempt does nothing', async () => {
  const { audio, engine, state, press } = setup();
  await press();
  await audio.succeed();
  engine.stop();
  audio.emit('error');
  audio.emit('ended');
  await tick(LIMIT * 2);
  assert.deepEqual(audio.asked, [HLS]);
  assert.equal(state.playing, false);
});

test('restart and triple click: an old attempt cannot move the new one', async () => {
  const { audio, state, press } = setup();
  await press();
  await tick(LIMIT / 2);
  await press(); // stop
  await tick(2000);
  await press(); // play again, with half the limit left
  await tick(LIMIT / 2 - 2000); // the first attempt's deadline
  assert.deepEqual(audio.asked, [HLS, HLS]);
  audio.emit('error'); // queued by the old source: no error on the element now
  await flush();
  assert.deepEqual(audio.asked, [HLS, HLS]);
  await tick(2000);
  assert.deepEqual(audio.asked, [HLS, HLS, MP3]);
  assert.deepEqual(state.errors, []);
});

test('picking MP3 while HLS is still starting switches, and HLS rules stop applying', async () => {
  const { audio, engine, state, press } = setup();
  await press();
  state.chosen = MP3;
  void engine.restart();
  await flush();
  assert.deepEqual(audio.asked, [HLS, MP3], 'at once, not by the stall limit');
  await tick(LIMIT * 2);
  assert.deepEqual(audio.asked, [HLS, MP3]);
  assert.deepEqual(state.errors, []);
});

test('MP3 failing too: one toast, and HLS is tried again next time', async () => {
  const { audio, state, press } = setup();
  await press();
  await audio.reject('NotSupportedError');
  await audio.mediaError();
  await audio.reject('NotSupportedError');
  assert.deepEqual(audio.asked, [HLS, MP3]);
  assert.deepEqual(state.errors, ['NotSupportedError']);
  assert.equal(state.playing, false);
  assert.equal(state.sources.at(-1), HLS, 'the picker goes back to the choice');
  await press();
  assert.equal(audio.asked.at(-1), HLS);
});

test('a chosen MP3 behaves as before: no stall limit', async () => {
  const { audio, press } = setup({ chosen: MP3 });
  await press();
  await tick(LIMIT * 12);
  assert.deepEqual(audio.asked, [MP3]);
});

test('Apple WebKit: HLS is not routed through Web Audio; MP3 still is', async () => {
  const { audio, state, press } = setup({ vendor: 'Apple Computer, Inc.' });
  await press();
  await audio.succeed();
  audio.advance();
  assert.equal(captured, 0);
  await audio.mediaError();
  await audio.succeed();
  assert.equal(captured, 1);
  // The element can't be released again, so HLS would now be silent.
  await press();
  state.chosen = HLS;
  await press();
  assert.equal(audio.asked.at(-1), MP3);
});

test('Apple WebKit: once audio is captured, choosing HLS again still requests MP3', async () => {
  const { audio, engine, state, press } = setup({ vendor: 'Apple Computer, Inc.', chosen: MP3 });
  await press();
  await audio.succeed();
  assert.equal(captured, 1);
  state.chosen = HLS;
  engine.retryHls();
  void engine.restart();
  await flush();
  assert.deepEqual(audio.asked, [MP3, MP3]);
});

test('Apple WebKit: turning effects on during HLS does not capture the audio', async () => {
  const { audio, press, fx } = setup({ vendor: 'Apple Computer, Inc.' });
  await press();
  await audio.succeed();
  await fx(false);
  await fx(true);
  assert.equal(captured, 0);
});

test('a pause before play() settles: no fallback, no toast', async () => {
  const { audio, state, press } = setup();
  await press();
  audio.pause();
  await flush();
  await tick(LIMIT * 2);
  assert.deepEqual(audio.asked, [HLS]);
  assert.deepEqual(state.errors, []);
});

test('hanging HLS: connecting time adds up over stop and play', async () => {
  const { audio, state, press } = setup();
  await press();
  await tick(8000);
  await press(); // stop
  await tick(LIMIT * 6); // stopped time does not count
  assert.deepEqual(audio.asked, [HLS]);
  await press();
  await tick(LIMIT - 8001);
  assert.deepEqual(audio.asked, [HLS, HLS]);
  await tick(1);
  assert.deepEqual(audio.asked, [HLS, HLS, MP3]);
  await press(); // stop
  await press();
  assert.equal(audio.asked.at(-1), MP3);
  assert.deepEqual(state.errors, []);
});

test('the limit already used up: the next play goes straight to MP3', async () => {
  const { audio, press } = setup();
  await press();
  mock.timers.setTime(LIMIT); // a late timer: time passes, nothing fires
  await press(); // stop
  await press();
  assert.deepEqual(audio.asked, [HLS, MP3]);
});

// 8 s of hanging, then something that must give the next attempt the full limit.
for (const [name, between] of [
  ['the position moving', async ({ audio, press }) => { await press(); await audio.succeed(); audio.advance(); await press(); }],
  ['retryHls()', async ({ engine }) => engine.retryHls()],
  ['MP3 failing too', async ({ audio, press }) => { await press(); await tick(LIMIT); await audio.reject('NotSupportedError'); }],
]) {
  test(`connecting time starts over after ${name}`, async () => {
    const ctx = setup();
    await ctx.press();
    await tick(8000);
    await ctx.press(); // stop
    await between(ctx);
    await ctx.press();
    await tick(LIMIT - 1);
    assert.equal(ctx.audio.asked.at(-1), HLS);
  });
}

test('time before an autoplay refusal does not count', async () => {
  const { audio, press } = setup();
  await press();
  await tick(8000);
  await audio.reject('NotAllowedError');
  await press();
  await tick(LIMIT - 1);
  assert.deepEqual(audio.asked, [HLS, HLS]);
});

test('time spent paused from outside the page does not count', async () => {
  const { audio, press } = setup();
  await press();
  await audio.succeed();
  await tick(1000);
  audio.pause();
  audio.emit('pause');
  await tick(LIMIT * 6);
  await press();
  await tick(LIMIT - 1001);
  assert.deepEqual(audio.asked, [HLS, HLS]);
});

test('quick double clicks do not push healthy HLS to MP3', async () => {
  const { audio, press } = setup();
  for (let i = 0; i < 10; i++) { await press(); await tick(200); await press(); }
  await press();
  assert.equal(audio.asked.at(-1), HLS);
});

test('other browsers route HLS through Web Audio', async () => {
  const { audio, press } = setup();
  await press();
  await audio.succeed();
  assert.equal(captured, 1);
});

test('picker: HLS first and default, a saved MP3 pick is kept, plain labels', () => {
  const { pickerOptions, resolveStream } = playerData;
  const mount = { url: MP3, label: 'MP3 · 128k', name: 'EuphoricFM Radio', isDefault: true };
  const opts = pickerOptions(HLS, [mount], site.player.streams);
  assert.deepEqual(opts.map((o) => [o.url, o.text]), [[HLS, site.player.streams.hls], [MP3, site.player.streams.mp3]]);
  for (const o of opts) assert.doesNotMatch(o.text, /HLS|m3u8|\d+k/);
  assert.equal(resolveStream(null, opts), HLS);
  assert.equal(resolveStream(HLS, opts), HLS);
  assert.equal(resolveStream(MP3, opts), MP3);
  assert.equal(resolveStream('https://euphoric.fm/listen/euphoricfm/gone.mp3', opts), HLS);
  const two = pickerOptions(HLS, [mount, { ...mount, url: `${MP3}2`, label: 'AAC · 64k', name: 'Low' }], site.player.streams);
  assert.deepEqual(two.map((o) => o.text), [site.player.streams.hls, 'MP3 · 128k — EuphoricFM Radio', 'AAC · 64k — Low']);
});

test('playlist files stay MP3', () => {
  const mounts = playerData.streamOptions([{ url: MP3, format: 'mp3', bitrate: 128, name: 'R', is_default: true }], 'https://euphoric.fm');
  assert.doesNotMatch(playerData.buildPls('E', mounts) + playerData.buildM3u('E', mounts), /m3u8/);
});
