'use strict';

const context = cast.framework.CastReceiverContext.getInstance();
const playerManager = context.getPlayerManager();

// The browser refuses to set these; one rejected header must not take the whole request down.
const FORBIDDEN_HEADERS = new Set([
  'user-agent', 'referer', 'referrer', 'cookie', 'cookie2', 'host', 'origin',
  'connection', 'content-length', 'accept-encoding', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'via', 'date', 'dnt', 'keep-alive',
]);

// Captured on the first load: cloning from it keeps a previous item's DRM config out of the next one.
let baseConfig = null;

function sanitizeHeaders(headers) {
  const clean = {};
  if (!headers || typeof headers !== 'object') return clean;
  for (const name of Object.keys(headers)) {
    const value = headers[name];
    if (value === null || value === undefined) continue;
    if (FORBIDDEN_HEADERS.has(String(name).toLowerCase())) continue;
    clean[name] = String(value);
  }
  return clean;
}

// Request handlers mutate requestInfo in place; CAF ignores the return value.
function headerApplier(headers) {
  return function (requestInfo) {
    requestInfo.headers = Object.assign({}, requestInfo.headers, headers);
  };
}

function isNonEmptyObject(value) {
  return !!value && typeof value === 'object' && Object.keys(value).length > 0;
}

function enableDebugOverlay() {
  if (typeof cast === 'undefined' || !cast.debug || !cast.debug.CastDebugLogger) return;
  const logger = cast.debug.CastDebugLogger.getInstance();
  logger.setEnabled(true);
  logger.showDebugLogs(true);
}

playerManager.setMessageInterceptor(
  cast.framework.messages.MessageType.LOAD,
  function (request) {
    if (!request) return request;
    // A queue load may name its media only inside the queue.
    const queued = request.queueData && request.queueData.items && request.queueData.items[request.queueData.startIndex || 0];
    if (!request.media && queued && queued.media) request.media = queued.media;
    if (!request.media) return request;

    // The sender puts everything on MediaInfo.customData; LoadRequestData.customData is the fallback.
    const data = request.media.customData || request.customData || {};

    if (data.debug === true) enableDebugOverlay();
    const tts = request.media.textTrackStyle;
    debugToSender({
      what: 'load',
      url: String(request.media.contentUrl || request.media.contentId || '').slice(0, 160),
      ctype: request.media.contentType || null,
      stype: request.media.streamType || null,
      // Whether the sender's style even reached us: everything downstream is moot without it.
      tt: tts ? [tts.foregroundColor, tts.backgroundColor, tts.fontScale, tts.edgeType].join('/') : null,
      // Which DRM road this load takes: inline keys, a licence server, or nothing at all.
      drm: String(data.drmType || 'NONE') + '/' + Object.keys(data.clearkeys || {}).length +
        (data.licenseUrl ? '/srv' : ''),
    });
    // Mixed-content verdict: can this https page fetch a LAN http url at all? One probe says it.
    var probeUrl = String(request.media.contentUrl || request.media.contentId || '');
    if (probeUrl.indexOf('http://') === 0) {
      try {
        fetch(probeUrl, { method: 'GET', headers: { Range: 'bytes=0-1' } }).then(function (r) {
          debugToSender({ what: 'probe', ok: true, status: r.status });
        }).catch(function (e) {
          debugToSender({ what: 'probe', ok: false, err: String(e).slice(0, 200) });
        });
      } catch (e) {
        debugToSender({ what: 'probe', ok: false, err: 'throw ' + String(e).slice(0, 180) });
      }
    }

    if (baseConfig === null) {
      baseConfig = Object.assign({}, playerManager.getPlaybackConfig() || new cast.framework.PlaybackConfig());
    }
    const config = Object.assign(new cast.framework.PlaybackConfig(), baseConfig);

    // Music: no video tuning, and headers for the item on air, read at request time (the queue mixes sources).
    if (data.kind === 'music') {
      musicHeaders = sanitizeHeaders(data.headers);
      const apply = function (requestInfo) {
        if (Object.keys(musicHeaders).length > 0) requestInfo.headers = Object.assign({}, requestInfo.headers, musicHeaders);
      };
      config.manifestRequestHandler = apply;
      config.segmentRequestHandler = apply;
      playerManager.setPlaybackConfig(config);
      return request;
    }

    const drmType = String(data.drmType || 'NONE').toUpperCase();
    const licenseUrl = typeof data.licenseUrl === 'string' && data.licenseUrl ? data.licenseUrl : null;
    // Start high instead of crawling up: live channels were anchoring at the lowest rendition.
    const shakaConfig = { abr: { defaultBandwidthEstimate: 8000000 } };
    // The sender's quality cap: shaka reads restrictions at load, which is why a change reloads.
    if (typeof data.maxHeight === 'number' && data.maxHeight > 0) {
      shakaConfig.abr.restrictions = { maxHeight: data.maxHeight };
      // A rung picked from the real ladder is a choice, not a ceiling: ABR sat lower on every stall.
      if (data.pinHeight === true) shakaConfig.abr.restrictions.minHeight = data.maxHeight;
    }

    if (isNonEmptyObject(data.clearkeys)) {
      // shaka takes the hex kid -> hex key map verbatim, which is the form the sender already carries.
      shakaConfig.drm = { clearKeys: Object.assign({}, data.clearkeys) };
    } else if (drmType === 'CLEARKEY' && licenseUrl) {
      // Only useful where the manifest DECLARES ClearKey. Where it declares Widevine instead,
      // shaka can never be talked into asking a ClearKey licence — its parser skips org.w3.clearkey
      // on purpose ("we shouldn't put clearkey in this list") — and the phone does the exchange and
      // sends the keys inline. Verified in the shaka 4.9.2 source, not guessed.
      shakaConfig.drm = { servers: { 'org.w3.clearkey': licenseUrl } };
    } else if (drmType === 'WIDEVINE' && licenseUrl) {
      config.licenseUrl = licenseUrl;
      config.protectionSystem = cast.framework.ContentProtection.WIDEVINE;
    }

    const headers = sanitizeHeaders(data.headers);
    if (Object.keys(headers).length > 0) {
      const apply = headerApplier(headers);
      config.manifestRequestHandler = apply;
      config.segmentRequestHandler = apply;
      config.licenseRequestHandler = apply;
    }

    if (isNonEmptyObject(shakaConfig)) config.shakaConfig = shakaConfig;
    playerManager.setPlaybackConfig(config);

    return request;
  }
);

// Asked for each item right before its player is made, the preloaded one included, and for that item alone.
playerManager.setMediaPlaybackInfoHandler(function (request, config) {
  const player = innerPlayerOrNull();
  // One shaka player serves the whole session and merges what it is given: the keys of the item before would stay.
  if (player) player.configure({ drm: { clearKeys: undefined } });
  const data = (request.media && request.media.customData) || {};
  if (data.kind === 'music' && isNonEmptyObject(data.clearkeys)) {
    config.shakaConfig = { drm: { clearKeys: Object.assign({}, data.clearkeys) } };
  }
  return config;
});

// --- Music. Headers of the item on air, and its ReplayGain as the media element's volume: attenuation only, so the
// system volume and the peak are never exceeded.
let musicHeaders = {};

function currentCustomData() {
  const media = playerManager.getMediaInformation();
  return (media && media.customData) || {};
}

function mediaElement() {
  const root = playerShadowRoot();
  return root.querySelector('video, audio') || document.querySelector('video, audio');
}

function trackGain(data) {
  if (data.kind !== 'music' || typeof data.gainDb !== 'number') return 1;
  let gain = Math.min(1, Math.pow(10, data.gainDb / 20));
  if (typeof data.peak === 'number' && data.peak > 0) gain = Math.min(gain, 1 / data.peak);
  return gain;
}

let lastGain = null;
function applyItem() {
  const data = currentCustomData();
  if (data.kind === 'music') musicHeaders = sanitizeHeaders(data.headers);
  const el = mediaElement();
  if (!el) return;
  const gain = trackGain(data);
  if (el.volume !== gain) el.volume = gain;
  if (gain !== lastGain) {
    lastGain = gain;
    debugToSender({ what: 'gain', gain: Math.round(gain * 1000) / 1000 });
  }
}

let lastItemId = null;
playerManager.addEventListener(cast.framework.events.EventType.PLAYER_LOAD_COMPLETE, applyItem);
playerManager.addEventListener(cast.framework.events.EventType.PLAYING, applyItem);
playerManager.addEventListener(cast.framework.events.EventType.MEDIA_STATUS, function (event) {
  const id = event.mediaStatus && event.mediaStatus.currentItemId;
  if (id === lastItemId) return;
  lastItemId = id;
  applyItem();
});

// Which audio types this device decodes, asked by the sender at every connection. `samplerate` is ours: the media
// type parser does not know it, MediaCapabilities does.
function parseType(entry) {
  const parts = String(entry).split(';').map(function (p) { return p.trim(); });
  const out = { mime: parts[0], codecs: undefined, rate: undefined };
  parts.slice(1).forEach(function (p) {
    const kv = p.split('=');
    const value = (kv[1] || '').replace(/"/g, '');
    if (kv[0] === 'codecs') out.codecs = value;
    if (kv[0] === 'samplerate') out.rate = Number(value) || undefined;
  });
  return out;
}

function canPlay(entry) {
  const t = parseType(entry);
  const display = function () {
    try { return !!context.canDisplayType(t.mime, t.codecs); } catch (e) { return false; }
  };
  if (!t.rate || !navigator.mediaCapabilities) return Promise.resolve(display());
  const contentType = t.mime + (t.codecs ? '; codecs="' + t.codecs + '"' : '');
  return navigator.mediaCapabilities
    .decodingInfo({ type: 'file', audio: { contentType: contentType, samplerate: t.rate, channels: '2' } })
    .then(function (r) { return !!r.supported && display(); })
    .catch(display);
}

function answerCaps(senderId, types) {
  const list = Array.isArray(types) ? types.slice(0, 40) : [];
  Promise.all(list.map(canPlay)).then(function (results) {
    const ok = {};
    list.forEach(function (type, i) { ok[type] = results[i]; });
    context.sendCustomMessage(CHANNEL_NS, senderId, { type: 'caps', v: RECEIVER_V, ok: ok });
  });
}

// --- Quality channel. Where the runtime exposes its inner player the sender gets the REAL variant
// ladder and can cap it live; where it does not, the sender silently falls back to reload-with-cap.
const CHANNEL_NS = 'urn:x-cast:app.mediaclient.cast';

function innerPlayerOrNull() {
  return typeof playerManager.getShakaPlayer === 'function' ? playerManager.getShakaPlayer() : null;
}

// The WHOLE ladder: getVariantTracks drops what the cap restricts, and the sender could never go back up.
function allVariants(player) {
  const tracks = player.getVariantTracks();
  const manifest = typeof player.getManifest === 'function' ? player.getManifest() : null;
  if (!manifest || !Array.isArray(manifest.variants)) return tracks;
  const activeIds = new Set(tracks.filter(function (t) { return t.active; }).map(function (t) { return t.id; }));
  return manifest.variants.filter(function (v) { return v.video; }).map(function (v) {
    return { height: v.video.height, width: v.video.width, bandwidth: v.bandwidth, active: activeIds.has(v.id) };
  });
}

function broadcastLevels() {
  const player = innerPlayerOrNull();
  if (!player || typeof player.getVariantTracks !== 'function') return;
  const byHeight = new Map();
  allVariants(player).forEach(function (t) {
    if (!t.height) return;
    const cur = byHeight.get(t.height);
    if (!cur || (t.bandwidth || 0) > cur.bandwidth) {
      byHeight.set(t.height, { height: t.height, width: t.width || 0, bandwidth: t.bandwidth || 0, active: !!t.active });
    } else if (t.active) {
      cur.active = true;
    }
  });
  const levels = Array.from(byHeight.values()).sort(function (a, b) { return b.height - a.height; });
  if (levels.length) context.sendCustomMessage(CHANNEL_NS, undefined, { type: 'levels', levels: levels });
}

playerManager.addEventListener(cast.framework.events.EventType.PLAYER_LOAD_COMPLETE, broadcastLevels);
playerManager.addEventListener(cast.framework.events.EventType.BITRATE_CHANGED, broadcastLevels);

// No style code AT ALL, on purpose: re-applying the style via TextTracksManager, the sender's
// EDIT_TRACKS_INFO after the load and the !important CSS have each been tried and each made things
// worse. What follows only REPORTS. CAF turns MediaInfo.textTrackStyle into `[data-castcaptionsN]::cue`
// rules in a <style id="cue-style"> inside the player's shadow root — which paints the cues only when
// shaka draws them as NATIVE track cues (SimpleTextDisplayer). With shaka's UITextDisplayer the cues
// are plain DOM and no ::cue rule can reach them. Which of the two is on screen decides the fix.

function playerShadowRoot() {
  const host = document.querySelector('cast-media-player');
  return (host && host.shadowRoot) || document;
}

function cueStyleRules() {
  const root = playerShadowRoot();
  const el = (root.getElementById && root.getElementById('cue-style')) ||
    root.querySelector('#cue-style') || document.getElementById('cue-style');
  if (!el || !el.sheet) return null;
  const out = [];
  for (let i = 0; i < el.sheet.cssRules.length; i++) out.push(el.sheet.cssRules[i].cssText);
  return out.join(' ');
}

function styleProbe(when) {
  const root = playerShadowRoot();
  const video = document.querySelector('video') || root.querySelector('video');
  const tracks = video ? video.textTracks : null;
  let showing = 0;
  let cues = 0;
  for (let i = 0; tracks && i < tracks.length; i++) {
    if (tracks[i].mode !== 'showing') continue;
    showing++;
    cues += (tracks[i].activeCues || []).length;
  }
  debugToSender({
    what: 'style',
    when: when,
    // A shaka text CONTAINER means DOM cues, i.e. the ::cue stylesheet is painting nothing.
    ui: !!(root.querySelector('.shaka-text-container') || document.querySelector('.shaka-text-container')),
    tt: tracks ? tracks.length : -1,
    showing: showing,
    cues: cues,
  });
  const css = cueStyleRules();
  // The TAIL: CAF writes its own defaults first and the sender's style after, so the head of the
  // sheet is always the same six rules and says nothing.
  debugToSender({ what: 'cuecss', when: when, css: css ? css.slice(-300) : null });
}

// Late samples too: at load complete no cue is on screen yet, and an empty screen proves nothing.
playerManager.addEventListener(cast.framework.events.EventType.PLAYER_LOAD_COMPLETE, function () {
  styleProbe('load');
  setTimeout(function () { styleProbe('t8'); }, 8000);
  setTimeout(function () { styleProbe('t20'); }, 20000);
});

// Bumped on every deploy: Pages caches ~10 min, and without this the sender log cannot say
// WHICH receiver actually ran — that ambiguity already cost one round of debugging.
const RECEIVER_V = 17;

// The receiver's own eyes, sent to the sender: devtools is not reachable on every device.
function debugToSender(payload) {
  try { context.sendCustomMessage(CHANNEL_NS, undefined, Object.assign({ type: 'debug', v: RECEIVER_V }, payload)); } catch (e) {}
}

// Life of a load, event by event: where a silent black screen actually stops is here, not a guess.
var seenEvents = {};
[
  'PLAYER_LOAD_COMPLETE', 'LOADED_METADATA', 'LOADED_DATA', 'CAN_PLAY', 'PLAYING',
  'WAITING', 'BUFFERING', 'STALLED', 'SUSPEND', 'RATE_CHANGE', 'PAUSE',
].forEach(function (name) {
  var type = cast.framework.events.EventType[name];
  if (!type) return;
  playerManager.addEventListener(type, function () {
    seenEvents[name] = (seenEvents[name] || 0) + 1;
    if (seenEvents[name] > 3) return;
    var stats = null;
    try { var st = playerManager.getStats(); stats = st.width + 'x' + st.height + '@' + Math.round(st.streamBandwidth / 1000) + 'k'; } catch (e) {}
    debugToSender({ what: 'ev', ev: name, n: seenEvents[name], stats: stats });
  });
});
playerManager.addEventListener(cast.framework.events.EventType.MEDIA_STATUS, function (event) {
  var state = event.mediaStatus && event.mediaStatus.playerState;
  if (state && state !== seenEvents._lastState) {
    seenEvents._lastState = state;
    debugToSender({ what: 'state', state: state });
  }
});

context.addCustomMessageListener(CHANNEL_NS, function (event) {
  const data = event.data || {};
  if (data.type === 'caps') return answerCaps(event.senderId, data.types);
  if (data.type !== 'cap') return;
  const player = innerPlayerOrNull();
  if (!player || typeof player.configure !== 'function') return;
  const h = Number(data.maxHeight) || 0;
  // Restrictions ONLY, nothing clever: the variant jump with a cleared buffer, its safeMargin
  // variant and the edge seek all wedged the box's pipeline on BUFFERING+PAUSE (measured). The
  // sender now applies a cap by reloading; this stays for senders already installed.
  player.configure({ abr: { restrictions: { maxHeight: h > 0 ? h : Infinity } } });
  setTimeout(broadcastLevels, 1000);
});

// Logged AND reported to the sender: the default CAF error screen stays for the viewer.
playerManager.addEventListener(cast.framework.events.EventType.ERROR, function (event) {
  console.error('playback error', event.detailedErrorCode, event.error);
  var detail = null;
  // shaka asks for inline keys at a data: url that spells them: it never reaches the sender's log.
  try { detail = JSON.stringify(event.error).replace(/data:[^"\\]*/g, 'data:').slice(0, 400); } catch (e) {}
  debugToSender({ what: 'error', code: event.detailedErrorCode || 0, reason: event.reason || null, detail: detail });
});

// Why a receiver closes after a while: a heartbeat with memory and buffer, and the system's own reason.
setInterval(function () {
  var hb = { what: 'hb' };
  try { hb.state = playerManager.getPlayerState(); } catch (e) {}
  try { if (performance.memory) hb.heapMb = Math.round(performance.memory.usedJSHeapSize / 1048576); } catch (e) {}
  try {
    var v = document.querySelector('cast-media-player') && document.querySelector('cast-media-player').shadowRoot;
    var el = (v && v.querySelector('video')) || document.querySelector('video');
    if (el) {
      hb.t = Math.round(el.currentTime);
      if (el.buffered.length) hb.ahead = Math.round((el.buffered.end(el.buffered.length - 1) - el.currentTime) * 10) / 10;
      var q = el.getVideoPlaybackQuality && el.getVideoPlaybackQuality();
      if (q) hb.dropped = q.droppedVideoFrames + '/' + q.totalVideoFrames;
    }
  } catch (e) {}
  try { var st = playerManager.getStats(); hb.h = st.height; hb.estKbps = Math.round(st.estimatedBandwidth / 1000); } catch (e) {}
  try { hb.senders = context.getSenders().length; } catch (e) {}
  debugToSender(hb);
}, 30000);
[cast.framework.system.EventType.SHUTDOWN, cast.framework.system.EventType.SENDER_DISCONNECTED,
  cast.framework.system.EventType.ERROR]
  .filter(Boolean)
  .forEach(function (type) {
    context.addEventListener(type, function (event) {
      debugToSender({ what: 'system', type: type, reason: event && (event.reason || event.data) || null });
    });
  });
window.addEventListener('error', function (e) { debugToSender({ what: 'jserror', msg: String(e.message).slice(0, 200) }); });

context.start({
  // MPL for HLS, shaka for DASH: measured on a Samsung panel, shaka's TS transmux downloads
  // segments for ever and never produces LOADED_METADATA. The request handlers apply to both
  // players, and every DRM stream here is DASH, which stays on shaka regardless.
  useShakaForHls: false,
  customNamespaces: (function () { const ns = {}; ns[CHANNEL_NS] = cast.framework.system.MessageType.JSON; return ns; })(),
  // Default idle timeout: a live stream keeps reporting progress and stays alive, a stopped VOD should not.
  disableIdleTimeout: false,
});
