// Chromatone marketing page: color marquee, playable keyboard, reveals, feature swap.
(() => {
  document.documentElement.classList.add("js");
  // Same colors and names as the app (Rails Note model, chromatic map).
  const NOTES = [
    ["C", "#E10600", "#fff", "Scarlet"], ["C♯", "#FF4F00", "#000", "Ember"], ["D", "#FF9500", "#fff", "Tangerine"],
    ["D♯", "#FFD000", "#000", "Marigold"], ["E", "#8CD000", "#fff", "Lime"], ["F", "#00A83E", "#fff", "Emerald"],
    ["F♯", "#00A99D", "#000", "Jade"], ["G", "#0091EA", "#fff", "Azure"], ["G♯", "#1A3FE0", "#000", "Cobalt"],
    ["A", "#6A1BD8", "#fff", "Violet"], ["A♯", "#A100C9", "#000", "Amethyst"], ["B", "#E0007A", "#fff", "Fuchsia"],
  ];
  const readable = (hex) => { // marquee chips pick whichever ink reads best
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#000" : "#fff";
  };

  // marquee (content duplicated once for a seamless loop)
  const track = document.getElementById("marquee");
  const chips = NOTES.map(([n, c, , name]) => `<span class="chip" style="--c:${c};--i:${readable(c)}"><b>${n}</b><span>${name}</span></span>`).join("");
  track.innerHTML = chips + chips;

  // playable keyboard: C4 to C5 using the app's acoustic guitar recordings
  const keysEl = document.getElementById("try-keys");
  const stage = document.getElementById("try-stage");
  const rNote = document.getElementById("try-note"), rColor = document.getElementById("try-color");
  const KEYS = "awsedftgyhujk";
  const WHITE = [0, 2, 4, 5, 7, 9, 11, 12];
  const BLACK = { 1: 1, 3: 2, 6: 4, 8: 5, 10: 6 }; // semitone -> white-key boundary
  const buttons = {};
  for (let s = 0; s <= 12; s++) {
    const [n, c, ink] = NOTES[s % 12];
    const b = document.createElement("button");
    b.type = "button";
    const black = s in BLACK;
    b.className = `tk ${black ? "black" : "white"}`;
    b.style.setProperty("--c", c);
    b.style.setProperty("--i", ink);
    if (black) b.style.setProperty("--k", BLACK[s]);
    b.innerHTML = `${n}<small>${KEYS[s].toUpperCase()}</small>`;
    b.setAttribute("aria-label", `${n}${s === 12 ? 5 : 4}, ${NOTES[s % 12][3]}`);
    b.dataset.s = s;
    keysEl.appendChild(b);
    buttons[s] = b;
  }
  WHITE.forEach((s, i) => { buttons[s].style.gridColumn = String(i + 1); buttons[s].style.gridRow = "1"; });

  let ctx = null;
  const buffers = {};
  const SAMPLE = { 0: "C", 3: "Eb", 6: "Gb", 9: "A" };
  const loadSample = async (name, oct) => {
    const key = `${name}${oct}`;
    if (!buffers[key]) buffers[key] = fetch(`app/samples/acoustic_guitar_steel/${key}.mp3`).then((r) => r.arrayBuffer()).then((a) => ctx.decodeAudioData(a));
    return buffers[key];
  };
  const audio = () => {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    return ctx;
  };
  async function play(s) {
    const ac = audio();
    const midi = 60 + s;
    const diff = [0, 1, -1][midi % 3]; // nearest recorded note: C, E♭, G♭ or A
    const srcMidi = midi - diff;
    const oct = Math.floor(srcMidi / 12) - 1;
    try {
      const buf = await loadSample(SAMPLE[srcMidi % 12], oct);
      const src = ac.createBufferSource();
      const g = ac.createGain();
      src.buffer = buf;
      src.playbackRate.value = 2 ** (diff / 12);
      g.gain.setValueAtTime(0.9, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 2.2);
      src.connect(g).connect(ac.destination);
      src.start();
      src.stop(ac.currentTime + 2.3);
    } catch (_) { // fall back to a soft tone if the recording can't load
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = "triangle"; o.frequency.value = 440 * 2 ** ((midi - 69) / 12);
      g.gain.setValueAtTime(0.25, ac.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 1.4);
      o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + 1.5);
    }
  }
  let held = 0;
  function down(s) {
    const [n, c, , name] = NOTES[s % 12];
    buttons[s].classList.add("down");
    stage.classList.add("lit");
    stage.style.setProperty("--lit", c);
    stage.style.setProperty("--ink", readable(c));
    rNote.textContent = n;
    rColor.textContent = `${name} · ${n}${s === 12 ? 5 : 4}`;
    held++;
    play(s);
  }
  function up(s) {
    if (!buttons[s].classList.contains("down")) return;
    buttons[s].classList.remove("down");
    held = Math.max(0, held - 1);
  }
  keysEl.addEventListener("pointerdown", (e) => {
    const b = e.target.closest(".tk"); if (!b) return;
    e.preventDefault();
    const s = parseInt(b.dataset.s, 10);
    down(s);
    const release = () => { up(s); window.removeEventListener("pointerup", release); window.removeEventListener("pointercancel", release); };
    window.addEventListener("pointerup", release); window.addEventListener("pointercancel", release);
  });
  keysEl.addEventListener("keydown", (e) => { // Enter/Space on a focused key
    const b = e.target.closest(".tk");
    if (b && (e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); down(+b.dataset.s); setTimeout(() => up(+b.dataset.s), 220); }
  });
  const tryVisible = () => { const r = stage.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; };
  window.addEventListener("keydown", (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || !tryVisible()) return;
    const s = KEYS.indexOf(e.key.toLowerCase()); if (s < 0) return;
    down(s);
  });
  window.addEventListener("keyup", (e) => { const s = KEYS.indexOf(e.key.toLowerCase()); if (s >= 0) up(s); });

  // reveals
  const io = new IntersectionObserver((es) => es.forEach((en) => { if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); } }), { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });
  document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

  // features: the sticky screenshot follows the item in the middle of the screen
  const feats = [...document.querySelectorAll(".feat")];
  const imgs = [...document.querySelectorAll("[data-feat-img]")];
  const setFeat = (key) => {
    feats.forEach((f) => f.classList.toggle("on", f.dataset.feat === key));
    imgs.forEach((i) => i.classList.toggle("on", i.dataset.featImg === key));
  };
  const fio = new IntersectionObserver((es) => es.forEach((en) => { if (en.isIntersecting) setFeat(en.target.dataset.feat); }), { rootMargin: "-45% 0px -45% 0px" });
  feats.forEach((f) => fio.observe(f));
  setFeat("play");

  // nav border once scrolled
  const nav = document.getElementById("nav");
  const onScroll = () => nav.classList.toggle("scrolled", scrollY > 8);
  addEventListener("scroll", onScroll, { passive: true }); onScroll();
})();
