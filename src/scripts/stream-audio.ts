// stream-audio.ts — the live-stream audio engine shared by the home
// PlayerCard and the Web Player (/player/). It owns the <audio> element's
// play/stop cycle and the Web Audio analyser that writes --efm-bass / --efm-mid
// / --efm-high / --efm-energy on :root every frame so anything on the page can
// react to the music. UI (icons, labels) stays with the caller via onChange.
//
// The stream is live, so there is no seeking: play sets `src` to the stream
// URL plus a `?t=<now>` cache-buster (always the live edge, never a stale
// buffer) and stop clears `src` so the connection is released.
//
// An HLS (.m3u8) stream is played natively by the element. When it cannot play
// (no support, play() rejected, media error or end, or the position not moving
// for HLS_START_LIMIT_MS, added up over attempts, or HLS_FREEZE_LIMIT_MS once it
// has played) the engine moves to the MP3 fallback, once per attempt
// and without telling the listener, and stays on MP3 for the page session.
// Stop and autoplay refusal (NotAllowedError) never fall back.

/**
 * How long HLS may take to produce audio. It starts in about 0.6 s when it
 * works, so this leaves room for the playlists plus 4 s segments on a slow
 * link. MP3 gets no limit: some browsers need a minute to start it.
 */
export const HLS_START_LIMIT_MS = 10_000;

/**
 * How long HLS may stand still once it has played. A browser can stop getting
 * segments without ever firing `error`. Longer than the start limit (five
 * segments) so a short network dip does not cost the listener the HLS stream.
 */
export const HLS_FREEZE_LIMIT_MS = 20_000;

const isHls = (url: string): boolean => /\.m3u8($|\?)/.test(url);

export interface StreamEngineOptions {
  audio: HTMLAudioElement;
  /** Current stream URL — read on every play, so a picker can change it. */
  getStreamUrl: () => string;
  /** MP3 stream used when an HLS stream cannot play. */
  getFallbackUrl?: () => string;
  /** The stream actually being requested (without the cache-buster). */
  onSource?: (url: string) => void;
  /** Element that gets `.is-playing` (and loses it when the reaction stops). */
  card?: HTMLElement | null;
  /** Called whenever playback starts or stops. */
  onChange?: (playing: boolean) => void;
  /** Called when the stream (and any fallback) could not be started. */
  onPlayError?: (err: unknown) => void;
}

export interface StreamEngine {
  toggle: () => Promise<void>;
  play: () => Promise<void>;
  stop: () => void;
  /** Re-open the stream (e.g. after the quality picker changed) if playing. */
  restart: () => Promise<void>;
  isPlaying: () => boolean;
  /** Forget an earlier HLS failure (the listener picked HLS again). */
  retryHls: () => void;
}

export const createStreamEngine = (opts: StreamEngineOptions): StreamEngine => {
  const { audio, card } = opts;
  const root = document.documentElement;

  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let dataArr: Uint8Array<ArrayBuffer> | null = null;
  let rafId = 0;
  let playing = false;
  // Every start and stop takes a new number; anything that reports back with an
  // older one (a promise, a timer) is ignored.
  let attempt = 0;
  // Set while the current attempt is HLS with an MP3 to move to.
  let fallbackUrl = '';
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let position = 0;
  let hlsFailed = false;
  // Apple WebKit plays native HLS but gives Web Audio silence, and an element
  // cannot be taken back out of Web Audio once it has been routed in.
  const webKit = navigator.vendor === 'Apple Computer, Inc.';
  // Time HLS has spent connecting without the position ever moving, added up over
  // attempts so that stop and play cannot restart the start limit for ever.
  let unproven = 0;
  let connectingSince: number | undefined;
  const settle = () => {
    if (connectingSince !== undefined) unproven += Date.now() - connectingSince;
    connectingSince = undefined;
  };
  const forget = () => {
    unproven = 0;
    connectingSince = undefined;
  };
  const retryHls = () => { hlsFailed = false; forget(); };

  const setupAnalyser = async (): Promise<boolean> => {
    try {
      if (audioCtx) {
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        return true;
      }
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return false;
      audioCtx = new AC();
      if (audioCtx.state === 'suspended') await audioCtx.resume();

      const sourceNode = audioCtx.createMediaElementSource(audio);
      analyser = audioCtx.createAnalyser();
      // 256 bins gives us enough resolution for bass/mid/high splits while
      // keeping the per-frame copy cheap.
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.55;
      analyser.minDecibels = -85;
      analyser.maxDecibels = -10;
      dataArr = new Uint8Array(analyser.frequencyBinCount);
      sourceNode.connect(analyser);
      analyser.connect(audioCtx.destination);
      return true;
    } catch (err) {
      console.warn('[efm] Web Audio unavailable; reactions disabled', err);
      return false;
    }
  };

  // Per-frame tick — reads the FFT and writes four CSS variables on :root.
  // Bands split roughly:
  //   bass:  0 –  8% of bins  (kick + bass)
  //   mid:   8 – 35%          (vocals, snare, instruments)
  //   high: 35 – 100%         (cymbals, brightness)
  //   energy: average of all  (overall loudness)
  const tickReact = () => {
    if (analyser && dataArr) {
      analyser.getByteFrequencyData(dataArr);
      const n = dataArr.length;
      const bassEnd = Math.max(2, Math.floor(n * 0.08));
      const midEnd = Math.max(bassEnd + 2, Math.floor(n * 0.35));
      let bs = 0, md = 0, hi = 0, all = 0;
      for (let i = 0; i < n; i++) {
        const v = dataArr[i];
        all += v;
        if (i < bassEnd) bs += v;
        else if (i < midEnd) md += v;
        else hi += v;
      }
      root.style.setProperty('--efm-bass', ((bs / bassEnd) / 255).toFixed(3));
      root.style.setProperty('--efm-mid', ((md / (midEnd - bassEnd)) / 255).toFixed(3));
      root.style.setProperty('--efm-high', ((hi / (n - midEnd)) / 255).toFixed(3));
      root.style.setProperty('--efm-energy', ((all / n) / 255).toFixed(3));
    }
    rafId = requestAnimationFrame(tickReact);
  };

  const startReact = async () => {
    // Routing HLS through Web Audio would mute it here: no reactions instead.
    if (webKit && isHls(audio.src)) return;
    // Effects toggle (effects.ts) can disable all visual reactivity while the
    // music keeps playing. window.__efmFx is the live flag.
    const fx = (window as unknown as { __efmFx?: { on: boolean } }).__efmFx;
    if (fx && !fx.on) return;
    const ok = await setupAnalyser();
    if (!ok) return;
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tickReact);
  };
  const stopReact = () => {
    cancelAnimationFrame(rafId);
    // Reset all reactivity vars so the page settles back to its idle look.
    root.style.removeProperty('--efm-bass');
    root.style.removeProperty('--efm-mid');
    root.style.removeProperty('--efm-high');
    root.style.removeProperty('--efm-energy');
    if (card) card.classList.remove('is-playing');
  };

  audio.crossOrigin = 'anonymous';

  const setPlaying = (isPlaying: boolean) => {
    playing = isPlaying;
    if (card) card.classList.toggle('is-playing', isPlaying);
    opts.onChange?.(isPlaying);
  };

  const release = () => {
    settle();
    clearTimeout(stallTimer);
    fallbackUrl = '';
  };

  // Restarted each time the position moves; firing means HLS has stood still.
  const watch = (id: number, limit: number) => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      // Paused means someone stopped it from outside; leave it alone.
      if (id === attempt && !audio.paused) fallBack();
    }, limit);
  };

  const start = async (url: string, fallback: string): Promise<void> => {
    const id = ++attempt;
    release();
    opts.onSource?.(url);
    audio.src = url + (url.includes('?') ? '&' : '?') + 't=' + Date.now();
    position = 0;
    if (fallback) {
      fallbackUrl = fallback;
      connectingSince = Date.now();
      watch(id, HLS_START_LIMIT_MS - unproven);
    }
    try {
      await audio.play();
    } catch (err) {
      if (id !== attempt) return;
      const name = (err as { name?: string } | null)?.name;
      // Pause arrived before play() settled.
      if (name === 'AbortError') { clearTimeout(stallTimer); return; }
      // A refusal says nothing about HLS, so its time is not counted.
      if (name === 'NotAllowedError') connectingSince = undefined;
      if (!fallback || name === 'NotAllowedError') throw err;
      console.warn('[efm] HLS failed; using MP3', err);
      hlsFailed = true;
      return start(fallback, '');
    }
    if (id !== attempt) return;
    setPlaying(true);
    await startReact();
  };

  // HLS gave up outside play(): a media error, the end of a live stream, or a stall.
  const fallBack = () => {
    console.warn('[efm] HLS failed; using MP3', audio.error);
    hlsFailed = true;
    start(fallbackUrl, '').catch(failed);
  };

  const play = async () => {
    let url = opts.getStreamUrl();
    let fallback = isHls(url) ? opts.getFallbackUrl?.() || '' : '';
    const unusable = () =>
      hlsFailed || unproven >= HLS_START_LIMIT_MS ||
      !audio.canPlayType('application/vnd.apple.mpegurl') || (webKit && !!audioCtx);
    if (fallback && unusable()) {
      url = fallback;
      fallback = '';
    }
    await start(url, fallback);
  };

  const stop = () => {
    attempt++;
    release();
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    setPlaying(false);
    stopReact();
  };

  // A rejected play() (stream unreachable, autoplay policy, unsupported
  // format) releases the half-opened connection, resets the transport and
  // tells the caller, which shows a toast instead of failing silently.
  const failed = (err: unknown) => {
    console.warn('[efm] audio play failed', err);
    // MP3 failing too points at the network or station, so try HLS again.
    if ((err as { name?: string } | null)?.name !== 'NotAllowedError') retryHls();
    stop();
    opts.onSource?.(opts.getStreamUrl());
    opts.onPlayError?.(err);
  };

  const toggle = async () => {
    try {
      if (audio.paused) await play();
      else stop();
    } catch (err) {
      failed(err);
    }
  };

  const restart = async () => {
    // Also while still connecting, so a picker change is not lost.
    if (!playing && audio.paused) return;
    try {
      await play();
    } catch (err) {
      failed(err);
    }
  };

  // Events carry no attempt number. One queued by an earlier source finds the
  // element reset (no error, not ended) and is ignored.
  const lost = () => {
    if (fallbackUrl) { fallBack(); return; }
    setPlaying(false);
    stopReact();
  };
  audio.addEventListener('ended', () => { if (audio.ended) lost(); });
  audio.addEventListener('error', () => { if (audio.error) lost(); });
  // The position moving is the proof that HLS really plays.
  audio.addEventListener('timeupdate', () => {
    if (!fallbackUrl || audio.currentTime <= position) return;
    position = audio.currentTime;
    forget();
    watch(attempt, HLS_FREEZE_LIMIT_MS);
  });
  // Paused from outside the page: idle time is not connecting time. A pause event
  // queued by an earlier source finds the element playing again and is ignored.
  audio.addEventListener('pause', () => { if (audio.paused) settle(); });

  // Effects toggle flipped (effects.ts): stop writing FFT vars when off, and
  // resume if it's turned back on mid-playback. Music itself is unaffected.
  document.addEventListener('efm:fx-change', (e) => {
    const on = (e as CustomEvent<{ on?: boolean }>).detail?.on;
    if (!on) stopReact();
    else if (playing) startReact();
  });

  // Bridge for the Media Session API handlers (np-core.ts).
  window.__efmAudio = {
    play: () => { if (audio.paused) void toggle(); },
    pause: () => { if (!audio.paused) void toggle(); },
    el: audio,
  };

  return { toggle, play, stop, restart, retryHls, isPlaying: () => playing };
};
