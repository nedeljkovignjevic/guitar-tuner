'use strict';

// ── Constants ─────────────────────────────────────────────────────────────────

const NOTE_NAMES   = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const GUITAR_NOTES = ['E2','A2','D3','G3','B3','E4'];
const STRING_FREQ  = { E2:82.41, A2:110.00, D3:146.83, G3:196.00, B3:246.94, E4:329.63 };

// ── Music helpers ─────────────────────────────────────────────────────────────

function freqToNote(freq) {
  const s    = 12 * Math.log2(freq / 440) + 69;
  const midi = Math.round(s);
  return {
    label: NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1),
    cents: Math.round((s - midi) * 100),
  };
}

function centsFrom(freq, target) {
  return Math.round(1200 * Math.log2(freq / target));
}

// ── YIN pitch detection ───────────────────────────────────────────────────────

function detectPitch(buf, sampleRate) {
  const W = buf.length >> 1;

  // Silence gate
  let rms = 0;
  for (let i = 0; i < W; i++) rms += buf[i] * buf[i];
  if (Math.sqrt(rms / W) < 0.02) return null;

  // Step 1 — difference function
  const diff = new Float32Array(W);
  for (let τ = 1; τ < W; τ++)
    for (let i = 0; i < W; i++) { const d = buf[i] - buf[i + τ]; diff[τ] += d * d; }

  // Step 2 — cumulative mean normalised difference (CMNDF)
  const cmnd = new Float32Array(W);
  cmnd[0] = 1;
  let runSum = 0;
  for (let τ = 1; τ < W; τ++) { runSum += diff[τ]; cmnd[τ] = diff[τ] * τ / runSum; }

  // Step 3 — first τ in guitar range (60–1400 Hz) below threshold
  const τMin = Math.ceil(sampleRate / 1400);
  const τMax = Math.floor(sampleRate / 60);
  let best = -1;
  for (let τ = τMin; τ <= τMax; τ++) {
    if (cmnd[τ] < 0.12) {
      while (τ + 1 <= τMax && cmnd[τ + 1] < cmnd[τ]) τ++;
      best = τ;
      break;
    }
  }
  if (best < 0) return null;

  // Step 4 — parabolic refinement
  if (best > 0 && best < W - 1) {
    const a = cmnd[best - 1], b = cmnd[best], c = cmnd[best + 1];
    const denom = a - 2 * b + c;
    if (denom !== 0) best += (a - c) / (2 * denom);
  }

  return sampleRate / best;
}

// ── Reference pluck ───────────────────────────────────────────────────────────

function playPluck(freq) {
  try {
    const ctx       = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const needClose = !audioCtx;
    const now       = ctx.currentTime;

    // Noise burst — pluck transient
    const nBuf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.018), ctx.sampleRate);
    const nd   = nBuf.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = (Math.random() * 2 - 1) * 0.25;
    const nSrc  = ctx.createBufferSource();
    nSrc.buffer = nBuf;
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.3, now);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.018);
    nSrc.connect(nGain).connect(ctx.destination);
    nSrc.start(now); nSrc.stop(now + 0.02);

    // Harmonic partials — [multiplier, peak gain, decay s]
    for (const [n, gain, decay] of [
      [1, 0.55, 2.4], [2, 0.24, 1.5], [3, 0.14, 1.0],
      [4, 0.07, 0.62], [5, 0.04, 0.38], [6, 0.02, 0.22],
    ]) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type            = 'sine';
      osc.frequency.value = freq * n * Math.sqrt(1 + 0.00012 * n * n);
      amp.gain.setValueAtTime(0, now);
      amp.gain.linearRampToValueAtTime(gain, now + 0.004);
      amp.gain.exponentialRampToValueAtTime(0.001, now + decay);
      osc.connect(amp).connect(ctx.destination);
      osc.start(now); osc.stop(now + decay + 0.05);
    }

    if (needClose) setTimeout(() => ctx.close().catch(() => {}), 2700);
  } catch (e) {
    console.warn('Pluck error:', e);
  }
}

// ── DOM refs ──────────────────────────────────────────────────────────────────

const noteNameEl  = document.getElementById('note-name');
const centsEl     = document.getElementById('cents-display');
const statusEl    = document.getElementById('status-info');
const needlePivot = document.getElementById('needle-pivot');
const toggleBtn   = document.getElementById('toggle-btn');
const autoCheck   = document.getElementById('auto-check');
const strBtns     = Object.fromEntries(
  GUITAR_NOTES.map(n => [n, document.getElementById(`btn-${n}`)])
);

// ── State ─────────────────────────────────────────────────────────────────────

let autoMode     = true;
let selectedNote = null;
let audioCtx     = null;
let analyser     = null;
let source       = null;
let stream       = null;
let rafId        = null;
let running      = false;
let smoothedFreq = null;

// ── Needle ────────────────────────────────────────────────────────────────────

function setNeedle(cents) {
  const deg = Math.max(-50, Math.min(50, cents)) / 50 * 82;
  needlePivot.setAttribute('transform', `translate(100,100) rotate(${deg})`);
}

// ── UI update ─────────────────────────────────────────────────────────────────

function clearBtnStates() {
  GUITAR_NOTES.forEach(n => strBtns[n].classList.remove('selected', 'off-tune', 'in-tune'));
}

function updateUI(freq) {
  if (!freq) {
    noteNameEl.textContent = '--';
    noteNameEl.className   = 'note-name';
    centsEl.textContent    = '';
    setNeedle(0);
    if (autoMode) clearBtnStates();
    return;
  }

  if (autoMode) {
    const { label, cents } = freqToNote(freq);
    const ok = Math.abs(cents) <= 5;
    noteNameEl.textContent = label;
    noteNameEl.className   = 'note-name ' + (ok ? 'in-tune' : 'off-tune');
    centsEl.textContent    = ok ? 'In tune' : `${cents > 0 ? '+' : ''}${cents} cents`;
    setNeedle(cents);
    clearBtnStates();
    if (strBtns[label]) strBtns[label].classList.add(ok ? 'in-tune' : 'off-tune');
    statusEl.textContent = ok ? 'In tune!' : (cents < 0 ? '▲ Tune up' : '▼ Tune down');
  } else {
    if (!selectedNote) { centsEl.textContent = 'Select a string'; return; }
    const cents  = centsFrom(freq, STRING_FREQ[selectedNote]);
    const ok     = Math.abs(cents) <= 5;
    const wayOff = Math.abs(cents) > 100;
    noteNameEl.textContent = selectedNote;
    noteNameEl.className   = 'note-name ' + (ok ? 'in-tune' : 'off-tune');
    centsEl.textContent    = wayOff ? 'Way off' : ok ? 'In tune' : `${cents > 0 ? '+' : ''}${cents} cents`;
    setNeedle(wayOff ? Math.sign(cents) * 50 : cents);
    strBtns[selectedNote].classList.remove('selected', 'off-tune', 'in-tune');
    strBtns[selectedNote].classList.add(ok ? 'in-tune' : 'off-tune');
    statusEl.textContent = ok ? 'In tune!' : (cents < 0 ? '▲ Tune up' : '▼ Tune down');
  }
}

// ── Mode toggle ───────────────────────────────────────────────────────────────

autoCheck.addEventListener('change', () => {
  autoMode     = autoCheck.checked;
  selectedNote = null;
  clearBtnStates();
  updateUI(null);
  if (!autoMode && !running) statusEl.textContent = 'Select a string';
});

// ── String buttons ────────────────────────────────────────────────────────────

GUITAR_NOTES.forEach(note => {
  strBtns[note].addEventListener('click', () => {
    if (!autoMode) playPluck(STRING_FREQ[note]);

    const btn = strBtns[note];
    btn.classList.remove('pulsing');
    void btn.offsetWidth;
    btn.classList.add('pulsing');
    btn.addEventListener('animationend', () => btn.classList.remove('pulsing'), { once: true });

    if (autoMode) return;

    if (selectedNote === note) {
      selectedNote = null;
      clearBtnStates();
      statusEl.textContent = running ? 'Listening…' : 'Select a string';
    } else {
      clearBtnStates();
      selectedNote = note;
      btn.classList.add('selected');
      statusEl.textContent = running ? `Tuning ${note}` : `${note} — tap Tune to start`;
    }
  });
});

// ── Audio pipeline ────────────────────────────────────────────────────────────

function tick() {
  rafId = requestAnimationFrame(tick);
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  const f = detectPitch(buf, audioCtx.sampleRate);
  if (f !== null) {
    smoothedFreq = smoothedFreq === null ? f : smoothedFreq * 0.82 + f * 0.18;
    updateUI(smoothedFreq);
  } else {
    smoothedFreq = null;
    updateUI(null);
  }
}

async function startTuner() {
  try {
    stream   = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize               = 2048;
    analyser.smoothingTimeConstant = 0;
    source   = audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);
    running  = true;
    toggleBtn.textContent = '● Listening';
    toggleBtn.classList.add('listening');
    statusEl.textContent  = autoMode ? 'Listening…'
                          : selectedNote ? `Tuning ${selectedNote}` : 'Select a string';
    tick();
  } catch {
    statusEl.textContent = 'Microphone access denied';
  }
}

toggleBtn.addEventListener('click', () => { if (!running) startTuner(); });

window.addEventListener('pagehide', () => {
  if (rafId)    cancelAnimationFrame(rafId);
  if (source)   source.disconnect();
  if (stream)   stream.getTracks().forEach(t => t.stop());
  if (audioCtx) audioCtx.close().catch(() => {});
});
