(() => {
  'use strict';

  const DB_NAME = 'soundpad_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'pads';

  const PRESET_COLORS = [
    '#ef4444', // Red
    '#f97316', // Orange
    '#eab308', // Yellow
    '#22c55e', // Green
    '#06b6d4', // Cyan
    '#3b82f6', // Blue
    '#8b5cf6', // Purple
    '#ec4899', // Pink
    '#64748b'  // Slate
  ];

  const MODES = [
    { key: 'retrigger', icon: '🔁', label: '連打' },
    { key: 'toggle', icon: '⏯️', label: 'トグル' },
    { key: 'poly', icon: '🎶', label: '重ね' }
  ];

  let db = null;
  let audioCtx = null;
  let pads = [];
  let editMode = false;
  let modeIndex = 0;

  // キャッシュ: padId -> AudioBuffer
  const decodedCache = new Map();
  // 再生中のノード管理: padId -> Set<{ source, gain, stopTimer, rafId, startAt, duration }>
  const activePlaybacks = new Map();

  // モーダル編集中の一時データ
  let draftAudio = {
    buffer: null,      // AudioBuffer
    arrayBuffer: null, // ArrayBuffer
    fileName: '',
    mimeType: '',
    duration: 0,
    peaks: []
  };
  let previewState = null; // { source, rafId, startAt, startOffset, duration }

  // DOM要素
  const padGrid = document.getElementById('padGrid');
  const emptyHint = document.getElementById('emptyHint');
  const addPadBtn = document.getElementById('addPadBtn');
  const modeBtn = document.getElementById('modeBtn');
  const modeIcon = document.getElementById('modeIcon');
  const modeLabel = document.getElementById('modeLabel');
  const stopAllBtn = document.getElementById('stopAllBtn');
  const editToggleBtn = document.getElementById('editToggleBtn');
  const editToggleLabel = document.getElementById('editToggleLabel');

  const editorModal = document.getElementById('editorModal');
  const modalTitle = document.getElementById('modalTitle');
  const closeModalBtn = document.getElementById('closeModalBtn');
  const cancelModalBtn = document.getElementById('cancelModalBtn');
  const padForm = document.getElementById('padForm');
  const padIdInput = document.getElementById('padIdInput');
  const padNameInput = document.getElementById('padNameInput');
  const colorSwatches = document.getElementById('colorSwatches');
  const customColorInput = document.getElementById('customColorInput');
  const audioFileInput = document.getElementById('audioFileInput');
  const fileBtnText = document.getElementById('fileBtnText');
  const fileInfoLine = document.getElementById('fileInfoLine');
  const fileErrorLine = document.getElementById('fileErrorLine');
  const audioControls = document.getElementById('audioControls');
  const waveformCanvas = document.getElementById('waveformCanvas');
  const waveformRangeLabel = document.getElementById('waveformRangeLabel');
  const startRange = document.getElementById('startRange');
  const endRange = document.getElementById('endRange');
  const startTimeInput = document.getElementById('startTimeInput');
  const endTimeInput = document.getElementById('endTimeInput');
  const volumeRange = document.getElementById('volumeRange');
  const volumeLabel = document.getElementById('volumeLabel');
  const previewBtn = document.getElementById('previewBtn');
  const deletePadBtn = document.getElementById('deletePadBtn');

  let selectedColor = PRESET_COLORS[5];

  // --- IndexedDB ---
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getAllPads() {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result || []).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  }

  function putPad(pad) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(pad);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  function removePadFromDB(id) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // --- AudioContext (iOS Safariアンロック & 消音モード回避対応) ---
  // 0.25秒の無音WAV (8kHz, 8bit, mono): iOSで<audio>再生によりサイレントスイッチを貫通させる
  const SILENT_WAV_URI = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
  let keepAliveAudio = null;
  let keepAliveStopTimer = null;

  function makeSilentWavDataUri() {
    // 0.2秒 (8000Hz * 0.2 = 1600サンプル) の無音PCM WAVを動的生成
    const numSamples = 1600;
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 8000, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples, true);
    for (let i = 0; i < numSamples; i++) view.setUint8(44 + i, 128);
    let binary = '';
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return 'data:audio/wav;base64,' + btoa(binary);
  }

  function startKeepAliveAudioSync() {
    if (keepAliveStopTimer) {
      clearTimeout(keepAliveStopTimer);
      keepAliveStopTimer = null;
    }
    if (!keepAliveAudio) {
      keepAliveAudio = new Audio(makeSilentWavDataUri());
      keepAliveAudio.loop = true;
      keepAliveAudio.setAttribute('playsinline', '');
      keepAliveAudio.volume = 0.01;
    }
    if (keepAliveAudio.paused) {
      keepAliveAudio.play().catch(() => {});
    }
  }

  function scheduleKeepAliveStop() {
    let anyPlaying = !!previewState;
    if (!anyPlaying) {
      for (const set of activePlaybacks.values()) {
        if (set.size > 0) { anyPlaying = true; break; }
      }
    }
    if (anyPlaying) return;
    if (keepAliveStopTimer) clearTimeout(keepAliveStopTimer);
    keepAliveStopTimer = setTimeout(() => {
      let stillPlaying = !!previewState;
      if (!stillPlaying) {
        for (const set of activePlaybacks.values()) {
          if (set.size > 0) { stillPlaying = true; break; }
        }
      }
      if (!stillPlaying && keepAliveAudio && !keepAliveAudio.paused) {
        keepAliveAudio.pause();
      }
    }, 1200);
  }

  function enablePlaybackAudioSession() {
    if ('audioSession' in navigator) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (_) {}
    }
  }

  function unlockAudioContextSync(ctx) {
    try {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const silentBuf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = silentBuf;
      src.connect(ctx.destination);
      src.start(0);
    } catch (_) {}
  }

  function ensureAudioContext() {
    enablePlaybackAudioSession();
    startKeepAliveAudioSync();
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    unlockAudioContextSync(audioCtx);
    return audioCtx;
  }

  function predecodeAllPads() {
    const ctx = audioCtx;
    if (!ctx) return;
    pads.forEach((p) => {
      if (!decodedCache.has(p.id) && p.audioData) {
        ctx.decodeAudioData(p.audioData.slice(0))
          .then((buf) => decodedCache.set(p.id, buf))
          .catch(() => {});
      }
    });
  }

  async function getDecodedBuffer(pad) {
    if (decodedCache.has(pad.id)) {
      return decodedCache.get(pad.id);
    }
    const ctx = ensureAudioContext();
    const copy = pad.audioData.slice(0);
    const buffer = await ctx.decodeAudioData(copy);
    decodedCache.set(pad.id, buffer);
    return buffer;
  }

  // --- 色コントラスト判定 ---
  function getContrastTextColor(hex) {
    const clean = (hex || '#3b82f6').replace('#', '');
    if (clean.length !== 6) return '#ffffff';
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum > 0.62 ? '#111827' : '#ffffff';
  }

  function formatSec(s) {
    return Number(s || 0).toFixed(2);
  }

  // --- 再生制御 ---
  function stopPadPlaybacks(padId) {
    const set = activePlaybacks.get(padId);
    if (!set) return;
    for (const item of set) {
      try { item.source.stop(); } catch (_) {}
      if (item.stopTimer) clearTimeout(item.stopTimer);
      if (item.rafId) cancelAnimationFrame(item.rafId);
    }
    set.clear();
    updatePadVisual(padId, false, 0);
  }

  function stopAllPlaybacks() {
    for (const padId of Array.from(activePlaybacks.keys())) {
      stopPadPlaybacks(padId);
    }
  }

  function updatePadVisual(padId, playing, progressRatio) {
    const card = padGrid.querySelector(`[data-pad-id="${padId}"]`);
    if (!card) return;
    card.classList.toggle('playing', playing);
    const bar = card.querySelector('.pad-progress');
    if (bar) {
      bar.style.width = playing ? `${Math.min(100, Math.max(0, progressRatio * 100))}%` : '0%';
    }
  }

  function startBufferPlayback(ctx, pad, buffer) {
    const start = Math.max(0, Math.min(pad.startTime || 0, buffer.duration));
    const end = Math.max(start + 0.05, Math.min(pad.endTime || buffer.duration, buffer.duration));
    const playDur = Math.max(0.05, end - start);

    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const gain = ctx.createGain();
    gain.gain.value = Math.max(0, (pad.volume ?? 100) / 100);

    source.connect(gain);
    gain.connect(ctx.destination);

    if (!activePlaybacks.has(pad.id)) {
      activePlaybacks.set(pad.id, new Set());
    }
    const set = activePlaybacks.get(pad.id);
    const playback = {
      source,
      gain,
      startAt: performance.now(),
      durationMs: playDur * 1000,
      rafId: null,
      stopTimer: null
    };
    set.add(playback);

    const tick = () => {
      if (!set.has(playback)) return;
      const elapsed = performance.now() - playback.startAt;
      const ratio = elapsed / playback.durationMs;
      if (ratio >= 1) {
        cleanup();
        return;
      }
      updatePadVisual(pad.id, true, ratio);
      playback.rafId = requestAnimationFrame(tick);
    };

    const cleanup = () => {
      if (!set.has(playback)) return;
      set.delete(playback);
      if (playback.rafId) cancelAnimationFrame(playback.rafId);
      if (playback.stopTimer) clearTimeout(playback.stopTimer);
      if (set.size === 0) {
        updatePadVisual(pad.id, false, 0);
      }
      scheduleKeepAliveStop();
    };

    source.onended = cleanup;
    playback.stopTimer = setTimeout(() => {
      try { source.stop(); } catch (_) {}
      cleanup();
    }, playDur * 1000 + 40);

    source.start(0, start, playDur);
    playback.rafId = requestAnimationFrame(tick);
  }

  function triggerPad(pad) {
    if (editMode) {
      openEditor(pad);
      return;
    }

    const ctx = ensureAudioContext();
    const mode = MODES[modeIndex].key;
    const currentSet = activePlaybacks.get(pad.id);

    if (mode === 'toggle' && currentSet && currentSet.size > 0) {
      stopPadPlaybacks(pad.id);
      return;
    }
    if (mode === 'retrigger') {
      stopPadPlaybacks(pad.id);
    }

    const cached = decodedCache.get(pad.id);
    if (cached) {
      startBufferPlayback(ctx, pad, cached);
      return;
    }

    getDecodedBuffer(pad)
      .then((buffer) => {
        predecodeAllPads();
        startBufferPlayback(ctx, pad, buffer);
      })
      .catch((err) => {
        console.error('Decode failed:', err);
      });
  }

  // --- 一覧描画 ---
  function renderPads() {
    padGrid.innerHTML = '';
    emptyHint.classList.toggle('hidden', pads.length > 0);

    pads.forEach((pad, idx) => {
      const card = document.createElement('div');
      card.className = 'pad-card';
      card.dataset.padId = pad.id;
      const bg = pad.color || '#3b82f6';
      card.style.background = bg;
      card.style.color = getContrastTextColor(bg);
      card.style.setProperty('--pad-glow', bg);

      const dur = Math.max(0.05, (pad.endTime || pad.duration || 0) - (pad.startTime || 0));

      card.innerHTML = `
        <div class="pad-top">
          <div class="pad-name"></div>
        </div>
        <div class="pad-meta">
          <span>${formatSec(dur)}s</span>
          <span>🔊 ${pad.volume ?? 100}%</span>
        </div>
        <div class="pad-progress"></div>
      `;
      card.querySelector('.pad-name').textContent = pad.name || '無題';

      if (editMode) {
        const ctrl = document.createElement('div');
        ctrl.className = 'pad-edit-controls';

        const leftBtn = document.createElement('button');
        leftBtn.type = 'button';
        leftBtn.className = 'mini-action-btn';
        leftBtn.textContent = '←';
        leftBtn.disabled = idx === 0;
        leftBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          await swapPads(idx, idx - 1);
        });

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'mini-action-btn';
        editBtn.textContent = '編集';
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openEditor(pad);
        });

        const rightBtn = document.createElement('button');
        rightBtn.type = 'button';
        rightBtn.className = 'mini-action-btn';
        rightBtn.textContent = '→';
        rightBtn.disabled = idx === pads.length - 1;
        rightBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          await swapPads(idx, idx + 1);
        });

        ctrl.append(leftBtn, editBtn, rightBtn);
        card.appendChild(ctrl);
      }

      card.addEventListener('click', () => triggerPad(pad));
      padGrid.appendChild(card);
    });
  }

  async function swapPads(i, j) {
    if (i < 0 || j < 0 || i >= pads.length || j >= pads.length) return;
    const temp = pads[i];
    pads[i] = pads[j];
    pads[j] = temp;
    for (let k = 0; k < pads.length; k++) {
      pads[k].order = k;
      await putPad(pads[k]);
    }
    renderPads();
  }

  // --- カラーパレット ---
  function renderColorSwatches() {
    colorSwatches.innerHTML = '';
    PRESET_COLORS.forEach((hex) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch' + (selectedColor.toLowerCase() === hex.toLowerCase() ? ' selected' : '');
      btn.style.background = hex;
      btn.setAttribute('aria-label', hex);
      btn.addEventListener('click', () => {
        selectedColor = hex;
        customColorInput.value = hex;
        renderColorSwatches();
      });
      colorSwatches.appendChild(btn);
    });
  }

  // --- 波形計算 & 描画 ---
  function computePeaks(audioBuffer, barCount = 80) {
    const ch = audioBuffer.getChannelData(0);
    const step = Math.max(1, Math.floor(ch.length / barCount));
    const peaks = [];
    for (let i = 0; i < barCount; i++) {
      let max = 0;
      const start = i * step;
      const end = Math.min(ch.length, start + step);
      for (let j = start; j < end; j++) {
        const v = Math.abs(ch[j]);
        if (v > max) max = v;
      }
      peaks.push(max);
    }
    return peaks;
  }

  function drawWaveform(playheadSec = null) {
    const canvas = waveformCanvas;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const dur = draftAudio.duration || 1;
    const startSec = parseFloat(startTimeInput.value) || 0;
    const endSec = parseFloat(endTimeInput.value) || dur;

    const startX = (startSec / dur) * w;
    const endX = (endSec / dur) * w;

    // 選択範囲背景
    ctx.fillStyle = 'rgba(59, 130, 246, 0.2)';
    ctx.fillRect(startX, 0, Math.max(2, endX - startX), h);

    // 波形バー
    const peaks = draftAudio.peaks || [];
    const barW = w / Math.max(1, peaks.length);
    for (let i = 0; i < peaks.length; i++) {
      const x = i * barW;
      const barH = Math.max(4, peaks[i] * (h - 16));
      const y = (h - barH) / 2;
      const inRange = x + barW >= startX && x <= endX;
      ctx.fillStyle = inRange ? '#60a5fa' : '#374151';
      ctx.fillRect(x + 1, y, Math.max(2, barW - 2), barH);
    }

    // 開始・終了ライン
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(startX, 0, 2, h);
    ctx.fillStyle = '#f97316';
    ctx.fillRect(Math.max(0, endX - 2), 0, 2, h);

    // 試聴再生ヘッド
    if (playheadSec !== null) {
      const px = (playheadSec / dur) * w;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(px, 0, 2, h);
    }

    const len = Math.max(0, endSec - startSec);
    waveformRangeLabel.textContent = `${formatSec(startSec)}s 〜 ${formatSec(endSec)}s（長さ ${formatSec(len)}s / 元 ${formatSec(dur)}s）`;
  }

  // --- モーダル開閉 ---
  async function openEditor(pad = null) {
    stopPreview();
    fileErrorLine.classList.add('hidden');

    if (pad) {
      modalTitle.textContent = 'ボタンを編集';
      padIdInput.value = pad.id;
      padNameInput.value = pad.name;
      selectedColor = pad.color || PRESET_COLORS[5];
      customColorInput.value = selectedColor;
      deletePadBtn.classList.remove('hidden');

      volumeRange.value = pad.volume ?? 100;
      volumeLabel.textContent = `${volumeRange.value}%`;

      fileBtnText.textContent = `音声を変更 (${pad.fileName || '設定済み'})`;
      fileInfoLine.textContent = `読み込み済み: ${pad.fileName || '音声ファイル'} (${formatSec(pad.duration)}秒)`;
      fileInfoLine.classList.remove('hidden');

      try {
        const buffer = await getDecodedBuffer(pad);
        draftAudio = {
          buffer,
          arrayBuffer: pad.audioData,
          fileName: pad.fileName,
          mimeType: pad.mimeType,
          duration: buffer.duration,
          peaks: computePeaks(buffer)
        };
        setupTrimControls(buffer.duration, pad.startTime ?? 0, pad.endTime ?? buffer.duration);
        audioControls.classList.remove('hidden');
        drawWaveform();
      } catch (err) {
        fileErrorLine.textContent = '音声データの読み込みに失敗しました。ファイルを選び直してください。';
        fileErrorLine.classList.remove('hidden');
        audioControls.classList.add('hidden');
      }
    } else {
      modalTitle.textContent = '新しいボタン';
      padIdInput.value = '';
      padNameInput.value = '';
      selectedColor = PRESET_COLORS[pads.length % PRESET_COLORS.length];
      customColorInput.value = selectedColor;
      deletePadBtn.classList.add('hidden');

      volumeRange.value = 100;
      volumeLabel.textContent = '100%';

      fileBtnText.textContent = '音声を選ぶ (mp3 / m4a / wav)';
      fileInfoLine.classList.add('hidden');
      audioControls.classList.add('hidden');
      audioFileInput.value = '';
      draftAudio = { buffer: null, arrayBuffer: null, fileName: '', mimeType: '', duration: 0, peaks: [] };
    }

    renderColorSwatches();
    editorModal.classList.remove('hidden');
  }

  function closeEditor() {
    stopPreview();
    editorModal.classList.add('hidden');
  }

  function setupTrimControls(duration, startVal, endVal) {
    const dur = Math.max(0.05, duration);
    const s = Math.max(0, Math.min(startVal, dur - 0.05));
    const e = Math.max(s + 0.05, Math.min(endVal, dur));

    startRange.max = dur.toFixed(2);
    endRange.max = dur.toFixed(2);
    startTimeInput.max = dur.toFixed(2);
    endTimeInput.max = dur.toFixed(2);

    startRange.value = s.toFixed(2);
    endRange.value = e.toFixed(2);
    startTimeInput.value = s.toFixed(2);
    endTimeInput.value = e.toFixed(2);
  }

  function syncTrim(changed) {
    const dur = draftAudio.duration || 0.05;
    let s = parseFloat(changed === 'startRange' ? startRange.value : startTimeInput.value);
    let e = parseFloat(changed === 'endRange' ? endRange.value : endTimeInput.value);
    if (Number.isNaN(s)) s = 0;
    if (Number.isNaN(e)) e = dur;

    s = Math.max(0, Math.min(s, dur - 0.05));
    e = Math.max(0.05, Math.min(e, dur));

    if (changed.startsWith('start') && s >= e - 0.05) {
      e = Math.min(dur, s + 0.05);
      if (e - s < 0.05) s = Math.max(0, e - 0.05);
    } else if (changed.startsWith('end') && e <= s + 0.05) {
      s = Math.max(0, e - 0.05);
    }

    startRange.value = s.toFixed(2);
    startTimeInput.value = s.toFixed(2);
    endRange.value = e.toFixed(2);
    endTimeInput.value = e.toFixed(2);
    drawWaveform();
  }

  // --- 試聴 ---
  function stopPreview() {
    if (!previewState) return;
    try { previewState.source.stop(); } catch (_) {}
    if (previewState.rafId) cancelAnimationFrame(previewState.rafId);
    previewState = null;
    previewBtn.textContent = '▶ 設定した範囲を試聴';
    previewBtn.classList.remove('playing');
    if (draftAudio.buffer) drawWaveform(null);
    scheduleKeepAliveStop();
  }

  function togglePreview() {
    if (previewState) {
      stopPreview();
      return;
    }
    if (!draftAudio.buffer) return;

    const ctx = ensureAudioContext();
    const start = parseFloat(startTimeInput.value) || 0;
    const end = parseFloat(endTimeInput.value) || draftAudio.duration;
    const dur = Math.max(0.05, end - start);

    const source = ctx.createBufferSource();
    source.buffer = draftAudio.buffer;
    const gain = ctx.createGain();
    gain.gain.value = (parseFloat(volumeRange.value) || 100) / 100;
    source.connect(gain);
    gain.connect(ctx.destination);

    const state = {
      source,
      startAt: performance.now(),
      startOffset: start,
      durationMs: dur * 1000,
      rafId: null
    };
    previewState = state;
    previewBtn.textContent = '■ 試聴を停止';
    previewBtn.classList.add('playing');

    const tick = () => {
      if (previewState !== state) return;
      const elapsed = performance.now() - state.startAt;
      if (elapsed >= state.durationMs) {
        stopPreview();
        return;
      }
      drawWaveform(state.startOffset + elapsed / 1000);
      state.rafId = requestAnimationFrame(tick);
    };

    source.onended = () => {
      if (previewState === state) stopPreview();
    };
    source.start(0, start, dur);
    state.rafId = requestAnimationFrame(tick);
  }

  // --- イベントリスナー ---
  addPadBtn.addEventListener('click', () => {
    ensureAudioContext();
    openEditor(null);
  });

  closeModalBtn.addEventListener('click', closeEditor);
  cancelModalBtn.addEventListener('click', closeEditor);

  modeBtn.addEventListener('click', () => {
    modeIndex = (modeIndex + 1) % MODES.length;
    modeIcon.textContent = MODES[modeIndex].icon;
    modeLabel.textContent = MODES[modeIndex].label;
  });

  stopAllBtn.addEventListener('click', stopAllPlaybacks);

  editToggleBtn.addEventListener('click', () => {
    editMode = !editMode;
    editToggleBtn.classList.toggle('active', editMode);
    editToggleLabel.textContent = editMode ? '完了' : '編集';
    renderPads();
  });

  customColorInput.addEventListener('input', (e) => {
    selectedColor = e.target.value;
    renderColorSwatches();
  });

  audioFileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    stopPreview();
    fileErrorLine.classList.add('hidden');

    try {
      const ctx = ensureAudioContext();
      const arrayBuffer = await file.arrayBuffer();
      const buffer = await ctx.decodeAudioData(arrayBuffer.slice(0));

      draftAudio = {
        buffer,
        arrayBuffer,
        fileName: file.name,
        mimeType: file.type || 'audio/mpeg',
        duration: buffer.duration,
        peaks: computePeaks(buffer)
      };

      if (!padNameInput.value.trim()) {
        padNameInput.value = file.name.replace(/\.[^/.]+$/, '').slice(0, 24);
      }

      fileBtnText.textContent = `変更: ${file.name}`;
      fileInfoLine.textContent = `読み込みOK: ${file.name} (${formatSec(buffer.duration)}秒)`;
      fileInfoLine.classList.remove('hidden');

      setupTrimControls(buffer.duration, 0, buffer.duration);
      audioControls.classList.remove('hidden');
      drawWaveform();
    } catch (err) {
      console.error(err);
      fileErrorLine.textContent = 'この音声ファイルは読み込めませんでした（mp3 / m4a / wav をお試しください）。';
      fileErrorLine.classList.remove('hidden');
    }
  });

  startRange.addEventListener('input', () => syncTrim('startRange'));
  endRange.addEventListener('input', () => syncTrim('endRange'));
  startTimeInput.addEventListener('change', () => syncTrim('startInput'));
  endTimeInput.addEventListener('change', () => syncTrim('endInput'));

  document.querySelectorAll('.step-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const delta = parseFloat(btn.dataset.delta);
      if (target === 'start') {
        startTimeInput.value = (parseFloat(startTimeInput.value || 0) + delta).toFixed(2);
        syncTrim('startInput');
      } else {
        endTimeInput.value = (parseFloat(endTimeInput.value || 0) + delta).toFixed(2);
        syncTrim('endInput');
      }
    });
  });

  volumeRange.addEventListener('input', () => {
    volumeLabel.textContent = `${volumeRange.value}%`;
  });

  previewBtn.addEventListener('click', togglePreview);

  padForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!draftAudio.arrayBuffer) {
      fileErrorLine.textContent = '先に音声ファイルを選んでください。';
      fileErrorLine.classList.remove('hidden');
      return;
    }

    const existingId = padIdInput.value;
    const isNew = !existingId;
    const id = existingId || `pad_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const existingPad = pads.find((p) => p.id === id);

    const pad = {
      id,
      name: padNameInput.value.trim() || '無題',
      color: selectedColor,
      volume: parseInt(volumeRange.value, 10) || 100,
      startTime: parseFloat(startTimeInput.value) || 0,
      endTime: parseFloat(endTimeInput.value) || draftAudio.duration,
      duration: draftAudio.duration,
      fileName: draftAudio.fileName,
      mimeType: draftAudio.mimeType,
      audioData: draftAudio.arrayBuffer,
      order: isNew ? pads.length : (existingPad?.order ?? pads.length)
    };

    await putPad(pad);
    decodedCache.set(id, draftAudio.buffer);

    if (isNew) {
      pads.push(pad);
    } else {
      pads = pads.map((p) => (p.id === id ? pad : p));
    }

    closeEditor();
    renderPads();
  });

  deletePadBtn.addEventListener('click', async () => {
    const id = padIdInput.value;
    if (!id) return;
    stopPadPlaybacks(id);
    await removePadFromDB(id);
    decodedCache.delete(id);
    pads = pads.filter((p) => p.id !== id).map((p, idx) => ({ ...p, order: idx }));
    for (const p of pads) {
      await putPad(p);
    }
    closeEditor();
    renderPads();
  });

  // --- 初期化 ---
  async function init() {
    enablePlaybackAudioSession();
    document.addEventListener('touchstart', () => ensureAudioContext(), { once: true, passive: true });
    document.addEventListener('pointerdown', () => ensureAudioContext(), { once: true, passive: true });
    db = await openDB();
    pads = await getAllPads();
    renderPads();
  }

  init().catch((err) => {
    console.error('Init error:', err);
  });
})();
