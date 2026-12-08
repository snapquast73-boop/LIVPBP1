/* ============================================================================
 * alert-sound.js — the Replay Feed's alert sound.
 *
 * Requirements it is written to:
 *   - pleasant for all-day listening: a soft, filtered "raindrop" (a short
 *     pitch-dropping sine with a gentle attack), not a beep or a buzzer;
 *   - about three seconds long, with a quiet tail so back-to-back alerts blur
 *     into rain rather than machine-gun clicks;
 *   - one alert per new feed row, never one per poll;
 *   - testable on demand (the Sound toggle plays a preview the moment it is
 *     switched on, and the "Test" button replays it any time);
 *   - silent when the user has not enabled it, and never louder than the
 *     user's system volume (no gain above 1.0).
 *
 * Everything is synthesised with WebAudio: no audio file to download, no
 * licensing question, nothing to 404 on GitHub Pages. Browsers require a user
 * gesture before audio may start, which is why the first enable (a click) both
 * unlocks the context and plays the preview.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var STORAGE_KEY = 'livpbp_sound';

  // The rain bed: a soft cluster of drops. Times are seconds from the start;
  // the bed runs a touch over ~3 s once the last drop's tail is counted.
  var DROPS = [
    { at: 0.00, f: 1180, to: 690, gain: 0.130, decay: 0.55 },
    { at: 0.13, f: 1040, to: 620, gain: 0.085, decay: 0.48 },
    { at: 0.29, f: 1320, to: 760, gain: 0.070, decay: 0.42 },
    { at: 0.52, f: 940, to: 560, gain: 0.060, decay: 0.50 },
    { at: 0.78, f: 1240, to: 720, gain: 0.048, decay: 0.45 },
    { at: 1.06, f: 870, to: 520, gain: 0.042, decay: 0.55 },
    { at: 1.34, f: 1120, to: 650, gain: 0.034, decay: 0.45 },
    { at: 1.62, f: 990, to: 580, gain: 0.028, decay: 0.55 },
    { at: 1.95, f: 1260, to: 740, gain: 0.022, decay: 0.45 },
    { at: 2.28, f: 830, to: 500, gain: 0.018, decay: 0.60 },
    { at: 2.62, f: 1080, to: 640, gain: 0.014, decay: 0.50 },
  ];

  // Two low notes under the drops so the alert reads as a chime and carries
  // through background noise without being bright or piercing.
  var BODY = [
    { at: 0.02, f: 523.25, gain: 0.050, attack: 0.06, decay: 1.10 },
    { at: 0.34, f: 392.00, gain: 0.045, attack: 0.08, decay: 1.30 },
  ];

  var LENGTH_S = 3.0;

  var ctx = null;
  var enabled = false;
  var lastPlayedAt = 0;
  var listeners = [];

  function readPref() {
    try {
      return global.localStorage && localStorage.getItem(STORAGE_KEY) === '1';
    } catch (err) {
      return false;
    }
  }

  function writePref(on) {
    try {
      if (global.localStorage) localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
    } catch (err) { /* private mode: the in-memory flag still works */ }
  }

  function audioContext() {
    var Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return null;
    if (!ctx) {
      try {
        ctx = new Ctx();
      } catch (err) {
        console.warn('AlertSound: WebAudio unavailable', err);
        return null;
      }
    }
    if (ctx.state === 'suspended') {
      try { ctx.resume(); } catch (err) { /* ignore */ }
    }
    return ctx;
  }

  function scheduleDrop(c, start, drop) {
    var osc = c.createOscillator();
    var gain = c.createGain();
    var band = c.createBiquadFilter();
    var at = start + drop.at;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(drop.f, at);
    // The "drop": the pitch falls as the sound fades, which is what makes a
    // short sine read as water rather than as a note.
    osc.frequency.exponentialRampToValueAtTime(drop.to, at + drop.decay * 0.8);

    band.type = 'lowpass';
    band.frequency.setValueAtTime(2600, at);
    band.Q.value = 0.7;

    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(drop.gain, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + drop.decay);

    osc.connect(band).connect(gain).connect(c.destination);
    osc.start(at);
    osc.stop(at + drop.decay + 0.05);
    return { osc: osc, at: at };
  }

  function scheduleBody(c, start, note) {
    var osc = c.createOscillator();
    var gain = c.createGain();
    var at = start + note.at;
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(note.f, at);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(note.gain, at + note.attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + note.attack + note.decay);
    osc.connect(gain).connect(c.destination);
    osc.start(at);
    osc.stop(at + note.attack + note.decay + 0.05);
    return { osc: osc, at: at };
  }

  /** Play the ~3 s raindrop. Returns true when it actually sounded. */
  function play(options) {
    var opts = options || {};
    var preview = opts.preview === true;
    if (!preview && !enabled) return false;
    var c = audioContext();
    if (!c) return false;
    try {
      var start = c.currentTime + 0.03;
      DROPS.forEach(function (drop) { scheduleDrop(c, start, drop); });
      BODY.forEach(function (note) { scheduleBody(c, start, note); });
      lastPlayedAt = Date.now();
      return true;
    } catch (err) {
      console.warn('AlertSound: could not play the alert', err);
      return false;
    }
  }

  function setEnabled(on) {
    enabled = on === true;
    writePref(enabled);
    listeners.forEach(function (fn) {
      try { fn(enabled); } catch (err) { console.warn(err); }
    });
    return enabled;
  }

  function toggle() {
    var next = setEnabled(!enabled);
    if (next) play(); // the click doubles as the audio unlock + preview
    return next;
  }

  function on(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  enabled = readPref();

  global.AlertSound = {
    play: play,
    toggle: toggle,
    setEnabled: setEnabled,
    isEnabled: function () { return enabled; },
    onChange: on,
    LENGTH_S: LENGTH_S,
    STORAGE_KEY: STORAGE_KEY,
  };
})(window);
