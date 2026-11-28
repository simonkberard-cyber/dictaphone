const statusLed = document.getElementById("statusLed");
const stateLabel = document.getElementById("stateLabel");
const formatHint = document.getElementById("formatHint");
const timerEl = document.getElementById("timer");
const meterCanvas = document.getElementById("meterCanvas");
const meterCtx = meterCanvas.getContext("2d");
const memoNameInput = document.getElementById("memoNameInput");
const bitrateSelect = document.getElementById("bitrateSelect");
const recordBtn = document.getElementById("recordBtn");
const recordBtnLabel = document.getElementById("recordBtnLabel");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");
const statusMessage = document.getElementById("statusMessage");
const recordingsList = document.getElementById("recordingsList");
const emptyState = document.getElementById("emptyState");
const countBadge = document.getElementById("countBadge");

const DB_NAME = "dictaphone_mp3_db";
const DB_VERSION = 1;
const STORE_NAME = "recordings";
const LAME_SAMPLE_RATES = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);

let mediaStream = null;
let audioContext = null;
let sourceNode = null;
let analyserNode = null;
let processorNode = null;
let muteGainNode = null;

let pcmChunks = [];
let captureSampleRate = 44100;
let isRecording = false;
let isPaused = false;
let elapsedMs = 0;
let segmentStartMs = 0;
let timerIntervalId = null;
let animFrameId = null;

const BAR_COUNT = 44;
const barLevels = new Array(BAR_COUNT).fill(0.05);
const activeObjectUrls = new Set();

function setStatus(text, isError = false) {
  statusMessage.textContent = text;
  statusMessage.classList.toggle("error", isError);
}

function updateFormatHint() {
  formatHint.textContent = `${bitrateSelect.value} KBPS · MONO`;
}

function formatTimer(ms) {
  const totalTenths = Math.floor(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

function formatDuration(sec) {
  if (!Number.isFinite(sec)) return "--:--";
  const whole = Math.max(0, Math.round(sec));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeFilename(title) {
  const clean = (title || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 80);
  return `${clean || defaultMemoStem()}.mp3`;
}

function defaultMemoStem() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `memo_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function drawMeter(activeLevel = 0) {
  const { width, height } = meterCanvas;
  meterCtx.clearRect(0, 0, width, height);

  if (isRecording && !isPaused) {
    barLevels.shift();
    barLevels.push(Math.max(0.06, Math.min(1, activeLevel)));
  } else if (!isRecording) {
    for (let i = 0; i < barLevels.length; i += 1) {
      barLevels[i] = Math.max(0.05, barLevels[i] * 0.84);
    }
  }

  const gap = 3;
  const barWidth = (width - gap * (BAR_COUNT + 1)) / BAR_COUNT;
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const level = barLevels[i];
    const barHeight = Math.max(2, Math.round(level * (height - 10)));
    const x = Math.round(gap + i * (barWidth + gap));
    const y = Math.round((height - barHeight) / 2);

    if (isRecording && !isPaused && i >= BAR_COUNT - 4 && level > 0.75) {
      meterCtx.fillStyle = "#d92626";
    } else if (isRecording && !isPaused) {
      meterCtx.fillStyle = "#f4f4f1";
    } else if (isPaused) {
      meterCtx.fillStyle = "#d98a16";
    } else {
      meterCtx.fillStyle = "#343432";
    }

    meterCtx.fillRect(x, y, Math.max(2, Math.floor(barWidth)), barHeight);
  }
}

function startMeterLoop() {
  if (!analyserNode) return;
  const buffer = new Uint8Array(analyserNode.frequencyBinCount);

  const tick = () => {
    analyserNode.getByteTimeDomainData(buffer);
    let sumSq = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const sample = (buffer[i] - 128) / 128;
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / buffer.length);
    drawMeter(rms * 3.6);
    animFrameId = requestAnimationFrame(tick);
  };

  animFrameId = requestAnimationFrame(tick);
}

function stopMeterLoop() {
  if (animFrameId) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
  drawMeter(0);
}

function updateControlsUI(mode) {
  statusLed.className = "led";
  if (mode === "recording") {
    statusLed.classList.add("recording");
    stateLabel.textContent = "REC";
    recordBtn.disabled = true;
    recordBtnLabel.textContent = "Enregistrement";
    pauseBtn.disabled = false;
    pauseBtn.textContent = "Pause";
    stopBtn.disabled = false;
    bitrateSelect.disabled = true;
  } else if (mode === "paused") {
    statusLed.classList.add("paused");
    stateLabel.textContent = "PAUSE";
    recordBtn.disabled = true;
    pauseBtn.disabled = false;
    pauseBtn.textContent = "Reprendre";
    stopBtn.disabled = false;
    bitrateSelect.disabled = true;
  } else if (mode === "encoding") {
    statusLed.classList.add("encoding");
    stateLabel.textContent = "ENCODAGE";
    recordBtn.disabled = true;
    pauseBtn.disabled = true;
    stopBtn.disabled = true;
    bitrateSelect.disabled = true;
  } else {
    stateLabel.textContent = "PRÊT";
    recordBtn.disabled = false;
    recordBtnLabel.textContent = "Enregistrer";
    pauseBtn.disabled = true;
    pauseBtn.textContent = "Pause";
    stopBtn.disabled = true;
    bitrateSelect.disabled = false;
  }
}

function startTimer() {
  segmentStartMs = performance.now();
  timerIntervalId = setInterval(() => {
    const total = elapsedMs + (performance.now() - segmentStartMs);
    timerEl.textContent = formatTimer(total);
  }, 50);
}

function pauseTimer() {
  if (timerIntervalId) {
    clearInterval(timerIntervalId);
    timerIntervalId = null;
  }
  elapsedMs += performance.now() - segmentStartMs;
  timerEl.textContent = formatTimer(elapsedMs);
}

function resetTimer() {
  if (timerIntervalId) {
    clearInterval(timerIntervalId);
    timerIntervalId = null;
  }
  elapsedMs = 0;
  timerEl.textContent = "00:00.0";
}

function cleanupAudioGraph() {
  stopMeterLoop();
  if (processorNode) {
    processorNode.onaudioprocess = null;
    processorNode.disconnect();
    processorNode = null;
  }
  if (analyserNode) {
    analyserNode.disconnect();
    analyserNode = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (muteGainNode) {
    muteGainNode.disconnect();
    muteGainNode = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
  }
}

function mergeFloatChunks(chunks) {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function resampleLinear(samples, fromRate, toRate) {
  if (fromRate === toRate || samples.length === 0) {
    return samples;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[idx + 1] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

function floatToInt16(floatSamples) {
  const int16 = new Int16Array(floatSamples.length);
  for (let i = 0; i < floatSamples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, floatSamples[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return int16;
}

function encodeSamplesToMp3(floatSamples, inputRate, bitrateKbps, onProgress) {
  return new Promise((resolve, reject) => {
    if (!window.lamejs || !window.lamejs.Mp3Encoder) {
      reject(new Error("Encodeur MP3 introuvable (lame.min.js)."));
      return;
    }

    const targetRate = LAME_SAMPLE_RATES.has(inputRate) ? inputRate : 44100;
    const normalized = resampleLinear(floatSamples, inputRate, targetRate);
    const pcm16 = floatToInt16(normalized);

    const encoder = new window.lamejs.Mp3Encoder(1, targetRate, bitrateKbps);
    const frameBlock = 1152 * 40;
    const mp3Parts = [];
    let offset = 0;

    function processSlice() {
      try {
        const end = Math.min(offset + frameBlock, pcm16.length);
        const slice = pcm16.subarray(offset, end);
        const encoded = encoder.encodeBuffer(slice);
        if (encoded.length > 0) {
          mp3Parts.push(new Uint8Array(encoded));
        }
        offset = end;

        if (onProgress) {
          onProgress(Math.round((offset / pcm16.length) * 100));
        }

        if (offset < pcm16.length) {
          setTimeout(processSlice, 0);
        } else {
          const tail = encoder.flush();
          if (tail.length > 0) {
            mp3Parts.push(new Uint8Array(tail));
          }
          const blob = new Blob(mp3Parts, { type: "audio/mpeg" });
          resolve({
            blob,
            duration: normalized.length / targetRate,
          });
        }
      } catch (err) {
        reject(err);
      }
    }

    setTimeout(processSlice, 0);
  });
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetAll() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const rows = (req.result || []).sort((a, b) => b.createdAt - a.createdAt);
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

async function dbPut(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function dbDelete(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function startRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus("Micro non supporté (HTTPS requis en ligne).", true);
    return;
  }

  setStatus("");
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    setStatus(`Accès micro refusé : ${err.message}`, true);
    return;
  }

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioContext = new AudioCtx();
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    captureSampleRate = audioContext.sampleRate;

    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    analyserNode = audioContext.createAnalyser();
    analyserNode.fftSize = 512;

    processorNode = audioContext.createScriptProcessor(4096, 1, 1);
    muteGainNode = audioContext.createGain();
    muteGainNode.gain.value = 0;

    pcmChunks = [];
    processorNode.onaudioprocess = (event) => {
      if (!isRecording || isPaused) return;
      const input = event.inputBuffer.getChannelData(0);
      pcmChunks.push(new Float32Array(input));
    };

    sourceNode.connect(analyserNode);
    sourceNode.connect(processorNode);
    processorNode.connect(muteGainNode);
    muteGainNode.connect(audioContext.destination);

    elapsedMs = 0;
    isRecording = true;
    isPaused = false;
    startTimer();
    startMeterLoop();
    updateControlsUI("recording");
    setStatus("Enregistrement en cours...");
  } catch (err) {
    cleanupAudioGraph();
    setStatus(`Impossible de démarrer l'audio : ${err.message}`, true);
  }
}

function togglePause() {
  if (!isRecording) return;
  if (!isPaused) {
    isPaused = true;
    pauseTimer();
    updateControlsUI("paused");
    setStatus("Enregistrement en pause.");
  } else {
    isPaused = false;
    startTimer();
    updateControlsUI("recording");
    setStatus("Reprise de l'enregistrement...");
  }
}

async function stopAndEncode() {
  if (!isRecording) return;
  if (!isPaused) {
    pauseTimer();
  }
  isRecording = false;
  isPaused = false;

  const chunksSnapshot = pcmChunks;
  const sampleRate = captureSampleRate;
  pcmChunks = [];
  cleanupAudioGraph();

  const merged = mergeFloatChunks(chunksSnapshot);
  if (merged.length === 0) {
    resetTimer();
    updateControlsUI("idle");
    setStatus("Aucun signal audio capturé.", true);
    return;
  }

  const bitrate = Number(bitrateSelect.value) || 192;
  updateControlsUI("encoding");
  setStatus("Encodage MP3... 0%");

  try {
    const { blob, duration } = await encodeSamplesToMp3(merged, sampleRate, bitrate, (pct) => {
      setStatus(`Encodage MP3... ${pct}%`);
    });

    const rawTitle = memoNameInput.value.trim();
    const title = rawTitle || defaultMemoStem().replace(/_/g, " ");
    const filename = sanitizeFilename(rawTitle || defaultMemoStem());

    const record = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title,
      filename,
      blob,
      size: blob.size,
      duration,
      bitrate,
      createdAt: Date.now(),
    };

    await dbPut(record);
    memoNameInput.value = "";
    setStatus(`MP3 enregistré : ${filename}`);
    await loadRecordings();
  } catch (err) {
    setStatus(`Erreur d'encodage : ${err.message}`, true);
  } finally {
    resetTimer();
    updateControlsUI("idle");
  }
}

async function renameRecording(rec) {
  const nextTitle = window.prompt("Nouveau nom du mémo :", rec.title);
  if (nextTitle === null || !nextTitle.trim()) return;

  const trimmed = nextTitle.trim();
  rec.title = trimmed;
  rec.filename = sanitizeFilename(trimmed);
  await dbPut(rec);
  setStatus(`Renommé : ${rec.filename}`);
  await loadRecordings();
}

async function deleteRecording(rec) {
  if (!window.confirm(`Supprimer « ${rec.filename} » ?`)) return;
  await dbDelete(rec.id);
  setStatus(`Supprimé : ${rec.filename}`);
  await loadRecordings();
}

function renderRecordings(recordings) {
  for (const url of activeObjectUrls) {
    URL.revokeObjectURL(url);
  }
  activeObjectUrls.clear();

  recordingsList.innerHTML = "";
  countBadge.textContent = String(recordings.length);
  emptyState.style.display = recordings.length ? "none" : "block";

  for (const rec of recordings) {
    const li = document.createElement("li");
    li.className = "recording-item";

    const top = document.createElement("div");
    top.className = "recording-top";

    const info = document.createElement("div");
    const title = document.createElement("div");
    title.className = "recording-title";
    title.textContent = rec.title;

    const meta = document.createElement("div");
    meta.className = "recording-meta";
    meta.textContent = `${formatDuration(rec.duration)} · ${formatBytes(rec.size)} · ${rec.bitrate} KBPS`;

    info.appendChild(title);
    info.appendChild(meta);

    const actions = document.createElement("div");
    actions.className = "recording-actions";

    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.className = "icon-btn";
    renameBtn.textContent = "Renommer";
    renameBtn.addEventListener("click", () => renameRecording(rec));

    const objectUrl = URL.createObjectURL(rec.blob);
    activeObjectUrls.add(objectUrl);

    const downloadLink = document.createElement("a");
    downloadLink.className = "icon-btn";
    downloadLink.href = objectUrl;
    downloadLink.download = rec.filename;
    downloadLink.textContent = "MP3";

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "icon-btn danger";
    deleteBtn.textContent = "Suppr";
    deleteBtn.addEventListener("click", () => deleteRecording(rec));

    actions.appendChild(renameBtn);
    actions.appendChild(downloadLink);
    actions.appendChild(deleteBtn);

    top.appendChild(info);
    top.appendChild(actions);

    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "metadata";
    audio.src = objectUrl;

    li.appendChild(top);
    li.appendChild(audio);
    recordingsList.appendChild(li);
  }
}

async function loadRecordings() {
  try {
    const recordings = await dbGetAll();
    renderRecordings(recordings);
  } catch (err) {
    setStatus(`Stockage local indisponible : ${err.message}`, true);
  }
}

bitrateSelect.addEventListener("change", updateFormatHint);
recordBtn.addEventListener("click", startRecording);
pauseBtn.addEventListener("click", togglePause);
stopBtn.addEventListener("click", stopAndEncode);

updateFormatHint();
drawMeter(0);
loadRecordings();
