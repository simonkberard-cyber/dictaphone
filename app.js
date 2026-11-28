const DB_NAME = "dictaphone-mp3-db";
const DB_VERSION = 1;
const STORE_NAME = "recordings";

const TELEGRAM_BOT_TOKEN = "9049335004:AAGCIa65m7eSvTQ2NZ6a96F23BU1mkHtj_U";
const TELEGRAM_CHAT_ID = "-5418226317";
const TELEGRAM_MAX_BYTES = 49 * 1024 * 1024; // Limite API Bot Telegram (~50 Mo)

const statusLedEl = document.getElementById("statusLed");
const bitrateSelectEl = document.getElementById("bitrateSelect");
const stateLabelEl = document.getElementById("stateLabel");
const formatHintEl = document.getElementById("formatHint");
const timerEl = document.getElementById("timer");
const canvas = document.getElementById("meterCanvas");
const canvasCtx = canvas ? canvas.getContext("2d") : null;
const memoNameInputEl = document.getElementById("memoNameInput");
const recordBtn = document.getElementById("recordBtn");
const recordBtnLabelEl = document.getElementById("recordBtnLabel");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");
const statusMessageEl = document.getElementById("statusMessage");
const recordingsListEl = document.getElementById("recordingsList");
const countBadgeEl = document.getElementById("countBadge");
const emptyStateEl = document.getElementById("emptyState");

let db = null;
let mediaStream = null;
let audioContext = null;
let sourceNode = null;
let analyserNode = null;
let processorNode = null;
let silenceGain = null;

let isRecording = false;
let isPaused = false;
let pcmChunks = [];
let totalSamples = 0;
let inputSampleRate = 44100;

let elapsedBeforePauseMs = 0;
let segmentStartMs = 0;
let timerInterval = null;
let animFrameId = null;
let activeObjectUrls = [];

function setStatus(text) {
  if (statusMessageEl) statusMessageEl.textContent = text;
}

function setState(label, mode) {
  if (stateLabelEl) stateLabelEl.textContent = label;
  if (statusLedEl) {
    statusLedEl.classList.remove("recording", "paused", "is-recording", "is-paused");
    if (mode) {
      statusLedEl.classList.add(mode, `is-${mode}`);
    }
  }
}

function getSelectedBitrate() {
  return bitrateSelectEl ? Number(bitrateSelectEl.value) || 192 : 192;
}

function updateFormatHint() {
  if (formatHintEl) {
    formatHintEl.textContent = `${getSelectedBitrate()} KBPS · MONO`;
  }
}

function formatTimerTenths(ms) {
  const totalTenths = Math.max(0, Math.floor(ms / 100));
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${tenths}`;
}

function formatDurationShort(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(ts) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts));
}

function buildFilename(ts, customTitle) {
  const cleaned = (customTitle || "")
    .trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\.mp3$/i, "");

  if (cleaned) {
    return `${cleaned}.mp3`;
  }

  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `Erik_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}h${pad(d.getMinutes())}m${pad(d.getSeconds())}s.mp3`;
}

function getCurrentElapsedMs() {
  if (!isRecording) return 0;
  if (isPaused) return elapsedBeforePauseMs;
  return elapsedBeforePauseMs + (performance.now() - segmentStartMs);
}

function startTimerLoop() {
  stopTimerLoop();
  timerInterval = setInterval(() => {
    if (timerEl) {
      timerEl.textContent = formatTimerTenths(getCurrentElapsedMs());
    }
  }, 80);
}

function stopTimerLoop() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

/* --- Oscilloscope --- */
function resizeCanvas() {
  if (!canvas || !canvasCtx) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawIdleWave() {
  if (!canvas || !canvasCtx) return;
  const width = canvas.clientWidth || canvas.width;
  const height = canvas.clientHeight || canvas.height;
  canvasCtx.clearRect(0, 0, width, height);

  const midY = height / 2;
  canvasCtx.strokeStyle = "rgba(252, 208, 220, 0.35)";
  canvasCtx.lineWidth = 1.5;
  canvasCtx.beginPath();
  canvasCtx.moveTo(0, midY);
  canvasCtx.lineTo(width, midY);
  canvasCtx.stroke();
}

function startOscilloscope() {
  if (!canvas || !canvasCtx || !analyserNode) return;
  stopOscilloscope();
  const bufferLength = analyserNode.fftSize;
  const dataArray = new Uint8Array(bufferLength);

  const render = () => {
    animFrameId = requestAnimationFrame(render);
    const width = canvas.clientWidth || canvas.width;
    const height = canvas.clientHeight || canvas.height;
    canvasCtx.clearRect(0, 0, width, height);

    analyserNode.getByteTimeDomainData(dataArray);

    canvasCtx.save();
    canvasCtx.strokeStyle = isPaused ? "#f59e0b" : "#fcd0dc";
    canvasCtx.shadowColor = isPaused ? "rgba(245, 158, 11, 0.65)" : "rgba(252, 208, 220, 0.75)";
    canvasCtx.shadowBlur = 8;
    canvasCtx.lineWidth = 2;
    canvasCtx.beginPath();

    const sliceWidth = width / bufferLength;
    let x = 0;

    for (let i = 0; i < bufferLength; i++) {
      const v = dataArray[i] / 128.0;
      const y = (v * height) / 2;
      if (i === 0) canvasCtx.moveTo(x, y);
      else canvasCtx.lineTo(x, y);
      x += sliceWidth;
    }

    canvasCtx.lineTo(width, height / 2);
    canvasCtx.stroke();
    canvasCtx.restore();
  };

  render();
}

function stopOscilloscope() {
  if (animFrameId) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
  drawIdleWave();
}

/* --- Envoi vers Telegram --- */
async function uploadToTelegram(record) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return false;

  if (record.size > TELEGRAM_MAX_BYTES) {
    setStatus(`Saved locally (${formatBytes(record.size)} exceeds Telegram's 49 MB bot limit).`);
    return false;
  }

  const formData = new FormData();
  formData.append("chat_id", TELEGRAM_CHAT_ID);
  formData.append("audio", record.blob, record.name);
  formData.append("title", record.name.replace(/\.mp3$/i, ""));
  formData.append("performer", "Erik Pema Kunsang");
  formData.append("duration", Math.round(record.durationSec));
  formData.append(
    "caption",
    `🎙️ ${record.name}\n⏱️ Duration: ${formatDurationShort(record.durationSec)}`
  );

  try {
    setStatus("Sending MP3 to Telegram (Recording Erik)...");
    const response = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendAudio`,
      { method: "POST", body: formData }
    );

    const data = await response.json();
    if (!data.ok) {
      throw new Error(data.description || "Telegram API error");
    }

    setStatus("Saved locally & sent to Telegram.");
    return true;
  } catch (err) {
    console.error("Telegram upload error:", err);
    setStatus(`Saved locally (Telegram error: ${err.message})`);
    return false;
  }
}

/* --- Capture Audio & Encodage MP3 --- */
async function startRecording() {
  if (isRecording) return;

  try {
    setStatus("Requesting microphone access...");
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioContext = new AudioCtx();
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }

    inputSampleRate = audioContext.sampleRate;
    pcmChunks = [];
    totalSamples = 0;

    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    analyserNode = audioContext.createAnalyser();
    analyserNode.fftSize = 1024;
    analyserNode.smoothingTimeConstant = 0.85;

    processorNode = audioContext.createScriptProcessor(4096, 1, 1);
    silenceGain = audioContext.createGain();
    silenceGain.gain.value = 0;

    processorNode.onaudioprocess = (event) => {
      if (!isRecording || isPaused) return;
      const input = event.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input.length);
      copy.set(input);
      pcmChunks.push(copy);
      totalSamples += copy.length;
    };

    sourceNode.connect(analyserNode);
    analyserNode.connect(processorNode);
    processorNode.connect(silenceGain);
    silenceGain.connect(audioContext.destination);

    isRecording = true;
    isPaused = false;
    elapsedBeforePauseMs = 0;
    segmentStartMs = performance.now();

    if (recordBtn) recordBtn.disabled = true;
    if (bitrateSelectEl) bitrateSelectEl.disabled = true;
    if (pauseBtn) {
      pauseBtn.disabled = false;
      pauseBtn.textContent = "Pause";
    }
    if (stopBtn) stopBtn.disabled = false;

    setState("RECORDING", "recording");
    setStatus("Recording live...");
    startTimerLoop();
    startOscilloscope();
  } catch (err) {
    console.error("startRecording error:", err);
    setStatus(`Microphone error: ${err.message}`);
    await cleanupAudioGraph();
  }
}

function togglePause() {
  if (!isRecording) return;

  if (!isPaused) {
    elapsedBeforePauseMs += performance.now() - segmentStartMs;
    isPaused = true;
    if (pauseBtn) pauseBtn.textContent = "Resume";
    setState("PAUSED", "paused");
    setStatus("Recording paused.");
  } else {
    segmentStartMs = performance.now();
    isPaused = false;
    if (pauseBtn) pauseBtn.textContent = "Pause";
    setState("RECORDING", "recording");
    setStatus("Recording resumed...");
  }
}

async function stopRecording() {
  if (!isRecording) return;

  const finalDurationSec = getCurrentElapsedMs() / 1000;
  isRecording = false;
  isPaused = false;

  if (recordBtn) recordBtn.disabled = true;
  if (pauseBtn) pauseBtn.disabled = true;
  if (stopBtn) stopBtn.disabled = true;
  stopTimerLoop();
  stopOscilloscope();

  setState("ENCODING", "paused");
  setStatus("Encoding MP3...");

  await cleanupAudioGraph();

  try {
    if (typeof lamejs === "undefined") {
      throw new Error("lame.min.js is not loaded.");
    }

    const merged = mergeFloat32Chunks(pcmChunks, totalSamples);
    pcmChunks = [];

    if (merged.length === 0) {
      throw new Error("No audio samples captured.");
    }

    const targetRate = 44100;
    const bitrate = getSelectedBitrate();
    const resampled =
      inputSampleRate === targetRate
        ? merged
        : resampleLinear(merged, inputSampleRate, targetRate);

    const mp3Blob = await encodeSamplesToMp3(resampled, targetRate, bitrate);
    const createdAt = Date.now();
    const customTitle = memoNameInputEl ? memoNameInputEl.value : "";
    const record = {
      name: buildFilename(createdAt, customTitle),
      createdAt,
      durationSec: finalDurationSec || resampled.length / targetRate,
      size: mp3Blob.size,
      bitrate,
      blob: mp3Blob,
    };

    if (memoNameInputEl) memoNameInputEl.value = "";

    if (db) {
      await saveRecording(record);
      await renderRecordings();
    }
    await uploadToTelegram(record);
  } catch (err) {
    console.error("stopRecording error:", err);
    setStatus(`Error: ${err.message}`);
  } finally {
    if (timerEl) timerEl.textContent = "00:00.0";
    if (pauseBtn) pauseBtn.textContent = "Pause";
    if (recordBtn) recordBtn.disabled = false;
    if (bitrateSelectEl) bitrateSelectEl.disabled = false;
    setState("READY", null);
  }
}

async function cleanupAudioGraph() {
  if (processorNode) {
    processorNode.disconnect();
    processorNode.onaudioprocess = null;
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
  if (silenceGain) {
    silenceGain.disconnect();
    silenceGain = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (audioContext) {
    await audioContext.close();
    audioContext = null;
  }
}

function mergeFloat32Chunks(chunks, length) {
  const result = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function resampleLinear(samples, fromRate, toRate) {
  const ratio = fromRate / toRate;
  const newLength = Math.round(samples.length / ratio);
  const output = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] || 0;
    const s1 = samples[idx + 1] !== undefined ? samples[idx + 1] : s0;
    output[i] = s0 + frac * (s1 - s0);
  }
  return output;
}

function floatTo16BitPCM(float32Array) {
  const int16 = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return int16;
}

function encodeSamplesToMp3(floatSamples, sampleRate, bitrateKbps) {
  return new Promise((resolve) => {
    const pcm16 = floatTo16BitPCM(floatSamples);
    const encoder = new lamejs.Mp3Encoder(1, sampleRate, bitrateKbps);
    const mp3Data = [];
    const blockSize = 1152 * 40;
    let offset = 0;

    function processChunk() {
      const end = Math.min(offset + blockSize, pcm16.length);
      const slice = pcm16.subarray(offset, end);
      const mp3buf = encoder.encodeBuffer(slice);
      if (mp3buf.length > 0) {
        mp3Data.push(mp3buf);
      }
      offset = end;

      if (offset < pcm16.length) {
        setTimeout(processChunk, 0);
      } else {
        const tail = encoder.flush();
        if (tail.length > 0) {
          mp3Data.push(tail);
        }
        resolve(new Blob(mp3Data, { type: "audio/mpeg" }));
      }
    }

    processChunk();
  });
}

/* --- Stockage Local IndexedDB --- */
function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, {
          keyPath: "id",
          autoIncrement: true,
        });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function saveRecording(record) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).add(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function getAllRecordings() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => b.createdAt - a.createdAt);
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

function updateRecordingName(id, newName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(id);
    req.onsuccess = () => {
      const item = req.result;
      if (!item) return resolve();
      item.name = newName;
      store.put(item);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function deleteRecording(id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* --- Rendu de la Liste --- */
async function renderRecordings() {
  if (!recordingsListEl) return;
  activeObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  activeObjectUrls = [];

  const recordings = await getAllRecordings();
  if (countBadgeEl) countBadgeEl.textContent = recordings.length;
  recordingsListEl.innerHTML = "";

  if (recordings.length === 0) {
    if (emptyStateEl) emptyStateEl.hidden = false;
    return;
  }

  if (emptyStateEl) emptyStateEl.hidden = true;

  for (const rec of recordings) {
    const url = URL.createObjectURL(rec.blob);
    activeObjectUrls.push(url);

    const item = document.createElement("li");
    item.className = "recording-item";

    item.innerHTML = `
      <div class="recording-top">
        <div class="recording-info">
          <div class="recording-title" title="Click to rename">${escapeHtml(rec.name)}</div>
          <div class="recording-meta">${formatDate(rec.createdAt)} · ${formatDurationShort(rec.durationSec)} · ${formatBytes(rec.size)}</div>
        </div>
        <div class="recording-actions">
          <button class="icon-btn telegram-btn" type="button">Telegram</button>
          <a class="icon-btn" href="${url}" download="${escapeHtml(rec.name)}">Download</a>
          <button class="icon-btn rename-btn" type="button">Rename</button>
          <button class="icon-btn delete delete-btn" type="button">Delete</button>
        </div>
      </div>
      <audio controls preload="metadata" src="${url}"></audio>
    `;

    const telegramBtn = item.querySelector(".telegram-btn");
    const renameBtn = item.querySelector(".rename-btn");
    const titleEl = item.querySelector(".recording-title");
    const deleteBtn = item.querySelector(".delete-btn");

    telegramBtn.addEventListener("click", async () => {
      telegramBtn.disabled = true;
      await uploadToTelegram(rec);
      telegramBtn.disabled = false;
    });

    const handleRename = async () => {
      const currentBase = rec.name.replace(/\.mp3$/i, "");
      const next = prompt("New MP3 filename:", currentBase);
      if (next === null) return;
      const cleaned = next.trim().replace(/[\\/:*?"<>|]/g, "-");
      if (!cleaned) return;
      const finalName = cleaned.toLowerCase().endsWith(".mp3") ? cleaned : `${cleaned}.mp3`;
      await updateRecordingName(rec.id, finalName);
      await renderRecordings();
    };

    renameBtn.addEventListener("click", handleRename);
    titleEl.addEventListener("click", handleRename);

    deleteBtn.addEventListener("click", async () => {
      if (!confirm(`Delete "${rec.name}" permanently?`)) return;
      await deleteRecording(rec.id);
      await renderRecordings();
    });

    recordingsListEl.appendChild(item);
  }
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* --- Initialisation --- */
if (bitrateSelectEl) bitrateSelectEl.addEventListener("change", updateFormatHint);
if (recordBtn) recordBtn.addEventListener("click", startRecording);
if (pauseBtn) pauseBtn.addEventListener("click", togglePause);
if (stopBtn) stopBtn.addEventListener("click", stopRecording);

window.addEventListener("resize", () => {
  resizeCanvas();
  if (!isRecording) drawIdleWave();
});

(async function init() {
  updateFormatHint();
  resizeCanvas();
  drawIdleWave();
  try {
    db = await openDatabase();
    await renderRecordings();
  } catch (err) {
    console.error("IndexedDB error:", err);
    setStatus("Local browser storage unavailable.");
  }
})();
