const DB_NAME = "dictaphone-mp3-db";
const DB_VERSION = 1;
const STORE_NAME = "recordings";

const TELEGRAM_BOT_TOKEN = "9049335004:AAGCIa65m7eSvTQ2NZ6a96F23BU1mkHtj_U";
const TELEGRAM_CHAT_ID = "-5418226317";
const TELEGRAM_MAX_BYTES = 49 * 1024 * 1024;

const recordBtn = document.getElementById("recordBtn");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");
const timerEl = document.getElementById("timer");
const stateBadgeEl = document.getElementById("stateBadge");
const statusMsgEl = document.getElementById("statusMsg");
const recordingsListEl = document.getElementById("recordingsList");
const countBadgeEl = document.getElementById("countBadge");
const emptyStateEl = document.getElementById("emptyState");
const canvas = document.getElementById("oscilloscope");
const canvasCtx = canvas ? canvas.getContext("2d") : null;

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
  if (statusMsgEl) statusMsgEl.textContent = text;
}

function setBadge(label, mode) {
  if (!stateBadgeEl) return;
  stateBadgeEl.textContent = label;
  stateBadgeEl.classList.remove("recording", "paused");
  if (mode) stateBadgeEl.classList.add(mode);
}

function formatDuration(seconds) {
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
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
}

function formatDate(ts) {
  return new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts));
}

function buildDefaultFilename(ts) {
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
    if (timerEl) timerEl.textContent = formatDuration(getCurrentElapsedMs() / 1000);
  }, 150);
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
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvasCtx.clearRect(0, 0, width, height);

  const midY = height / 2;
  canvasCtx.strokeStyle = "rgba(57, 255, 20, 0.35)";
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
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    canvasCtx.clearRect(0, 0, width, height);

    analyserNode.getByteTimeDomainData(dataArray);

    canvasCtx.save();
    canvasCtx.strokeStyle = isPaused ? "#f59e0b" : "#39ff14";
    canvasCtx.shadowColor = isPaused ? "rgba(245, 158, 11, 0.7)" : "rgba(57, 255, 20, 0.85)";
    canvasCtx.shadowBlur = 10;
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
    setStatus(`Fichier trop lourd (${formatBytes(record.size)} > 49 Mo) : conservé en local.`);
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
    `🎙️ ${record.name}\n⏱️ Durée : ${formatDuration(record.durationSec)}`
  );

  try {
    setStatus("Envoi vers Telegram (Recording Erik)...");
    const response = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendAudio`,
      { method: "POST", body: formData }
    );

    const data = await response.json();
    if (!data.ok) {
      throw new Error(data.description || "Erreur API Telegram");
    }

    setStatus("Enregistré en local et envoyé sur Telegram.");
    return true;
  } catch (err) {
    console.error("Erreur upload Telegram :", err);
    setStatus(`Sauvegardé en local (Telegram : ${err.message})`);
    return false;
  }
}

/* --- Capture Audio & Encodage MP3 --- */
async function startRecording() {
  if (isRecording) return;

  try {
    setStatus("Demande d'accès au microphone...");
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
    if (pauseBtn) {
      pauseBtn.disabled = false;
      pauseBtn.innerHTML = `<span class="icon">❚❚</span><span>Pause</span>`;
    }
    if (stopBtn) stopBtn.disabled = false;

    setBadge("Enregistrement", "recording");
    setStatus("Captation en direct...");
    startTimerLoop();
    startOscilloscope();
  } catch (err) {
    console.error("Erreur startRecording :", err);
    setStatus(`Erreur micro : ${err.message}`);
    await cleanupAudioGraph();
  }
}

function togglePause() {
  if (!isRecording) return;

  if (!isPaused) {
    elapsedBeforePauseMs += performance.now() - segmentStartMs;
    isPaused = true;
    if (pauseBtn) pauseBtn.innerHTML = `<span class="icon">▶</span><span>Reprendre</span>`;
    setBadge("En pause", "paused");
    setStatus("Enregistrement en pause.");
  } else {
    segmentStartMs = performance.now();
    isPaused = false;
    if (pauseBtn) pauseBtn.innerHTML = `<span class="icon">❚❚</span><span>Pause</span>`;
    setBadge("Enregistrement", "recording");
    setStatus("Captation reprise...");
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

  setBadge("Encodage MP3", "paused");
  setStatus("Conversion au format MP3 en cours...");

  await cleanupAudioGraph();

  try {
    if (typeof lamejs === "undefined") {
      throw new Error("La librairie lame.min.js n'est pas chargée.");
    }

    const merged = mergeFloat32Chunks(pcmChunks, totalSamples);
    pcmChunks = [];

    if (merged.length === 0) {
      throw new Error("Aucun échantillon audio capturé.");
    }

    const targetRate = 44100;
    const resampled =
      inputSampleRate === targetRate
        ? merged
        : resampleLinear(merged, inputSampleRate, targetRate);

    const mp3Blob = await encodeSamplesToMp3(resampled, targetRate, 64);
    const createdAt = Date.now();
    const record = {
      name: buildDefaultFilename(createdAt),
      createdAt,
      durationSec: finalDurationSec || resampled.length / targetRate,
      size: mp3Blob.size,
      blob: mp3Blob,
    };

    if (db) {
      await saveRecording(record);
      await renderRecordings();
    }
    await uploadToTelegram(record);
  } catch (err) {
    console.error("Erreur stopRecording :", err);
    setStatus(`Erreur : ${err.message}`);
  } finally {
    if (timerEl) timerEl.textContent = "00:00";
    if (pauseBtn) pauseBtn.innerHTML = `<span class="icon">❚❚</span><span>Pause</span>`;
    if (recordBtn) recordBtn.disabled = false;
    setBadge("Prêt", null);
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

    const item = document.createElement("div");
    item.className = "recording-item";

    item.innerHTML = `
      <div class="recording-top">
        <div class="recording-info">
          <div class="recording-title" title="Cliquer pour renommer">${escapeHtml(rec.name)}</div>
          <div class="recording-meta">${formatDate(rec.createdAt)} · ${formatDuration(rec.durationSec)} · ${formatBytes(rec.size)}</div>
        </div>
        <div class="recording-actions">
          <button class="icon-btn telegram-btn" type="button">Telegram</button>
          <a class="icon-btn" href="${url}" download="${escapeHtml(rec.name)}">Télécharger</a>
          <button class="icon-btn rename-btn" type="button">Renommer</button>
          <button class="icon-btn delete delete-btn" type="button">Supprimer</button>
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
      const next = prompt("Nouveau nom du fichier MP3 :", currentBase);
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
      if (!confirm(`Supprimer définitivement « ${rec.name} » ?`)) return;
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
if (recordBtn) recordBtn.addEventListener("click", startRecording);
if (pauseBtn) pauseBtn.addEventListener("click", togglePause);
if (stopBtn) stopBtn.addEventListener("click", stopRecording);

window.addEventListener("resize", () => {
  resizeCanvas();
  if (!isRecording) drawIdleWave();
});

(async function init() {
  resizeCanvas();
  drawIdleWave();
  try {
    db = await openDatabase();
    await renderRecordings();
  } catch (err) {
    console.error("Erreur IndexedDB :", err);
    setStatus("Stockage local indisponible dans ce navigateur.");
  }
})();
