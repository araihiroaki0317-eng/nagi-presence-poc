import { createSessionLimit } from './runtime/session-limit.js';
import { monitorAvatarAudio } from './runtime/avatar-audio-stats.js';
import { createLiveAttention } from './runtime/live-attention.js';
import { Room, RoomEvent, Track } from 'https://esm.sh/livekit-client@2.22.3?bundle';
import { Conversation, Scribe, RealtimeEvents, CommitStrategy } from 'https://esm.sh/@elevenlabs/client@latest?bundle';
import { ElevenLabsConversationAdapter, CONVERSATION_PROFILES } from './runtime/conversation-adapter.js';
import { RealtimeVoiceInput } from './runtime/voice-input.js';
import { withSubtleDelivery, createBithumanOutput, createAudioAttachmentGate, captureRemoteGreeting } from './runtime/bithuman-live-output.js?v=1.0.3';
// Experimental opt-in; ordinary ver1 sessions keep their accepted delivery.
const trialAvatar = new Map([
  ['v2', { label: 'V2', code: 'A40FWX8877' }],
  ['v2.3', { label: 'V2.3', code: 'A82XAS9610' }],
]).get(new URLSearchParams(location.search).get('avatar'));
const trialNagi3 = new URLSearchParams(location.search).get('voice') === 'nagi3';
const requestedVoiceDelivery = new URLSearchParams(location.search).get('voice_delivery');
const voiceDelivery = requestedVoiceDelivery === 'baseline' ? undefined : ['soft', 'steady'].includes(requestedVoiceDelivery) ? requestedVoiceDelivery : 'steady';
const W = 'https://nagi-voice-transport.arai-hiroaki0317.workers.dev';
const $ = id => document.getElementById(id);
if (trialAvatar && $('voiceLabel')) $('voiceLabel').textContent = trialAvatar.label + ' 試用版' + (trialNagi3 ? ' · Nagi3' : '');
else if (trialNagi3 && $('voiceLabel')) $('voiceLabel').textContent = '試用版 · Nagi3';
function appendTranscript(text) {
  const transcript = $('transcript');
  const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 40;
  const line = document.createElement('div');
  line.textContent = text;
  transcript.append(line);
  if (follow) transcript.scrollTop = transcript.scrollHeight;
  $('latest').hidden = follow;
}
$('transcript').addEventListener('scroll', () => {
  const transcript = $('transcript');
  if (transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 40) $('latest').hidden = true;
});
$('latest').onclick = () => {
  $('transcript').scrollTop = $('transcript').scrollHeight;
  $('latest').hidden = true;
};
const expressionTest = trialNagi3 && trialAvatar?.label === 'V2.3' &&
  new URLSearchParams(location.search).get('compare') === 'expression';
const subtleDelivery = trialNagi3 && trialAvatar?.label === 'V2.3' && !expressionTest &&
  requestedVoiceDelivery === null && new URLSearchParams(location.search).get('emotion') !== 'off';
if (subtleDelivery) $('voiceLabel').textContent += ' · 感情表現あり';
const sampleLine = 'ヒロ、あの話の続き、もう少し聞かせてくれる？';
if (expressionTest) {
  $('voiceLabel').textContent = 'V2.3 · Nagi3 · 表情比較';
  $('start').textContent = '4つの声を再生';
  $('mic').style.display = $('composer').style.display = 'none';
  $('help').querySelectorAll('p')[0].textContent = '同じセリフを4回再生し、自動で終了します。途中で終了もできます。';
  $('help').querySelectorAll('p')[2].textContent = 'マイクや会話履歴は使いません。声や表情の変化は再生ごとに異なる場合があります。';
  $('transcript').textContent = '「' + sampleLine + '」\n普通 → 嬉しそう → 小さく笑う → 真剣\n声が変わったとき、口の開き以外に目元や口角も変わるか見比べてください。';
}
const pendingKey = 'nagi.bithuman.pending-stop.v1';
const attention = createLiveAttention();
let muted = false, listenTask = null, sessionGeneration = 0;
let audioBlocked = false, audioMonitor = null, sessionLimit = null;
const startupSilenceMs = new URLSearchParams(location.search).get('onset') === '0' ? 0 : 160;
const captureReceived = new URLSearchParams(location.search).get('capture') === '1';
let audioAttachment, sessionStartedAt = 0;
const audioEvent = name => { if (sessionStartedAt) log('audio_event +' + Math.round(performance.now() - sessionStartedAt) + ' ms: ' + name); };
for (const name of ['playing', 'waiting', 'stalled', 'pause', 'emptied']) {
  $('avatarAudio').addEventListener(name, () => audioEvent('device_' + name));
}
$('avatarAudio').addEventListener('waiting', () => {
  if (audioSummary && $('avatarAudio').currentTime > 0) audioSummary.device_waits++;
});
let sourceAudioUrl = '', receivedAudioUrl = '', receivedCapture = null;
let previewGeneration = 0;
let micRequestedAt = 0;
let viewer, sender, adapter, output, voiceInput, control = '', connected = false, busy = false, stopping = false, launching = false, cancelLaunch = false, timer, micTimer, micStarting = false, tokenPromise = null, tokenCreatedAt = 0;
const status = text => { $('status').textContent = text; };
const log = text => { $('debug').textContent += text + '\n'; };
// Per-call totals and peaks only. Missing WebRTC counters remain absent.
let audioSummary = null;
function collectAudio(sample) {
  if (!audioSummary || !Number.isFinite(sample.interval_ms)) return;
  audioSummary.windows++;
  for (const key of ['interval_ms', 'packetsReceived', 'packetsLost', 'packetsDiscarded',
    'totalSamplesReceived', 'concealedSamples', 'silentConcealedSamples', 'concealmentEvents']) {
    if (Number.isFinite(sample[key])) audioSummary[key] = (audioSummary[key] || 0) + sample[key];
  }
  for (const key of ['jitter_ms', 'mean_buffer_ms']) {
    if (Number.isFinite(sample[key])) audioSummary[key] = Math.max(audioSummary[key] || 0, sample[key]);
  }
}
function stopBody() {
  const audio = audioSummary;
  audioSummary = null; // pagehide and visibilitychange may both send a stop
  return audio ? { control, audio } : { control };
}
const timing = ({ stage, ms }) => {
  if (audioSummary && Number.isFinite(ms)) {
    if (stage === 'reply_audio_duration_ms') audioSummary.replies++;
    if (stage === 'tts_receive_max_wait_ms' || stage === 'audio_send_max_wait_ms') {
      audioSummary[stage] = Math.max(audioSummary[stage] || 0, Math.round(ms));
    }
  }
  log(stage + ': ' + Math.round(ms) + ' ms');
};
let ready = false;
function controls() {
  $('start').disabled = !ready || connected || busy || stopping || launching || Boolean(control);
  $('stop').disabled = !control || stopping;
  $('mic').textContent = muted ? 'マイクを再開' : 'マイクをミュート';
  $('text').disabled = busy || stopping || launching;
  for (const id of ['mic', 'send']) $(id).disabled = !connected || busy || stopping || micStarting || sessionLimit?.expired;
}
function prefetchScribeToken() {
  if (!tokenPromise || Date.now() - tokenCreatedAt > 50000) {
    tokenCreatedAt = Date.now();
    tokenPromise = fetch(W + '/scribe-token', { method: 'POST', signal: AbortSignal.timeout(15000) }).then(async response => {
      const data = await response.json();
      if (!response.ok || !data.token) throw new Error('scribe_token_failed');
      return data.token;
    });
    tokenPromise.catch(() => {});
  }
  return tokenPromise;
}
async function call(action, body) {
  const startedAt = performance.now();
  const probe = action === 'health' && new URLSearchParams(location.search).get('audio_check') === '1';
  const endpoint = new URL(W + '/bithuman-live/' + action);
  if (probe) endpoint.searchParams.set('audio_check', '1');
  if (trialAvatar && (action === 'health' || action === 'start')) endpoint.searchParams.set('avatar', trialAvatar.label.toLowerCase());
  const response = await fetch(endpoint.href, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: action === 'stop' });
  const data = await response.json();
  timing({ stage: 'startup_' + action + '_ms', ms: performance.now() - startedAt });
  if (!response.ok || !data.ok) {
    const error = new Error(data.error || ('設定が必要: ' + (data.missing || []).join(', ')));
    error.httpStatus = response.status;
    throw error;
  }
  return data;
}
function saveControl(value) { control = value; if (value) localStorage.setItem(pendingKey, value); else localStorage.removeItem(pendingKey); }
async function endSession(message = '終了しました。') {
  if (launching) cancelLaunch = true;
  if (stopping) return;
  audioAttachment?.close(); receivedCapture?.stop(); audioMonitor?.stop();
  sessionLimit?.close(); sessionLimit = null; $('remaining').textContent = '';
  stopping = true; connected = false; sessionGeneration++; attention.idle(); micStarting = false; tokenPromise = null; clearTimeout(timer); clearTimeout(micTimer); controls();
  await voiceInput?.stop().catch(() => {});
  await adapter?.end().catch(() => {});
  // Delete the room even if an audio RPC cannot complete.
  const cleanup = control ? call('stop', stopBody()) : Promise.resolve(null);
  const [cleanupResult] = await Promise.allSettled([cleanup, output?.stop(), viewer?.disconnect(), sender?.disconnect()]);
  try {
    if (cleanupResult.status === 'rejected') throw cleanupResult.reason;
    const result = cleanupResult.value;
    if (result && !result.session_end_acknowledged) throw new Error('bithuman_end_not_acknowledged');
    if (result) log('ルーム終了: ' + result.room_deleted + ' / bitHuman終了応答: ' + result.session_end_acknowledged);
    saveControl(''); status(message);
  } catch (error) { status('終了確認に失敗しました。「終了」で再試行してください。'); log(error.message); }
  $('avatarAudio').pause(); $('avatarAudio').srcObject = null; $('avatar').srcObject = null;
  stopping = false; busy = false; controls();
  if (sourceAudioUrl) { $('sourceAudio').src = sourceAudioUrl; $('sourcePreview').hidden = false; }
  if (receivedAudioUrl) { $('receivedAudio').src = receivedAudioUrl; $('receivedPreview').hidden = false; }
}
async function sendText(text) {
  if (!connected || busy || sessionLimit?.expired || !text.trim()) return;
  busy = true; clearTimeout(micTimer); controls();
  await voiceInput?.stop();
  $('text').value = '';
  appendTranscript('ヒロ: ' + text.trim());
  void prefetchScribeToken();
  status('考えています。');
  const replyStartedAt = performance.now();
  await adapter.sendText(text.trim());
  log('応答完了まで: ' + ((performance.now() - replyStartedAt) / 1000).toFixed(1) + '秒（再生時間を含む）');
  busy = false; controls(); sessionLimit?.finishTurn();
  if (connected) { attention.engage(); await listenAutomatically(); }
}
$('start').onclick = async () => {
  previewGeneration++;
  audioMonitor?.stop();
  log('audio_diagnostic_version: onset-silence-1 / recording: ' + captureReceived + ' / startup_silence_ms: ' + startupSilenceMs);
  receivedCapture?.stop(); receivedCapture = null;
  $('receivedAudio').pause(); $('receivedAudio').removeAttribute('src'); $('receivedPreview').hidden = true;
  if (receivedAudioUrl) URL.revokeObjectURL(receivedAudioUrl);
  receivedAudioUrl = '';
  $('sourceAudio').pause(); $('sourceAudio').removeAttribute('src'); $('sourcePreview').hidden = true;
  if (sourceAudioUrl) URL.revokeObjectURL(sourceAudioUrl);
  sourceAudioUrl = '';
  sessionLimit?.close(); sessionLimit = null;
  launching = true; cancelLaunch = false; sessionGeneration++; muted = false;
  const check = () => { if (cancelLaunch) throw new Error('接続を中止しました'); };
  busy = true; controls(); status('接続しています。');
  viewer = new Room(); sender = new Room(); audioBlocked = false;
  audioSummary = { windows: 0, replies: 0, device_waits: 0 };
  sessionStartedAt = performance.now();
  audioAttachment = createAudioAttachmentGate();
  const sessionAudioAttachment = audioAttachment;
  const captureGeneration = previewGeneration;
  // Invoke while the start gesture is still active, before permission/network awaits.
  const audioUnlock = viewer.startAudio().catch(() => { audioBlocked = true; $('play').hidden = false; });
  try {
    if (!expressionTest) {
      status('マイクの使用を許可してください。');
      const permissionStartedAt = performance.now();
      const permissionStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      timing({ stage: 'startup_permission_ms', ms: performance.now() - permissionStartedAt });
      permissionStream.getTracks().forEach(track => track.stop()); check();
    }
    status('接続しています。');
    await call('verify'); check();
    const prep = await call('prepare', {}); saveControl(prep.control); controls(); check();
    await audioUnlock; check();
    output = createBithumanOutput({ room: sender, endpoint: W + (trialNagi3 ? '/tts?voice=nagi3' : '/tts'), startupSilenceMs, voiceDelivery: expressionTest ? undefined : voiceDelivery, onTiming: timing, beforeSend: signal => sessionAudioAttachment.wait(signal) });
    viewer.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      log('受信トラック: ' + participant.identity + ' / ' + track.kind);
      if (!['bithuman-avatar-agent', 'nagi-audio-sender'].includes(participant.identity)) return;
      if (track.kind === Track.Kind.Video) track.attach($('avatar'));
      else if (track.kind === Track.Kind.Audio) {
        const audio = $('avatarAudio'); track.attach(audio);
        audio.muted = false; audio.volume = 1;
        audioMonitor?.stop();
        audioMonitor = monitorAvatarAudio(track, sample => {
          collectAudio(sample);
          audioEvent('receiver ' + JSON.stringify(sample));
        });
        log('audio_element: rate=' + audio.playbackRate + ' / volume=' + audio.volume + ' / attached=' + track.attachedElements.length);
        if (captureReceived && !receivedCapture) receivedCapture = captureRemoteGreeting(track.mediaStreamTrack, {
          onBlob: blob => {
            if (captureGeneration !== previewGeneration) return;
            receivedAudioUrl = URL.createObjectURL(blob);
            log('受信音声の比較用記録: ' + blob.type);
            if (!connected && !launching && !stopping) {
              $('receivedAudio').src = receivedAudioUrl; $('receivedPreview').hidden = false;
            }
          },
          onError: message => log(message),
        });
        sessionAudioAttachment.attach(); audioEvent('track_attached');
        audio.play().then(() => { audioBlocked = false; $('play').hidden = viewer.canPlaybackAudio; log('端末音声: play()成功'); }).catch(error => { audioBlocked = true; $('play').hidden = false; log('端末音声: play()拒否 / ' + error.name); });
      }
    });
    viewer.on(RoomEvent.AudioPlaybackStatusChanged, () => { $('play').hidden = viewer.canPlaybackAudio && !audioBlocked; });
    viewer.on(RoomEvent.Disconnected, () => { if (!stopping && control) void endSession('接続が切れたため終了しました。'); });
    sender.on(RoomEvent.Disconnected, () => { if (!stopping && control) void endSession('音声接続が切れたため終了しました。'); });
    await viewer.connect(prep.url, prep.viewer_token); check();
    await sender.connect(prep.url, prep.sender_token); check();
    await viewer.startAudio().catch(() => { $('play').hidden = false; });
    check();
    if (!expressionTest) void prefetchScribeToken();
    const start = await call('start', { control }); saveControl(start.control); check();
    log('session: ' + start.session_id + ' / model: ' + start.model);
    sessionLimit = createSessionLimit({ seconds: prep.max_session_seconds, isBusy: () => busy,
      onTick: remaining => { $('remaining').textContent = '残り ' + Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0'); },
      onExpire: () => { clearTimeout(micTimer); void voiceInput?.stop().catch(() => {}); controls(); status('時間になりました。最後の返答が終わったら終了します。'); },
      onEnd: () => void endSession('会話を終了しました。また話しかけてね。'),
    });
    await new Promise((resolve, reject) => {
      if (sender.remoteParticipants.has('bithuman-avatar-agent')) return resolve();
      const timeout = setTimeout(() => { sender.off(RoomEvent.ParticipantConnected, joined); reject(new Error('avatar_join_timeout')); }, 30000);
      const joined = participant => { if (participant.identity === 'bithuman-avatar-agent') { clearTimeout(timeout); sender.off(RoomEvent.ParticipantConnected, joined); resolve(); } };
      sender.on(RoomEvent.ParticipantConnected, joined);
    });
    check();
    if (expressionTest) {
      // The same voice and agent settings for all four clips. Only the cue varies.
      const samples = [['普通', ''], ['嬉しそう', '[happy] '], ['小さく笑う', '[chuckles] '], ['真剣', '[serious] ']];
      for (const [i, [label, cue]] of samples.entries()) {
        if (cancelLaunch || sessionLimit?.expired) return await endSession('比較を終了しました。');
        status((i + 1) + ' / 4　' + label);
        const result = await output.speak(cue + sampleLine);
        if (cancelLaunch) return;
        if (!result?.ok) return await endSession(label + 'の再生に失敗しました。');
        await new Promise(resolve => setTimeout(resolve, 1400));
        if (cancelLaunch) return;
      }
      return await endSession('4パターンの比較が終わりました。接続を終了しました。');
    }
    adapter = new ElevenLabsConversationAdapter({ Conversation, agentId: 'agent_8501m0nvtj12ea5vnc21ck26v9sp', memoryConfig: { enabled: true, endpoint: 'https://nagi-memory-adapter.arai-hiroaki0317.workers.dev', userId: 'hiro', threadId: 'nagi-poc-002' }, ttsOutput: subtleDelivery
      ? withSubtleDelivery(output, cue => log('voice_cue: ' + cue))
      : output });
    await adapter.start(CONVERSATION_PROFILES.TEXT_AUDIO, {
      onTiming: timing,
      onMessage: event => { if (event.source === 'ai') appendTranscript('凪: ' + event.message); },
      onError: error => { log(error.message); void endSession('応答エラーのため終了しました。'); },
      onTtsError: error => { log(error.error); void endSession('音声の再生を確認できなかったため終了しました。'); },
    });
    voiceInput = new RealtimeVoiceInput({ connect: async ({ onPartial, onFinal, onError }) => {
      const generation = sessionGeneration;
      let closed = false;
      const token = await prefetchScribeToken(); tokenPromise = null;
      if (!connected || stopping || generation !== sessionGeneration) throw new Error('session_ended');
      const connection = Scribe.connect({ token, modelId: 'scribe_v2_realtime', languageCode: 'ja', commitStrategy: CommitStrategy.VAD, vadSilenceThresholdSecs: 1.5, microphone: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      connection.on(RealtimeEvents.SESSION_STARTED, () => {
        if (closed || !connected || stopping || generation !== sessionGeneration) { connection.close(); return; }
        log('マイク準備完了まで: ' + ((performance.now() - micRequestedAt) / 1000).toFixed(1) + '秒');
        micStarting = false; controls();
        attention.engage();
        status('聞いています。そのまま話しかけてください。');
        clearTimeout(micTimer);
        micTimer = setTimeout(() => { if (connected && !busy && !muted) { attention.idle(); status('呼びかけ待ちです。「凪」と呼んでください。'); } }, 12000);
      });
      connection.on(RealtimeEvents.PARTIAL_TRANSCRIPT, data => { if (!closed) onPartial(data.text); });
      connection.on(RealtimeEvents.COMMITTED_TRANSCRIPT, data => { if (!closed) onFinal(data.text); });
      connection.on(RealtimeEvents.ERROR, error => { if (!closed) onError(error); });
      return { close: async () => {
        closed = true; audioEvent('mic_close_requested');
        await connection.close();
        audioEvent('mic_close_returned');
      } };
    } });
    log('startup_greeting_requested_ms: ' + Math.round(performance.now() - sessionStartedAt) + ' ms');
    status('凪が挨拶しています。');
    const greeting = 'おはよう、ひろくーん。今日は何企んでるの？';
    appendTranscript('凪: ' + greeting);
    const greeted = await output.speak(greeting, { onSourceAudio: blob => { sourceAudioUrl = URL.createObjectURL(blob); } }); check();
    receivedCapture?.stop();
    if (!greeted?.ok) throw new Error('greeting_playback_failed');
    connected = true; busy = false; attention.engage(); controls(); sessionLimit?.finishTurn(); if (connected) await listenAutomatically();
  } catch (error) { log(error.message); await endSession('接続できませんでした: ' + error.message); }
  finally { launching = false; controls(); }
};
async function handleTranscript(event) {
  if (!connected || muted || busy || sessionLimit?.expired) return;
  if (!event.final) {
    if (attention.state === 'conversation') {
      attention.engage(); clearTimeout(micTimer);
      status('聞いています: ' + event.text);
      micTimer = setTimeout(() => { attention.idle(); if (connected && !busy && !muted) status('呼びかけ待ちです。「凪」と呼んでください。'); }, 12000);
    }
    return;
  }
  const decision = attention.accept(event.text);
  if (decision.action === 'non_speech') return;
  if (decision.action === 'ignore') { status('呼びかけ待ちです。「凪」と呼んでください。'); return; }
  if (decision.action === 'respond') { await sendText(decision.text); return; }
  busy = true; clearTimeout(micTimer); controls(); await voiceInput.stop();
  appendTranscript('凪: ' + decision.text);
  const result = await output.speak(decision.text);
  if (!result.ok) { await endSession('呼びかけへの応答を再生できませんでした。'); return; }
  busy = false; controls(); sessionLimit?.finishTurn();
  if (connected) await listenAutomatically();
}
async function listenAutomatically() {
  if (!connected || muted || busy || stopping || sessionLimit?.expired || voiceInput?.active) return;
  if (listenTask) return listenTask;
  const generation = sessionGeneration;
  micStarting = true; controls(); status('マイクを準備しています。');
  micRequestedAt = performance.now();
  clearTimeout(micTimer);
  micTimer = setTimeout(() => { if (micStarting && connected) void endSession('マイク接続が時間内に完了しませんでした。'); }, 15000);
  listenTask = (async () => {
    try {
      await voiceInput.start({ onTranscript: event => { void handleTranscript(event); }, onError: error => { log(String(error?.message || error)); void endSession('音声入力エラーのため終了しました。'); } });
      if (!connected || stopping || muted || sessionLimit?.expired || generation !== sessionGeneration) { await voiceInput.stop(); return; }
    } catch (error) {
      micStarting = false; muted = true; controls(); log(error.message);
      if (connected) status('マイクを再開してください。文字入力も使えます。');
    } finally { listenTask = null; }
  })();
  return listenTask;
}
$('mic').onclick = async () => {
  if (!connected || busy || stopping || micStarting) return;
  muted = !muted; clearTimeout(micTimer); controls();
  if (muted) { await voiceInput.stop(); attention.idle(); status('マイクはミュートです。'); }
  else { attention.engage(); await listenAutomatically(); }
};
$('composer').onsubmit = event => { event.preventDefault(); void sendText($('text').value); };
$('stop').onclick = () => { if (ready) void endSession(); else void initialize(); };
$('copyDebug').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('debug').textContent);
    $('copyDebug').textContent = 'コピーしました';
  } catch {
    const range = document.createRange(); range.selectNodeContents($('debug'));
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    $('copyDebug').textContent = '選択したログをコピーしてください';
  }
};
for (const [id, other] of [['sourceAudio', 'receivedAudio'], ['receivedAudio', 'sourceAudio']]) {
  $(id).addEventListener('play', () => $(other).pause());
}
$('play').onclick = async () => {
  try {
    await Promise.all([viewer.startAudio(), $('avatarAudio').play()]);
    audioBlocked = false; $('play').hidden = true; log('端末音声: 手動再生成功');
  } catch (error) { audioBlocked = true; $('play').hidden = false; log('端末音声: 手動再生失敗 / ' + error.name); }
};
document.addEventListener('visibilitychange', () => { if (document.hidden && control) void endSession('画面を離れたため終了しました。'); });
window.addEventListener('pagehide', () => { if (control) { navigator.sendBeacon(W + '/bithuman-live/stop', new Blob([JSON.stringify(stopBody())], { type: 'text/plain' })); void viewer?.disconnect(); void sender?.disconnect(); } });
// An expired control can never be retried successfully. Require the Worker
// rejection as well as local expiry. Never treat this as an upstream stop ACK.
function expiredControl(value) {
  try {
    const [payload, mac, ...rest] = value.split('.');
    if (!payload || !mac || rest.length) return false;
    const { room, exp } = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/')));
    return /^nagi-bh-[a-f0-9-]{36}$/.test(room) && Number.isSafeInteger(exp) && exp > 0 && exp <= Date.now() / 1000;
  } catch { return false; }
}
async function initialize() {
  if (busy || stopping || ready) return;
  busy = true;
  try {
    const pending = localStorage.getItem(pendingKey);
    control = pending || '';
    stopping = Boolean(control);
    controls();
    if (pending) {
      status('前回の終了を確認しています。');
      try {
        const result = await call('stop', { control: pending });
        if (!result.session_end_acknowledged) throw new Error('bithuman_end_not_acknowledged');
        log('前回の終了確認: OK');
      } catch (error) {
        if (error.httpStatus !== 403 || error.message !== 'invalid_session_control' || !expiredControl(pending)) throw error;
        log('前回の終了情報は期限切れです。終了応答は未確認です。');
      }
      const current = localStorage.getItem(pendingKey);
      if (current && current !== pending) {
        control = '';
        throw new Error('別の接続があります。終了後に再読み込みしてください。');
      }
      saveControl('');
    }
    const health = await call('health');
    if (trialAvatar && health.agent_code !== trialAvatar.code) throw new Error(trialAvatar.label + 'の準備中です。少し待って再読み込みしてください。');
    log('設定確認: OK / avatar: ' + health.agent_code);
    ready = true;
    status(expressionTest ? '再生すると利用枠を消費します。4回で自動終了します。' : '開始すると凪が挨拶し、自動で音声入力を開始します。');
  } catch (error) {
    log(error.message);
    status(control ? '前回の終了を確認できません。「終了」で再試行してください。' : error.message);
  } finally {
    stopping = false;
    busy = false;
    controls();
  }
}
await initialize();

