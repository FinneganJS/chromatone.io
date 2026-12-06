// Chromatone — syncs pitch and color.
// Note data (names, hues, keys) comes from the Rails Note model via data attributes.
(() => {
  const app = document.getElementById("app");
  if (!app) return;

  const NOTES = JSON.parse(app.dataset.notes);
  const OCTAVES = JSON.parse(app.dataset.octaves);
  const PALETTES = JSON.parse(app.dataset.palettes); // mapping -> octave -> [12 x {bg, ink, neutral}]
  const INSTRUMENTS = Object.fromEntries(JSON.parse(app.dataset.instruments).map((i) => [i.key, i]));
  const MIN_OCT = OCTAVES[0];
  const MAX_OCT = OCTAVES[OCTAVES.length - 1];

  const state = {
    octave: parseInt(app.dataset.defaultOctave, 10),
    mapping: "chromatic",
    wave: "soft",
    hideNames: false,
    mode: "play",
    shade: false,
    voices: new Map(), // id -> { semitone, octave, nodes }
    order: [],         // ids in the order they started
  };

  // ---------- color ----------
  // All colors are computed by the Rails Note model; JS only looks them up.
  // Each note is one color in every octave unless "Shade by octave" is on.
  const BASE_OCT = parseInt(app.dataset.defaultOctave, 10);
  let onRepaint = null; // set by the chords view so it follows the color map
  const swatch = (semitone, octave, mapping = state.mapping) =>
    PALETTES[mapping][state.shade ? Math.min(Math.max(octave, OCTAVES[0]), OCTAVES[OCTAVES.length - 1]) : BASE_OCT][semitone];
  const colorFor = (semitone, octave) => swatch(semitone, octave).bg;
  const inkFor = (semitone, octave) => swatch(semitone, octave).ink;
  const glowFor = (semitone, octave) => {
    const sw = swatch(semitone, octave);
    return sw.neutral === "black" ? "rgba(255,255,255,0.18)" : `${sw.bg}99`;
  };

  const frequency = (semitone, octave) => 440 * 2 ** (((octave + 1) * 12 + semitone - 69) / 12);

  // ---------- audio ----------
  let ctx, master;
  function audio() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      master = ctx.createGain();
      master.gain.value = 0.5;
      master.connect(comp).connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume();
    return ctx;
  }

  const PATCHES = {
    soft:   { partials: [["triangle", 1, 1], ["sine", 2, 0.18]], cutoff: 2600, attack: 0.012, decay: 0.5, sustain: 0.55, release: 0.7 },
    bright: { partials: [["sawtooth", 1, 0.6], ["sawtooth", 1.004, 0.4]], cutoff: 3400, attack: 0.006, decay: 0.35, sustain: 0.45, release: 0.5 },
    organ:  { partials: [["sine", 1, 1], ["sine", 2, 0.5], ["sine", 3, 0.28], ["sine", 4, 0.12]], cutoff: 6000, attack: 0.02, decay: 0.1, sustain: 0.85, release: 0.25 },
  };

  function startSynth(freq) {
    const ac = audio();
    const p = PATCHES[state.wave];
    const now = ac.currentTime;
    const env = ac.createGain();
    const filter = ac.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = Math.min(p.cutoff + freq * 2, 12000);
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.32, now + p.attack);
    env.gain.exponentialRampToValueAtTime(0.32 * p.sustain, now + p.attack + p.decay);
    filter.connect(env).connect(master);
    const oscs = p.partials.map(([type, mult, level]) => {
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.type = type;
      o.frequency.value = freq * mult;
      g.gain.value = level;
      o.connect(g).connect(filter);
      o.start(now);
      return o;
    });
    return { env, oscs, release: p.release };
  }

  // ---------- sampled instruments ----------
  // Each instrument has recordings of C, Eb, Gb, A in octaves 1–7. Any note is the
  // nearest recording, retuned with playbackRate (never more than one semitone).
  const SAMPLE_SEMIS = [0, 3, 6, 9];
  const buffers = new Map(); // "folder/Eb4" -> Promise<AudioBuffer|null>

  function sampleFor(semitone, octave) {
    const midi = (octave + 1) * 12 + semitone;
    let best = null;
    for (let o = Math.max(1, octave - 1); o <= Math.min(7, octave + 1); o++) {
      SAMPLE_SEMIS.forEach((s, i) => {
        const m = (o + 1) * 12 + s;
        if (!best || Math.abs(m - midi) < Math.abs(best.midi - midi)) best = { midi: m, file: `${["C", "Eb", "Gb", "A"][i]}${o}` };
      });
    }
    return { file: best.file, rate: 2 ** ((midi - best.midi) / 12) };
  }

  function loadBuffer(inst, file) {
    const key = `${inst.folder}/${file}`;
    if (!buffers.has(key)) {
      const ac = audio();
      buffers.set(key, fetch(`samples/${key}.mp3`)
        .then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
        .then((b) => ac.decodeAudioData(b))
        .catch(() => null));
    }
    return buffers.get(key);
  }

  function preload(inst) {
    if (inst.group !== "sampled") return Promise.resolve();
    const jobs = [];
    for (let o = 1; o <= 7; o++) inst.sampleNotes.forEach((n) => jobs.push(loadBuffer(inst, `${n}${o}`)));
    return Promise.all(jobs);
  }

  function startSample(inst, semitone, octave) {
    const ac = audio();
    const { file, rate } = sampleFor(semitone, octave);
    const voice = { env: ac.createGain(), oscs: [], release: inst.release, stopped: false };
    voice.env.gain.value = 0.0001;
    voice.env.connect(master);
    loadBuffer(inst, file).then((buf) => {
      if (voice.stopped) return;
      if (!buf) { // sample missing: fall back to the soft synth so the pad still sounds
        const s = startSynthWith("soft", frequency(semitone, octave));
        Object.assign(voice, s);
        return;
      }
      const now = ac.currentTime;
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = rate;
      src.connect(voice.env);
      voice.env.gain.setValueAtTime(0.0001, now);
      voice.env.gain.exponentialRampToValueAtTime(0.9 * inst.gain, now + 0.006);
      src.start(now);
      voice.oscs.push(src);
    });
    return voice;
  }

  function startSynthWith(wave, freq) {
    const prev = state.wave;
    state.wave = wave;
    try { return startSynth(freq); } finally { state.wave = prev; }
  }

  function startTone(semitone, octave) {
    const inst = INSTRUMENTS[state.wave];
    if (inst && inst.group === "sampled") return startSample(inst, semitone, octave);
    return startSynth(frequency(semitone, octave));
  }

  function stopTone(nodes) {
    nodes.stopped = true;
    if (!ctx) return;
    const now = ctx.currentTime;
    nodes.env.gain.cancelScheduledValues(now);
    nodes.env.gain.setValueAtTime(Math.max(nodes.env.gain.value, 0.0001), now);
    nodes.env.gain.exponentialRampToValueAtTime(0.0001, now + nodes.release);
    nodes.oscs.forEach((o) => { try { o.stop(now + nodes.release + 0.05); } catch (_) {} });
  }

  // ---------- voices ----------
  // row = which full-map row should light up. Normally the note's own octave; the
  // keyboard's top C (and the map's right-hand C column) belong to the row below.
  function noteOn(id, semitone, octave, row = octave) {
    if (state.voices.has(id)) return;
    const nodes = startTone(semitone, octave);
    state.voices.set(id, { semitone, octave, row, nodes });
    state.order.push(id);
    renderStage();
    markActive();
  }

  function noteOff(id) {
    const v = state.voices.get(id);
    if (!v) return;
    stopTone(v.nodes);
    state.voices.delete(id);
    state.order = state.order.filter((x) => x !== id);
    renderStage(v);
    markActive();
  }

  function playFor(semitone, octave, ms = 600, row = octave) {
    const id = `auto-${semitone}-${octave}-${performance.now()}`;
    noteOn(id, semitone, octave, row);
    setTimeout(() => noteOff(id), ms);
  }

  // ---------- stage ----------
  const stage = document.getElementById("stage");
  const bands = document.getElementById("stage-bands");
  const idle = document.getElementById("stage-idle");
  const readout = document.getElementById("stage-readout");
  const rNote = document.getElementById("readout-note");
  const rOct = document.getElementById("readout-octave");
  const rFreq = document.getElementById("readout-freq");
  const rColor = document.getElementById("readout-color");
  const idleTitle = document.querySelector(".idle-title");
  const idleHint = document.querySelector(".idle-hint");
  const IDLE_PLAY = [idleTitle.textContent, idleHint.innerHTML];
  const meter = document.getElementById("octave-meter");
  let lastShown = null;

  function renderStage(released) {
    const active = state.order.map((id) => state.voices.get(id));

    // One band per sounding note, so chords show as side-by-side colors.
    const existing = new Map([...bands.children].filter((el) => el.dataset.id).map((el) => [el.dataset.id, el]));
    state.order.forEach((id) => {
      if (existing.has(id)) { existing.delete(id); return; }
      const v = state.voices.get(id);
      const el = document.createElement("div");
      el.className = "band";
      el.dataset.id = id;
      el.style.background = colorFor(v.semitone, v.octave);
      bands.appendChild(el);
      requestAnimationFrame(() => el.classList.add("on"));
    });
    existing.forEach((el) => {
      el.dataset.id = ""; // detach so a quick re-press of the same note gets a fresh band
      el.classList.remove("on");
      el.classList.add("off");
      setTimeout(() => el.remove(), 650);
    });

    const top = active[active.length - 1] || null;
    if (top) {
      lastShown = top;
      idle.hidden = true;
      readout.hidden = false;
      const n = NOTES[top.semitone];
      const names = active.map((v) => NOTES[v.semitone].name + v.octave);
      const cl = state.chordLabel && active.length > 1 ? state.chordLabel : null;
      rNote.textContent = state.hideNames ? "?" : (cl ? cl.symbol : (active.length > 1 ? names.join(" ") : n.name));
      rOct.textContent = state.hideNames || active.length > 1 ? "" : top.octave;
      rFreq.textContent = state.hideNames ? "Name that color" : (cl ? cl.notes : active.length > 1 ? `${active.length} notes` : `${frequency(top.semitone, top.octave).toFixed(2)} Hz`);
      rColor.textContent = state.hideNames || active.length > 1 ? "" : swatch(top.semitone, top.octave).label;
      rColor.hidden = !rColor.textContent;
      stage.style.setProperty("--ink", inkFor(active[0].semitone, active[0].octave)); // readout sits on the leftmost band
      readout.classList.toggle("chord", active.length > 1);
      stage.style.setProperty("--glow", glowFor(top.semitone, top.octave));
      document.body.style.setProperty("--tint", colorFor(top.semitone, top.octave));
      stage.classList.add("live");
      paintMeter(top);
    } else {
      stage.classList.remove("live");
      // Leave the last answer up briefly when names are hidden; reveal on release.
      if (state.hideNames && lastShown) {
        rNote.textContent = NOTES[lastShown.semitone].name;
        rOct.textContent = lastShown.octave;
        rFreq.textContent = `${frequency(lastShown.semitone, lastShown.octave).toFixed(2)} Hz`;
      }
      readout.style.color = "";
      paintMeter(null);
    }
  }

  function paintMeter(top) {
    [...meter.children].forEach((li) => {
      const o = parseInt(li.dataset.octave, 10);
      const lit = top ? o === top.octave : o === state.octave;
      li.classList.toggle("lit", lit);
      li.style.background = lit ? colorFor(top ? top.semitone : 0, o) : "";
      li.style.color = lit ? inkFor(top ? top.semitone : 0, o) : "";
      if (!top) li.style.background = lit ? "var(--surface-3)" : "";
    });
  }

  // ---------- keys & atlas ----------
  const keys = [...document.querySelectorAll(".key")];
  const cells = [...document.querySelectorAll(".cell")];
  const frets = [...document.querySelectorAll(".fret")];
  const answers = [...document.querySelectorAll(".answer")];
  const keyOct = (k) => state.octave + (parseInt(k.dataset.offset, 10) || 0); // high C sits one octave up

  function paintKeys() {
    if (onRepaint) onRepaint();
    keys.forEach((k) => {
      const s = parseInt(k.dataset.semitone, 10), o = Math.min(keyOct(k), OCTAVES[OCTAVES.length - 1]);
      k.style.setProperty("--c", colorFor(s, o));
      k.style.setProperty("--ink", inkFor(s, o));
      k.dataset.neutral = swatch(s, o).neutral || "";
    });
    cells.forEach((c) => {
      const sw = swatch(parseInt(c.dataset.semitone, 10), parseInt(c.dataset.octave, 10));
      c.style.background = sw.bg;
      c.dataset.neutral = sw.neutral || "";
    });
    frets.forEach((f) => {
      const sw = swatch(parseInt(f.dataset.semitone, 10), parseInt(f.dataset.octave, 10));
      f.style.setProperty("--c", sw.bg);
      f.style.setProperty("--ink", sw.ink);
      f.dataset.neutral = sw.neutral || "";
    });
    document.querySelectorAll(".atlas-col[data-semitone]").forEach((h) => {
      h.querySelector("small").textContent = swatch(parseInt(h.dataset.semitone, 10), BASE_OCT).label;
    });
    answers.forEach((a) => {
      const sw = swatch(parseInt(a.dataset.semitone, 10), state.octave);
      a.style.setProperty("--c", sw.bg);
      a.style.setProperty("--ink", sw.ink);
      a.dataset.neutral = sw.neutral || "";
      a.querySelector(".answer-name").textContent = sw.label;
      a.setAttribute("aria-label", sw.label);
    });
    document.querySelectorAll(".octave-value").forEach((el) => { el.textContent = state.octave; });
    paintMeter(state.order.length ? state.voices.get(state.order.at(-1)) : null);
  }

  function markActive() {
    const sounding = [...state.voices.values()];
    // A pressed key or fret shows which octave it is.
    const tagOct = (el, on, o) => { el.classList.toggle("down", on); if (on) el.dataset.oct = o; else delete el.dataset.oct; };
    keys.forEach((k) => {
      const s = parseInt(k.dataset.semitone, 10), o = keyOct(k);
      const on = sounding.some((v) => v.semitone === s && v.octave === o);
      k.classList.toggle("down", on);
      const nm = k.querySelector(".key-name");
      if (on) nm.dataset.oct = o; else delete nm.dataset.oct;
    });
    cells.forEach((c) => {
      const s = parseInt(c.dataset.semitone, 10), o = parseInt(c.dataset.octave, 10), r = parseInt(c.dataset.row, 10);
      const on = sounding.some((v) => v.semitone === s && v.octave === o && v.row === r);
      c.classList.toggle("down", on);
      if (on) c.dataset.label = NOTES[s].name + o; else delete c.dataset.label; // e.g. "C5"
    });
    frets.forEach((c) => {
      const s = parseInt(c.dataset.semitone, 10), o = parseInt(c.dataset.octave, 10);
      tagOct(c, sounding.some((v) => v.semitone === s && v.octave === o), o);
    });
  }

  function bindPress(el, getNote) {
    let id = null;
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const { semitone, octave, row } = getNote();
      id = `ptr-${semitone}-${octave}-${e.pointerId}`;
      noteOn(id, semitone, octave, row ?? octave);
    });
    const end = () => { if (id) { noteOff(id); id = null; } };
    ["pointerup", "pointerleave", "pointercancel"].forEach((t) => el.addEventListener(t, end));
    // Keyboard activation (Enter / Space on a focused pad)
    el.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
        e.preventDefault();
        const { semitone, octave } = getNote();
        playFor(semitone, octave);
      }
    });
  }

  keys.forEach((k) => bindPress(k, () => ({ semitone: parseInt(k.dataset.semitone, 10), octave: keyOct(k), row: state.octave })));
  cells.forEach((c) => bindPress(c, () => ({ semitone: parseInt(c.dataset.semitone, 10), octave: parseInt(c.dataset.octave, 10), row: parseInt(c.dataset.row, 10) })));
  frets.forEach((c) => bindPress(c, () => ({ semitone: parseInt(c.dataset.semitone, 10), octave: parseInt(c.dataset.octave, 10) })));

  // ---------- computer keyboard ----------
  const KEYMAP = Object.fromEntries(NOTES.map((n) => [n.key, [n.semitone, 0]]));
  KEYMAP.k = [0, 1]; // high C, completing the C-to-C octave
  const held = new Map(); // key -> voice id
  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (e.target.closest && e.target.closest("input, textarea")) return;
    const k = e.key.toLowerCase();
    if (state.mode === "practice") {
      if (e.target.closest && e.target.closest("button") && (k === " " || k === "enter")) return; // let focused buttons work
      if (k === " ") { e.preventDefault(); return practiceReplay(); }
      if (k === "enter") { e.preventDefault(); return practiceNext(); }
      if (k === "r") return practiceRef();
      if (/^[1-5]$/.test(k)) return setLevel(parseInt(k, 10));
      return; // note keys would give the answer away
    }
    if (k === "z") return shiftOctave(-1);
    if (k === "x") return shiftOctave(1);
    if (k in KEYMAP && !held.has(k)) {
      const [semi, off] = KEYMAP[k];
      const oct = state.octave + off;
      const id = `kb-${k}-${oct}`;
      held.set(k, id);
      noteOn(id, semi, oct, state.octave);
    }
  });
  window.addEventListener("keyup", (e) => {
    const k = e.key.toLowerCase();
    if (held.has(k)) { noteOff(held.get(k)); held.delete(k); }
  });
  window.addEventListener("blur", () => { held.forEach((id) => noteOff(id)); held.clear(); });

  // ---------- controls ----------
  function shiftOctave(d) {
    state.octave = Math.max(MIN_OCT, Math.min(MAX_OCT, state.octave + d));
    paintKeys();
    markActive();
  }

  function selectSeg(group, attr, value) {
    document.querySelectorAll(`[data-${attr}]`).forEach((b) => b.setAttribute("aria-checked", b.dataset[attr] === value));
  }

  document.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.action === "octave-down") shiftOctave(-1);
    if (b.dataset.action === "octave-up") shiftOctave(1);
    if (b.dataset.action === "random") {
      const s = Math.floor(Math.random() * 12);
      playFor(s, state.octave, 900);
    }
    if (b.dataset.action === "scale") {
      for (let i = 0; i <= 12; i++) {
        const s = i % 12, o = state.octave + (i === 12 ? 1 : 0);
        if (o > MAX_OCT) break;
        setTimeout(() => playFor(s, o, 260, state.octave), i * 220);
      }
    }
    if (b.dataset.mapping) {
      state.mapping = b.dataset.mapping;
      selectSeg("mapping", "mapping", state.mapping);
      document.getElementById("mapping-blurb").textContent = b.dataset.blurb;
      paintKeys();
    }
    if (b.dataset.mode) setMode(b.dataset.mode);
    if (b.dataset.action === "toggle-mode") setMode(NEXT_MODE[state.mode]);
    if (b.dataset.action === "p-next") practiceNext();
    if (b.dataset.action === "p-reset" && confirm("Reset all Learn scores, streaks and missed notes on this device?")) {
      LEVELS.forEach((l) => { P.stats[l.n] = blank(); });
      P.misses = {}; P.confused = {};
      saveProgress(); paintScores();
    }
    if (b.dataset.action === "p-replay") practiceReplay();
    if (b.dataset.action === "p-ref") practiceRef();
    if (b.classList.contains("answer")) practiceAnswer(parseInt(b.dataset.semitone, 10));
    if (b.dataset.level) setLevel(parseInt(b.dataset.level, 10));
    if (b.dataset.action === "settings") document.body.classList.toggle("settings-open");
    if (b.dataset.layout) {
      selectSeg("layout", "layout", b.dataset.layout);
      document.querySelectorAll("[data-layout-panel]").forEach((p) => { p.hidden = p.dataset.layoutPanel !== b.dataset.layout; });
    }
    if (b.dataset.wave) {
      state.wave = b.dataset.wave;
      selectSeg("wave", "wave", state.wave);
      const inst = INSTRUMENTS[state.wave];
      if (inst.group === "sampled") {
        b.classList.add("loading");
        preload(inst).then(() => b.classList.remove("loading"));
      }
    }
  });

  document.getElementById("hide-names").addEventListener("change", (e) => {
    state.hideNames = e.target.checked;
    app.classList.toggle("names-hidden", state.hideNames);
  });

  document.getElementById("shade-octave").addEventListener("change", (e) => {
    state.shade = e.target.checked;
    paintKeys();
    document.querySelectorAll(".band").forEach((el) => {
      const v = state.voices.get(el.dataset.id);
      if (v) el.style.background = colorFor(v.semitone, v.octave);
    });
  });

  // ---------- learn mode ----------
  // Five levels: see a color -> name it; see two colors -> name the interval;
  // hear + see; hear only -> pick the color; hear two -> pick both colors.
  const LEVELS = JSON.parse(app.dataset.levels);
  const INTERVALS = JSON.parse(app.dataset.intervals);
  const blank = () => ({ correct: 0, total: 0, streak: 0, best: 0 });
  const P = { level: 1, target: null, picks: [], answered: true, round: 0, stats: Object.fromEntries(LEVELS.map((l) => [l.n, blank()])), misses: {}, confused: {} };

  // Saved progress: per-level scores and streaks, plus which notes get missed and what they're mistaken for.
  const STORE = "chromatone.progress.v1";
  function loadProgress() {
    try {
      const d = JSON.parse(localStorage.getItem(STORE) || "null");
      if (!d) return;
      LEVELS.forEach((l) => { if (d.stats && d.stats[l.n]) P.stats[l.n] = { ...blank(), ...d.stats[l.n] }; });
      P.misses = d.misses || {};
      P.confused = d.confused || {};
      if (LEVELS.some((l) => l.n === d.level)) P.level = d.level;
    } catch (_) { /* private mode or bad data: start fresh */ }
  }
  function saveProgress() {
    try { localStorage.setItem(STORE, JSON.stringify({ stats: P.stats, misses: P.misses, confused: P.confused, level: P.level, saved: Date.now() })); } catch (_) {}
  }
  function paintMissed() {
    const box = document.getElementById("p-missed");
    const top = Object.entries(P.misses).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (!top.length) { box.innerHTML = '<span class="muted">No misses yet.</span>'; return; }
    box.innerHTML = top.map(([s, n]) => {
      s = parseInt(s, 10);
      const sw = swatch(s, BASE_OCT);
      const conf = Object.entries(P.confused[s] || {}).sort((a, b) => b[1] - a[1])[0];
      const as = conf ? ` <span class="muted">usually picked as ${NOTES[conf[0]].name} (${swatch(parseInt(conf[0], 10), BASE_OCT).label})</span>` : "";
      return `<span class="missed-item"><span class="note-chip sm" style="background:${sw.bg};color:${sw.ink}">${NOTES[s].name}</span><b>${sw.label}</b> missed ${n}×${as}</span>`;
    }).join("");
  }
  loadProgress();
  const practiceEl = document.getElementById("practice");
  const pMsg = document.getElementById("p-msg");
  const quiz = document.getElementById("stage-quiz");
  const NATURALS = NOTES.filter((n) => !n.sharp).map((n) => n.semitone);
  const opt = (id) => document.getElementById(id).checked;
  const L = () => LEVELS[P.level - 1];
  const timers = [];
  const later = (fn, ms) => timers.push(setTimeout(fn, ms));
  const clearTimers = () => { while (timers.length) clearTimeout(timers.pop()); };
  const noteName = (t) => NOTES[t.semitone].name;
  const pairText = (ts) => ts.map(noteName).join(" → ");

  function soundOnly(semitone, octave, ms = 900) {
    const nodes = startTone(semitone, octave);
    setTimeout(() => stopTone(nodes), ms);
  }

  function resetStage(title, hint) {
    [...state.voices.keys()].forEach(noteOff);
    lastShown = null;
    readout.hidden = true;
    quiz.hidden = true;
    stage.classList.remove("quiz-on");
    idle.hidden = false;
    idleTitle.textContent = title;
    idleHint.innerHTML = hint;
  }

  // The stage during a question: one panel per note, either showing its color or "?".
  function drawQuiz(targets) {
    idle.hidden = true;
    readout.hidden = true;
    quiz.hidden = false;
    stage.classList.add("quiz-on");
    quiz.innerHTML = targets.map((t, i) =>
      (i ? '<span class="quiz-arrow" aria-hidden="true">→</span>' : "") +
      `<div class="quiz-panel" data-i="${i}"><span class="quiz-q">?</span><span class="quiz-label"></span></div>`).join("");
    quiz.classList.toggle("pair", targets.length > 1);
  }

  function lightPanel(i, t, { label = false } = {}) {
    const el = quiz.querySelector(`.quiz-panel[data-i="${i}"]`);
    if (!el) return;
    const sw = swatch(t.semitone, t.octave);
    el.classList.add("lit");
    el.style.setProperty("--c", sw.bg);
    el.style.setProperty("--ink", sw.ink);
    el.dataset.neutral = sw.neutral || "";
    if (label) {
      el.classList.add("named");
      el.querySelector(".quiz-q").textContent = noteName(t);
      el.querySelector(".quiz-label").textContent = `${sw.label} · ${noteName(t)}${t.octave}`;
    }
  }

  // Show (and/or play) the question. Intervals go one after the other so the order is clear.
  function present() {
    clearTimers();
    const lv = L(), ts = P.target;
    drawQuiz(ts);
    const gap = 900;
    ts.forEach((t, i) => later(() => {
      if (lv.sound !== "none") soundOnly(t.semitone, t.octave, 850);
      if (lv.sound !== "only") lightPanel(i, t);
      else quiz.querySelector(`.quiz-panel[data-i="${i}"]`)?.classList.add("pulse");
      later(() => quiz.querySelector(`.quiz-panel[data-i="${i}"]`)?.classList.remove("pulse"), 500);
    }, 120 + i * gap));
  }

  const NEXT_MODE = { play: "practice", practice: "chords", chords: "play" };
  const MODE_LABEL = { play: "Play", practice: "Learn", chords: "Chords" };
  let stopChordHook = null;
  function setMode(mode) {
    state.mode = mode;
    selectSeg("mode", "mode", mode);
    document.body.classList.toggle("mode-practice", mode === "practice");
    document.body.classList.toggle("mode-chords", mode === "chords");
    practiceEl.hidden = mode !== "practice";
    document.getElementById("chords").hidden = mode !== "chords";
    document.querySelectorAll(".mode-toggle").forEach((t) => { t.textContent = MODE_LABEL[NEXT_MODE[mode]]; });
    if (mode !== "chords" && typeof stopChordHook === "function") stopChordHook();
    document.body.classList.remove("settings-open");
    clearTimers();
    if (mode === "practice") setLevel(P.level);
    else if (mode === "chords") { resetStage("Chords", "Tap a color on the wheel or pick a chord. Every chord type has its own shape."); if (onRepaint) onRepaint(); }
    else resetStage(IDLE_PLAY[0], IDLE_PLAY[1]);
  }

  function setLevel(n) {
    P.level = n;
    saveProgress();
    P.target = null;
    P.answered = true;
    clearTimers();
    const lv = L();
    document.querySelectorAll(".level").forEach((b) => b.setAttribute("aria-pressed", String(parseInt(b.dataset.level, 10) === n)));
    practiceEl.classList.toggle("pad-letters", lv.pad === "letters");
    practiceEl.classList.toggle("pad-colors", lv.pad === "colors");
    practiceEl.classList.toggle("is-hear", lv.sound !== "none");
    document.getElementById("p-hints-label").textContent = lv.pad === "letters" ? "Hints: color the letters" : "Hints: show note letters";
    answers.forEach((a) => a.classList.remove("correct", "wrong", "picked"));
    paintScores();
    resetStage(`Level ${lv.n}: ${lv.title}`, `${lv.prompt}<br>Press <b>Next</b> (or Enter) to start.`);
    pMsg.innerHTML = lv.prompt;
    updateAnswerPool();
  }

  function updateAnswerPool() {
    const nat = opt("p-naturals");
    answers.forEach((a) => {
      const off = nat && !NATURALS.includes(parseInt(a.dataset.semitone, 10));
      a.classList.toggle("off", off);
      a.disabled = off;
    });
  }

  function pickOctave() { return opt("p-anyoct") ? 3 + Math.floor(Math.random() * 3) : state.octave; }

  function makeTarget() {
    const pool = opt("p-naturals") ? NATURALS : NOTES.map((n) => n.semitone);
    const rand = () => pool[Math.floor(Math.random() * pool.length)];
    const prev = P.target ? P.target[0].semitone : null;
    let s;
    do { s = rand(); } while (pool.length > 1 && s === prev && Math.random() < 0.7);
    const octave = Math.min(pickOctave(), MAX_OCT - 1);
    const first = { semitone: s, octave };
    if (L().notes === 1) return [first];
    // Second note is above the first (1–11 half steps, sometimes an octave: same color, higher).
    let s2;
    do { s2 = rand(); } while (s2 === s && Math.random() < 0.9);
    const up = s2 > s ? 0 : 1;
    return [first, { semitone: s2, octave: octave + up }];
  }

  function practiceNext() {
    P.target = makeTarget();
    P.picks = [];
    P.answered = false;
    P.round++;
    answers.forEach((a) => a.classList.remove("correct", "wrong", "picked"));
    const lv = L();
    pMsg.innerHTML = lv.notes > 1 ? `${lv.prompt} <span class="pick-line" id="pick-line">_ → _</span>` : lv.prompt;
    present();
  }

  function practiceReplay() {
    if (!P.target) return practiceNext();
    if (P.answered) return reveal(false);
    present();
  }

  function practiceRef() {
    if (L().sound === "none") return;
    soundOnly(0, P.target ? P.target[0].octave : state.octave, 700);
  }

  function semitonesUp(ts) { return (ts[1].octave - ts[0].octave) * 12 + ts[1].semitone - ts[0].semitone; }

  function reveal(withSound = true) {
    const ts = P.target;
    drawQuiz(ts);
    ts.forEach((t, i) => lightPanel(i, t, { label: true }));
    if (ts.length > 1) {
      const d = semitonesUp(ts);
      quiz.insertAdjacentHTML("beforeend", `<div class="quiz-interval">${INTERVALS[d]} · ${d} half step${d === 1 ? "" : "s"} up</div>`);
    }
    // Once you've answered, the sound joins the color (silent levels stay silent).
    if (withSound || L().sound !== "none") {
      if (L().sound !== "none") ts.forEach((t, i) => setTimeout(() => soundOnly(t.semitone, t.octave, 800), i * 500));
    }
  }

  function practiceAnswer(picked) {
    if (!P.target || P.answered) return;
    const lv = L(), ts = P.target;
    P.picks.push(picked);
    const btn = answers.find((a) => parseInt(a.dataset.semitone, 10) === picked);
    btn && btn.classList.add("picked");
    if (lv.notes > 1) {
      const line = document.getElementById("pick-line");
      if (line) line.textContent = [0, 1].map((i) => (P.picks[i] != null ? NOTES[P.picks[i]].name : "_")).join(" → ");
      if (P.picks.length < ts.length) return; // wait for the second pick
    }
    P.answered = true;
    const st = P.stats[lv.n];
    st.total++;
    const right = ts.every((t, i) => t.semitone === P.picks[i]);
    const desc = (list) => list.map((x) => {
      const sw = swatch(x, ts[0].octave);
      return lv.pad === "colors" ? `${sw.label} (${NOTES[x].name})` : `${NOTES[x].name} (${sw.label})`;
    }).join(" → ");
    const answerText = desc(ts.map((t) => t.semitone));
    const intervalText = ts.length > 1 ? `, a ${INTERVALS[semitonesUp(ts)].toLowerCase()}` : "";
    if (right) {
      st.correct++; st.streak++; st.best = Math.max(st.best, st.streak);
      let msg = `<b>Yes.</b> ${answerText}${intervalText}.`;
      if (st.streak === 10 && lv.n < LEVELS.length) msg += ` Ten in a row. Ready for <button type="button" class="link" data-level="${lv.n + 1}">level ${lv.n + 1}</button>?`;
      pMsg.innerHTML = msg;
    } else {
      st.streak = 0;
      ts.forEach((t, i) => {
        if (P.picks[i] === t.semitone) return;
        P.misses[t.semitone] = (P.misses[t.semitone] || 0) + 1;
        const c = (P.confused[t.semitone] = P.confused[t.semitone] || {});
        if (P.picks[i] != null) c[P.picks[i]] = (c[P.picks[i]] || 0) + 1;
      });
      pMsg.innerHTML = `It was <b>${answerText}</b>${intervalText}. You picked ${desc(P.picks)}. Press Next when ready.`;
    }
    const want = ts.map((t) => t.semitone);
    answers.forEach((a) => {
      const s = parseInt(a.dataset.semitone, 10);
      a.classList.remove("picked");
      a.classList.toggle("correct", want.includes(s));
      a.classList.toggle("wrong", !want.includes(s) && P.picks.includes(s));
    });
    paintScores();
    saveProgress();
    reveal();
    if (right && st.streak !== 10) {
      const round = P.round;
      setTimeout(() => { if (state.mode === "practice" && P.round === round) practiceNext(); }, ts.length > 1 ? 2400 : 1700);
    }
  }

  function paintScores() {
    const st = P.stats[P.level];
    document.getElementById("p-score").textContent = `${st.correct} / ${st.total}`;
    document.getElementById("p-streak").textContent = st.streak;
    document.getElementById("p-best").textContent = st.best;
    document.querySelectorAll(".level-acc").forEach((el) => {
      const x = P.stats[el.dataset.acc];
      el.textContent = x.total ? `${Math.round((100 * x.correct) / x.total)}%` : "";
    });
    paintMissed();
  }

  document.getElementById("p-naturals").addEventListener("change", updateAnswerPool);
  document.getElementById("p-hints").addEventListener("change", (e) => practiceEl.classList.toggle("hints", e.target.checked));

  // ---------- installable app + offline ----------
  // The service worker caches the page, styles, script, icons and every instrument
  // sample, so Chromatone works with no connection once it has loaded once.
  const installBtn = document.getElementById("install-btn");
  const installStatus = document.getElementById("install-status");
  const setStatus = (t) => { if (installStatus) installStatus.textContent = t; };
  const standalone = window.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches || navigator.standalone === true;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let deferredPrompt = null;

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.hidden = false;
  });
  window.addEventListener("appinstalled", () => { installBtn.hidden = true; deferredPrompt = null; setStatus("Installed. Open Chromatone from your home screen."); });
  installBtn.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice.catch(() => null);
    deferredPrompt = null;
    installBtn.hidden = true;
  });

  async function registerWorker() {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return setStatus("Offline mode needs HTTPS.");
    try {
      const hadController = !!navigator.serviceWorker.controller; // false on the very first visit
      const reg = await navigator.serviceWorker.register("service-worker.js");
      await navigator.serviceWorker.ready;
      const hint = standalone ? "" : isIOS ? " To install: Share, then Add to Home Screen." : "";
      setStatus(`Ready to work offline, all sounds included.${hint}`);
      // A new version takes over on its own; reload once so the page matches it.
      let reloaded = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (reloaded || !hadController || !reg.active) return;
        reloaded = true;
        if (state.voices.size === 0 && state.mode === "play") location.reload();
      });
    } catch (_) {
      setStatus("Offline mode isn't available here.");
    }
  }
  if (document.readyState === "complete") registerWorker();
  else window.addEventListener("load", registerWorker);

  // ---------- chords & circle of fifths (advanced) ----------
  // Chord spellings, formulas and key signatures come from the Rails Chord and MusicKey models.
  const chordsEl = document.getElementById("chords");
  const CH = {
    table: JSON.parse(chordsEl.dataset.chordTable),
    types: Object.fromEntries(JSON.parse(chordsEl.dataset.chordTypes).map((t) => [t.key, t])),
    keys: JSON.parse(chordsEl.dataset.keys),
    order: "fifths", tab: "chord", root: 0, type: "maj", inv: 0,
    kmode: "major", keyIdx: 0, dia: 0,
    angles: null, anim: 0, timers: [],
  };
  const SVGNS = "http://www.w3.org/2000/svg";
  let afterChords = null;
  const wheel = document.getElementById("wheel");
  const slot = (pc) => (CH.order === "fifths" ? (pc * 7) % 12 : pc);
  const targetAngle = (pc) => slot(pc) * 30;
  CH.angles = Array.from({ length: 12 }, (_, pc) => targetAngle(pc));
  const pt = (deg, r) => { const a = ((deg - 90) * Math.PI) / 180; return [Math.cos(a) * r, Math.sin(a) * r]; };
  const el = (tag, attrs, parent) => {
    const n = document.createElementNS(SVGNS, tag);
    Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v));
    if (parent) parent.appendChild(n);
    return n;
  };
  const curKey = () => CH.keys[CH.kmode][CH.keyIdx];
  const curChord = () => {
    if (CH.tab === "key") { const c = curKey().chords[CH.dia]; return { type: c.type, root: c.root, numeral: c.numeral }; }
    return { type: CH.type, root: CH.root };
  };
  const chordData = (c) => CH.table[c.type][c.root];

  function drawWheel() {
    wheel.textContent = "";
    const key = CH.tab === "key" ? curKey() : null;
    const inScale = key ? new Map(key.scale.map((n, i) => [n.pc, { deg: i + 1, name: n.name }])) : null;
    const c = curChord();
    const cd = chordData(c);
    const chordPcs = cd.notes.map((n) => n.pc);
    for (let pc = 0; pc < 12; pc++) {
      const a = CH.angles[pc];
      const sw = swatch(pc, BASE_OCT);
      const [x1, y1] = pt(a - 14, 190), [x2, y2] = pt(a + 14, 190), [x3, y3] = pt(a + 14, 128), [x4, y4] = pt(a - 14, 128);
      const g = el("g", { class: "seg-g", "data-pc": pc, tabindex: 0, role: "button", "aria-label": NOTES[pc].name }, wheel);
      const dim = key && !inScale.has(pc);
      g.style.opacity = dim ? 0.22 : 1;
      el("path", { d: `M${x1},${y1} A190,190 0 0 1 ${x2},${y2} L${x3},${y3} A128,128 0 0 0 ${x4},${y4} Z`, fill: sw.bg,
        stroke: chordPcs.includes(pc) ? "#fff" : "rgba(0,0,0,.35)", "stroke-width": chordPcs.includes(pc) ? 3 : 1 }, g);
      const label = key && inScale.has(pc) ? inScale.get(pc).name : (cd.notes.find((n) => n.pc === pc) || {}).name || CH.table.maj[pc].notes[0].name;
      const [tx, ty] = pt(a, key ? 166 : 160);
      el("text", { x: tx, y: ty, fill: sw.ink, class: "seg-label", "text-anchor": "middle", "dominant-baseline": "central" }, g).textContent = label;
      if (key && inScale.has(pc)) {
        const [dx, dy] = pt(a, 142);
        el("text", { x: dx, y: dy, fill: sw.ink, class: "seg-deg", "text-anchor": "middle", "dominant-baseline": "central" }, g).textContent = inScale.get(pc).deg;
      }
      if (key && pc === key.pc) {
        const [o1x, o1y] = pt(a - 14, 196), [o2x, o2y] = pt(a + 14, 196);
        el("path", { d: `M${o1x},${o1y} A196,196 0 0 1 ${o2x},${o2y}`, stroke: "currentColor", "stroke-width": 4, fill: "none", class: "tonic-arc" }, wheel);
      }
    }
    // Chord shape: vertices in wheel order so the outline never crosses itself.
    const verts = [...new Set(chordPcs)].sort((p, q) => CH.angles[p] - CH.angles[q]);
    const rootSw = swatch(c.root, BASE_OCT);
    if (verts.length > 1) {
      el("polygon", { points: verts.map((pc) => pt(CH.angles[pc], 116).join(",")).join(" "),
        fill: rootSw.neutral === "black" ? "rgba(255,255,255,.12)" : rootSw.bg + "55", stroke: "currentColor", "stroke-width": 2.5, "stroke-linejoin": "round", class: "shape" }, wheel);
    }
    verts.forEach((pc) => {
      const [vx, vy] = pt(CH.angles[pc], 116);
      el("circle", { cx: vx, cy: vy, r: pc === c.root ? 11 : 8, fill: swatch(pc, BASE_OCT).bg, stroke: "currentColor", "stroke-width": 2.5 }, wheel);
    });
    el("text", { x: 0, y: -8, class: "wheel-symbol", "text-anchor": "middle", "dominant-baseline": "central" }, wheel).textContent = cd.symbol;
    el("text", { x: 0, y: 26, class: c.numeral ? "wheel-sub numeral" : "wheel-sub", "text-anchor": "middle", "dominant-baseline": "central" }, wheel).textContent =
      c.numeral ? c.numeral : (CH.order === "fifths" ? "circle of fifths" : "chromatic");
  }

  function animateOrder() {
    const from = CH.angles.slice();
    const to = from.map((a, pc) => { let t = targetAngle(pc); while (t - a > 180) t -= 360; while (a - t > 180) t += 360; return t; });
    const t0 = performance.now();
    cancelAnimationFrame(CH.anim);
    const step = (now) => {
      const k = Math.min(1, (now - t0) / 480);
      const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      CH.angles = from.map((a, i) => a + (to[i] - a) * e);
      drawWheel();
      if (k < 1) CH.anim = requestAnimationFrame(step);
      else { CH.angles = CH.angles.map((a) => ((a % 360) + 360) % 360); drawWheel(); }
    };
    CH.anim = requestAnimationFrame(step);
  }

  function chip(pc, text, extra = "") {
    const sw = swatch(pc, BASE_OCT);
    return `<span class="note-chip ${extra}" style="background:${sw.bg};color:${sw.ink}">${text}</span>`;
  }

  function renderChordCard() {
    const t = CH.types[CH.type];
    const cd = chordData({ type: CH.type, root: CH.root });
    const steps = t.semitones.map((s, i, arr) => (i ? ((s - arr[i - 1] + 12) % 12) : null)).slice(1);
    document.getElementById("chord-symbol").textContent = cd.symbol + (CH.inv ? `/${voicing().bassName}` : "");
    document.getElementById("chord-name").textContent = cd.name + (CH.inv ? `, ${["", "1st", "2nd", "3rd"][CH.inv]} inversion` : "");
    document.getElementById("chord-formula").innerHTML = cd.notes.map((n, i) =>
      `<div class="tone">${chip(n.pc, n.name)}<span class="deg">${t.degrees[i]}</span><span class="cname">${swatch(n.pc, BASE_OCT).label || ""}</span></div>` +
      (i < steps.length ? `<span class="gap">+${steps[i]}</span>` : "")).join("");
    const shape = CH.order === "fifths" ? "On the circle of fifths" : "On the chromatic wheel";
    document.getElementById("chord-feel").innerHTML = `${t.feel} <span class="muted">${shape}, every ${t.name} chord is this same shape, just rotated to a new root.</span>`;
    document.querySelectorAll("[data-root]").forEach((b) => {
      const pc = parseInt(b.dataset.root, 10), sw = swatch(pc, BASE_OCT);
      b.style.background = sw.bg; b.style.color = sw.ink;
      b.textContent = CH.table[CH.type][pc].notes[0].name;
      b.setAttribute("aria-pressed", String(pc === CH.root));
    });
    document.querySelectorAll("[data-ctype]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.ctype === CH.type)));
    const n = t.semitones.length;
    if (CH.inv >= n) CH.inv = 0;
    document.querySelectorAll("[data-inv]").forEach((b) => {
      const i = parseInt(b.dataset.inv, 10);
      b.hidden = i >= n;
      b.setAttribute("aria-checked", String(i === CH.inv));
    });
  }

  function renderKeyCard() {
    const k = curKey();
    document.getElementById("key-name").textContent = k.name;
    document.getElementById("key-sig").textContent = k.signature.text + (k.signature.accidentals.length ? `: ${k.signature.accidentals.join(" ")}` : "");
    document.getElementById("key-rel").textContent = `Relative ${CH.kmode === "major" ? "minor" : "major"}: ${k.relative}`;
    document.getElementById("key-scale").innerHTML = k.scale.map((n, i) => `<div class="tone">${chip(n.pc, n.name)}<span class="deg">${i + 1}</span></div>`).join("");
    document.getElementById("key-chords").innerHTML = k.chords.map((c, i) => {
      const sw = swatch(c.root, BASE_OCT);
      return `<button type="button" class="dia-chip" data-dia="${i}" aria-pressed="${i === CH.dia}" style="--c:${sw.bg};--i:${sw.ink}"><b>${c.numeral}</b><span>${c.symbol}</span></button>`;
    }).join("");
    selectSeg("kmode", "kmode", CH.kmode);
  }

  function renderChords() {
    if (CH.tab === "chord") renderChordCard(); else renderKeyCard();
    if (afterChords) afterChords();
    document.getElementById("wheel-caption").textContent = CH.order === "fifths"
      ? "Each step clockwise is a fifth up (7 half steps). Close neighbors sound good together."
      : "Each step clockwise is one half step, in the same order as the piano.";
    drawWheel();
  }

  // Close voicing above the chosen octave; extensions (9ths) stack above the 7th.
  function voicing() {
    const c = curChord();
    const t = CH.types[c.type];
    const cd = chordData(c);
    let base = Math.min(state.octave, MAX_OCT - 1) * 12 + c.root;
    let midis = [], prev = -1;
    t.semitones.forEach((s) => { let m = base + s; while (m <= prev) m += 12; midis.push(m); prev = m; });
    const names = cd.notes.map((n) => n.name);
    const inv = CH.tab === "chord" ? CH.inv : 0;
    for (let i = 0; i < inv; i++) midis[i] += 12;
    const order = midis.map((m, i) => [m, names[i]]).sort((a, b) => a[0] - b[0]);
    const notes = order.map(([m, name]) => ({ pc: m % 12, oct: Math.min(Math.floor(m / 12), MAX_OCT), name }));
    return { notes, symbol: cd.symbol + (inv ? `/${order[0][1]}` : ""), bassName: order[0][1] };
  }

  function stopChord() {
    CH.timers.forEach(clearTimeout); CH.timers = [];
    [...state.voices.keys()].filter((id) => id.startsWith("chord-")).forEach(noteOff);
    state.chordLabel = null;
  }

  function playChord(arp = false) {
    stopChord();
    const v = voicing();
    state.chordLabel = { symbol: v.symbol, notes: v.notes.map((n) => n.name).join(" ") };
    const gap = arp ? 200 : 0;
    v.notes.forEach((n, i) => CH.timers.push(setTimeout(() => noteOn(`chord-${i}`, n.pc, n.oct), i * gap)));
    CH.timers.push(setTimeout(stopChord, 1500 + v.notes.length * gap));
  }

  function playScale() {
    stopChord();
    const k = curKey();
    const base = Math.min(state.octave, MAX_OCT - 1) * 12 + k.pc;
    let prev = -1;
    const ms = k.scale.map((n) => { let m = base + ((n.pc - k.pc + 12) % 12); while (m <= prev) m += 12; prev = m; return m; });
    ms.push(base + 12);
    ms.forEach((m, i) => CH.timers.push(setTimeout(() => playFor(m % 12, Math.min(Math.floor(m / 12), MAX_OCT), 320), i * 260)));
  }

  chordsEl.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.order && b.dataset.order !== CH.order) {
      CH.order = b.dataset.order; selectSeg("order", "order", CH.order); renderChords(); animateOrder();
    }
    if (b.dataset.ctab) {
      CH.tab = b.dataset.ctab; selectSeg("ctab", "ctab", CH.tab);
      chordsEl.querySelectorAll("[data-ctab-panel]").forEach((p) => { p.hidden = p.dataset.ctabPanel !== CH.tab; });
      renderChords();
    }
    if (b.dataset.root) { CH.root = parseInt(b.dataset.root, 10); renderChords(); playChord(); }
    if (b.dataset.ctype) { CH.type = b.dataset.ctype; renderChords(); playChord(); }
    if (b.dataset.inv) { CH.inv = parseInt(b.dataset.inv, 10); renderChords(); playChord(); }
    if (b.dataset.kmode && b.dataset.kmode !== CH.kmode) {
      const pc = curKey().pc; CH.kmode = b.dataset.kmode;
      CH.keyIdx = Math.max(0, CH.keys[CH.kmode].findIndex((k) => k.pc === pc)); CH.dia = 0; renderChords();
    }
    if (b.dataset.dia) { CH.dia = parseInt(b.dataset.dia, 10); renderChords(); playChord(); }
    if (b.dataset.action === "chord-play") playChord();
    if (b.dataset.action === "chord-arp") playChord(true);
    if (b.dataset.action === "key-scale") playScale();
  });

  const pickSegment = (g) => {
    const pc = parseInt(g.dataset.pc, 10);
    if (CH.tab === "chord") { CH.root = pc; renderChords(); playChord(); return; }
    CH.keyIdx = CH.keys[CH.kmode].findIndex((k) => k.pc === pc); CH.dia = 0; renderChords(); playChord();
  };
  wheel.addEventListener("click", (e) => { const g = e.target.closest(".seg-g"); if (g) pickSegment(g); });
  wheel.addEventListener("keydown", (e) => {
    const g = e.target.closest(".seg-g");
    if (g && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); e.stopPropagation(); pickSegment(g); }
  });
  // ---------- guitar: fifths and CAGED ----------
  // Fifths: one string up, two frets over (the power chord shape) on the E, A and D strings.
  // CAGED: the five open chord shapes (C, A, G, E, D) slid up the neck so they tile it for any root.
  const STRINGS = JSON.parse(chordsEl.dataset.strings); // high E first
  const neck = document.getElementById("mini-neck");
  const fifthsCard = document.getElementById("fifths-card");
  const G = { view: "fifths", shape: "C", frets: 13 };
  const NUT = 46;
  const FW = () => (600 - NUT - 6) / (G.frets + 0.5);
  const fx = (f) => (f === 0 ? 30 : NUT + (f - 0.5) * FW());
  const sy = (i) => 16 + i * 28;
  const midiOf = (si, f) => (STRINGS[si].octave + 1) * 12 + STRINGS[si].semitone + f;
  const rootName = (pc) => CH.table.maj[pc].notes[0].name;
  const fifthName = (pc) => CH.table.maj[pc].notes[2].name;

  // Offsets per string, low E to high E, relative to the root fret r on the anchor string. null = not played.
  const CAGED = {
    major: {
      C: { anchor: 4, f: [null, 0, -1, -3, -2, -3], deg: [null, "R", "3", "5", "R", "3"] },
      A: { anchor: 4, f: [null, 0, 2, 2, 2, 0],     deg: [null, "R", "5", "R", "3", "5"] },
      G: { anchor: 5, f: [0, -1, -3, -3, -3, 0],    deg: ["R", "3", "5", "R", "3", "R"] },
      E: { anchor: 5, f: [0, 2, 2, 1, 0, 0],        deg: ["R", "5", "R", "3", "5", "R"] },
      D: { anchor: 3, f: [null, null, 0, 2, 3, 2],  deg: [null, null, "R", "5", "R", "3"] },
    },
    minor: {
      C: { anchor: 4, f: [null, 0, -2, -3, -2, null], deg: [null, "R", "♭3", "5", "R", null] },
      A: { anchor: 4, f: [null, 0, 2, 2, 1, 0],       deg: [null, "R", "5", "R", "♭3", "5"] },
      G: { anchor: 5, f: [0, -2, -3, -3, 0, 0],       deg: ["R", "♭3", "5", "R", "5", "R"] },
      E: { anchor: 5, f: [0, 2, 2, 0, 0, 0],          deg: ["R", "5", "R", "♭3", "5", "R"] },
      D: { anchor: 3, f: [null, null, 0, 2, 3, 1],    deg: [null, null, "R", "5", "R", "♭3"] },
    },
    // Sevenths: each open shape with one doubled root or fifth moved to the 7th.
    dom7: {
      C: { anchor: 4, f: [null, 0, -1, 0, -2, -3],  deg: [null, "R", "3", "♭7", "R", "3"] },
      A: { anchor: 4, f: [null, 0, 2, 0, 2, 0],     deg: [null, "R", "5", "♭7", "3", "5"] },
      G: { anchor: 5, f: [0, -1, -3, -3, -3, -2],   deg: ["R", "3", "5", "R", "3", "♭7"] },
      E: { anchor: 5, f: [0, 2, 0, 1, 0, 0],        deg: ["R", "5", "♭7", "3", "5", "R"] },
      D: { anchor: 3, f: [null, null, 0, 2, 1, 2],  deg: [null, null, "R", "5", "♭7", "3"] },
    },
    maj7: {
      C: { anchor: 4, f: [null, 0, -1, -3, -3, -3], deg: [null, "R", "3", "5", "7", "3"] },
      A: { anchor: 4, f: [null, 0, 2, 1, 2, 0],     deg: [null, "R", "5", "7", "3", "5"] },
      G: { anchor: 5, f: [0, -1, -3, -3, -3, -1],   deg: ["R", "3", "5", "R", "3", "7"] },
      E: { anchor: 5, f: [0, 2, 1, 1, 0, 0],        deg: ["R", "5", "7", "3", "5", "R"] },
      D: { anchor: 3, f: [null, null, 0, 2, 2, 2],  deg: [null, null, "R", "5", "7", "3"] },
    },
    m7: {
      C: { anchor: 4, f: [null, 0, -2, 0, -2, null], deg: [null, "R", "♭3", "♭7", "R", null] },
      A: { anchor: 4, f: [null, 0, 2, 0, 1, 0],       deg: [null, "R", "5", "♭7", "♭3", "5"] },
      G: { anchor: 5, f: [0, -2, 0, -3, 0, null],     deg: ["R", "♭3", "♭7", "R", "5", null] },
      E: { anchor: 5, f: [0, 2, 0, 0, 0, 0],          deg: ["R", "5", "♭7", "♭3", "5", "R"] },
      D: { anchor: 3, f: [null, null, 0, 2, 1, 1],    deg: [null, null, "R", "5", "♭7", "♭3"] },
    },
  };
  const CAGED_TYPE = { major: "maj", minor: "min", dom7: "7", maj7: "maj7", m7: "m7" };
  const CAGED_WORD = { major: "major", minor: "minor", dom7: "dominant 7th", maj7: "major 7th", m7: "minor 7th" };
  const CAGED_FOR = { 7: "dom7", 9: "dom7", maj7: "maj7", maj9: "maj7", m7: "m7", m9: "m7" };
  const cagedQuality = () => CAGED_FOR[CH.type] || (CH.types[CH.type].semitones.includes(3) ? "minor" : "major");
  function cagedShape(letter) {
    const def = CAGED[cagedQuality()][letter];
    const open = STRINGS[def.anchor];
    let r = (CH.root - open.semitone + 12) % 12;
    while (Math.min(...def.f.filter((x) => x !== null).map((x) => r + x)) < 0) r += 12;
    const notes = def.f.map((off, j) => (off === null ? null : { si: 5 - j, f: r + off, deg: def.deg[j] })).filter(Boolean)
      .map((n) => ({ ...n, m: midiOf(n.si, n.f) }));
    const fs = notes.map((n) => n.f);
    return { letter, notes, lo: Math.min(...fs), hi: Math.max(...fs) };
  }
  const allShapes = () => ["C", "A", "G", "E", "D"].map(cagedShape);

  function drawFrame() {
    neck.textContent = "";
    for (let k = 0; k <= G.frets; k++) el("line", { x1: NUT + k * FW(), x2: NUT + k * FW(), y1: sy(0), y2: sy(5), class: k ? "fret-line" : "nut-line" }, neck);
    [3, 5, 7, 9, 12, 15].filter((f) => f <= G.frets).forEach((f) => {
      el("text", { x: fx(f), y: 173, class: "fret-num", "text-anchor": "middle", "dominant-baseline": "central" }, neck).textContent = f;
    });
    STRINGS.forEach((s, i) => {
      el("line", { x1: NUT, x2: NUT + G.frets * FW(), y1: sy(i), y2: sy(i), class: "string-line", "stroke-width": 1 + i * 0.35 }, neck);
      el("text", { x: 2, y: sy(i), class: "string-name", "dominant-baseline": "central" }, neck).textContent = s.label;
    });
  }
  function dot(parent, si, f, pc, text, r) {
    const sw = swatch(pc, BASE_OCT);
    el("circle", { cx: fx(f), cy: sy(si), r, fill: sw.bg, class: "pair-dot" }, parent);
    el("text", { x: fx(f), y: sy(si), fill: sw.ink, class: "pair-name", "text-anchor": "middle", "dominant-baseline": "central" }, parent).textContent = text;
  }

  const fifthPairs = () => [5, 4, 3].map((si) => {
    const f = (CH.root - STRINGS[si].semitone + 12) % 12;
    return { si, f, m: midiOf(si, f), fifth: { si: si - 1, f: f + 2, m: midiOf(si, f) + 7 } };
  });
  function drawFifths() {
    G.frets = 13; drawFrame();
    fifthPairs().forEach((p) => {
      const g = el("g", { class: "pair", "data-si": p.si, role: "button", tabindex: 0 }, neck);
      el("line", { x1: fx(p.f), y1: sy(p.si), x2: fx(p.fifth.f), y2: sy(p.fifth.si), class: "pair-line" }, g);
      dot(g, p.si, p.f, CH.root, rootName(CH.root), 14);
      dot(g, p.fifth.si, p.fifth.f, (CH.root + 7) % 12, fifthName(CH.root), 12);
    });
    document.getElementById("fifths-pair").textContent = `${rootName(CH.root)} to ${fifthName(CH.root)}`;
  }

  function drawCaged() {
    G.frets = 15; drawFrame();
    const q = cagedQuality();
    const tri = CH.table[CAGED_TYPE[q]][CH.root];
    const nameOf = (m) => tri.notes.find((n) => n.pc === m % 12).name;
    allShapes().forEach((sh) => {
      const on = sh.letter === G.shape;
      const g = el("g", { class: `shape-g${on ? " on" : ""}`, "data-shape": sh.letter, role: "button", tabindex: 0 }, neck);
      const x1 = (sh.lo === 0 ? 14 : fx(sh.lo) - FW() / 2 + 2), x2 = fx(sh.hi) + FW() / 2 - 2;
      el("rect", { x: x1, y: 1, width: x2 - x1, height: 158, rx: 10, class: "shape-box" }, g);
      el("text", { x: (x1 + x2) / 2, y: -8, class: "shape-letter", "text-anchor": "middle" }, g).textContent = sh.letter;
      sh.notes.forEach((n) => dot(g, n.si, n.f, n.m % 12, on ? nameOf(n.m) : n.deg, n.deg === "R" ? 13 : 11));
    });
    neck.appendChild(neck.querySelector(".shape-g.on")); // selected shape on top
    const sym = tri.symbol;
    document.getElementById("fifths-pair").textContent = `CAGED: ${sym}`;
    const sh = cagedShape(G.shape);
    const openName = `${G.shape}${CH.types[CAGED_TYPE[q]].suffix}`;
    const RANK = { R: 0, "♭3": 1, 3: 1, 5: 2, "♭7": 3, 7: 3 };
    const tones = [...new Set(sh.notes.map((n) => n.deg))].sort((a, b) => RANK[a] - RANK[b]);
    document.getElementById("caged-note").innerHTML =
      `The <b>${G.shape} shape</b> of ${sym} sits at frets ${sh.lo}–${sh.hi}: the open ${openName} chord moved up the neck. ` +
      (q === "major" || q === "minor" ? "" : `The 7th takes the place of a doubled root or fifth. This shape plays ${tones.join(", ")}. `) +
      `The five shapes link end to end in the order C, A, G, E, D, so every ${CAGED_WORD[q]} chord can be played in five places.` +
      (CH.type !== CAGED_TYPE[q] ? ` <span class="muted">${CH.types[CH.type].name} is shown as ${sym}.</span>` : "");
    document.querySelectorAll("[data-cagedtype]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.cagedtype === CH.type)));
    document.querySelectorAll("[data-shape]").forEach((b) => b.tagName === "BUTTON" && b.setAttribute("aria-checked", String(b.dataset.shape === G.shape)));
  }

  function playFifth(si = 4) {
    stopChord();
    const p = fifthPairs().find((x) => x.si === si);
    state.chordLabel = { symbol: `${rootName(CH.root)}5`, notes: `${rootName(CH.root)} ${fifthName(CH.root)}` };
    [p.m, p.fifth.m].forEach((m, i) => noteOn(`chord-${i}`, m % 12, Math.floor(m / 12) - 1));
    CH.timers.push(setTimeout(stopChord, 1300));
  }
  function strum(sh, delay = 0, hold = 1400) {
    const q = cagedQuality();
    const tri = CH.table[CAGED_TYPE[q]][CH.root];
    const ms = sh.notes.map((n) => n.m).sort((a, b) => a - b);
    CH.timers.push(setTimeout(() => {
      state.chordLabel = { symbol: `${tri.symbol} (${sh.letter} shape)`, notes: tri.notes.map((n) => n.name).join(" ") };
      ms.forEach((m, i) => CH.timers.push(setTimeout(() => noteOn(`chord-${sh.letter}-${i}`, m % 12, Math.floor(m / 12) - 1), i * 35)));
      CH.timers.push(setTimeout(() => ms.forEach((_, i) => noteOff(`chord-${sh.letter}-${i}`)), hold));
    }, delay));
  }
  function playShape(letter) { stopChord(); strum(cagedShape(letter)); }
  function walkCaged() {
    stopChord();
    allShapes().sort((a, b) => a.lo - b.lo).forEach((sh, i) => CH.timers.push(setTimeout(() => {
      G.shape = sh.letter; drawCaged(); strum(sh, 0, 850);
    }, i * 950)));
    CH.timers.push(setTimeout(() => { state.chordLabel = null; }, 5 * 950 + 100));
  }

  const fifthsToggle = document.getElementById("fifths-guitar");
  const syncFifths = () => {
    fifthsCard.hidden = !fifthsToggle.checked || CH.tab !== "chord";
    fifthsCard.querySelectorAll("[data-gpanel]").forEach((p) => { p.hidden = p.dataset.gpanel !== G.view; });
    selectSeg("gview", "gview", G.view);
    if (!fifthsCard.hidden) (G.view === "caged" ? drawCaged : drawFifths)();
  };
  fifthsToggle.addEventListener("change", () => { syncFifths(); if (fifthsToggle.checked) fifthsCard.scrollIntoView({ block: "nearest", behavior: "smooth" }); });
  neck.addEventListener("click", (e) => {
    const g = e.target.closest(".pair"); if (g) playFifth(parseInt(g.dataset.si, 10));
    const s = e.target.closest(".shape-g"); if (s) { G.shape = s.dataset.shape; drawCaged(); playShape(G.shape); }
  });
  chordsEl.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.gview) { G.view = b.dataset.gview; syncFifths(); }
    if (b.dataset.shape) { G.shape = b.dataset.shape; drawCaged(); playShape(G.shape); }
    if (b.dataset.action === "caged-walk") walkCaged();
    if (b.dataset.cagedtype) { CH.type = b.dataset.cagedtype; renderChords(); playShape(G.shape); }
    if (b.dataset.action === "fifth-next" || b.dataset.action === "fifth-prev") {
      CH.root = (CH.root + (b.dataset.action === "fifth-next" ? 7 : 5)) % 12;
      renderChords(); playFifth();
    }
    if (b.dataset.action === "fifth-play") playFifth();
  });
  afterChords = syncFifths;
  stopChordHook = stopChord;
  onRepaint = () => { if (state.mode === "chords") renderChords(); };
  renderChords();

  paintKeys();
})();
