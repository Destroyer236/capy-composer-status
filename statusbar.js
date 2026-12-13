/* Capy composer statusbar
 * 在输入框下方显示当前会话的统计（轮次、步数、模型/工具用时、token 速度）。
 * 数据来源：Capy 客户端自己的 store worker —— 不是外部 API，也不需要任何 Key。
 *   install.py 会把 worker-tap.js 拼进 store.worker 的副本里，
 *   这里改写 Worker/SharedWorker 的 URL 让它加载那个副本，
 *   抓到的会话事件通过 BroadcastChannel 回到页面。
 */
(function () {
  "use strict";

  if (window.__capyStatusbarLoaded) return;
  window.__capyStatusbarLoaded = true;

  var CHANNEL = "capy-statusbar";
  var TAP_PATH = "/assets/capy-store-tap.js";
  var BAR_HEIGHT = 22;
  var GAP = 6;
  var MAX_EVENTS_PER_JAM = 4000;
  var MAX_JAMS = 8;

  var state = {
    threadId: null,
    stats: null,
    gap: null,
    gapAt: 0,
    gapContainer: null,
    level: 0,
    available: 0,
    signature: "",
    fit: null,
    composerRect: null,
    visible: false,
    frames: { ws: 0, http: 0 },
    lastIngestAt: 0,
    lastError: null
  };

  /* ---------- 改写 Worker URL：让客户端加载带抓包的 store.worker 副本 ---------- */

  (function patchWorkers() {
    function rewrite(url) {
      try {
        var raw = typeof url === "string" ? url : (url && url.href) || String(url);
        if (raw.indexOf("store.worker-") < 0) return url;
        var parsed = new URL(raw, location.href);
        parsed.pathname = TAP_PATH;
        parsed.search = "";
        parsed.hash = "";
        return parsed.toString();
      } catch (e) {
        return url;
      }
    }

    var NativeWorker = window.Worker;
    if (typeof NativeWorker === "function") {
      var PWorker = function (url, options) {
        return new NativeWorker(rewrite(url), options);
      };
      PWorker.prototype = NativeWorker.prototype;
      window.Worker = PWorker;
    }

    var NativeSharedWorker = window.SharedWorker;
    if (typeof NativeSharedWorker === "function") {
      var PSharedWorker = function (url, options) {
        return new NativeSharedWorker(rewrite(url), options);
      };
      PSharedWorker.prototype = NativeSharedWorker.prototype;
      PSharedWorker.__capyPatched = true;
      window.SharedWorker = PSharedWorker;
    }
  })();

  /* ---------- 页面侧同样抓一份（页面自己也可能直接连实时网关） ---------- */

  (function tapPage() {
    function isJsonish(type) {
      return type.indexOf("json") >= 0 || type.indexOf("event-stream") >= 0 || type.indexOf("text/plain") >= 0;
    }

    function interesting(text) {
      return typeof text === "string" && text.length > 20 && text.length < 800000 &&
        text.indexOf('"jamId"') >= 0 && (text.indexOf('"kind"') >= 0 || text.indexOf('"payload"') >= 0);
    }

    function feed(text, at) {
      try {
        ingest(text, at);
        scheduleRecompute();
      } catch (e) {}
    }

    var NativeSocket = window.WebSocket;
    if (typeof NativeSocket === "function") {
      var Socket = function (url, protocols) {
        var ws = protocols === undefined ? new NativeSocket(url) : new NativeSocket(url, protocols);
        try {
          ws.addEventListener("message", function (event) {
            if (typeof event.data !== "string" || !interesting(event.data)) return;
            state.frames.ws += 1;
            state.lastIngestAt = Date.now();
            feed(event.data, Date.now());
          });
        } catch (e) {}
        return ws;
      };
      Socket.prototype = NativeSocket.prototype;
      Socket.CONNECTING = NativeSocket.CONNECTING;
      Socket.OPEN = NativeSocket.OPEN;
      Socket.CLOSING = NativeSocket.CLOSING;
      Socket.CLOSED = NativeSocket.CLOSED;
      window.WebSocket = Socket;
    }

    var nativeFetch = window.fetch;
    if (typeof nativeFetch === "function") {
      window.fetch = function () {
        var promise = nativeFetch.apply(window, arguments);
        try {
          return promise.then(function (response) {
            try {
              var type = (response.headers.get("content-type") || "").toLowerCase();
              if (!isJsonish(type) || !response.body) return response;
              var clone = response.clone();
              var reader = clone.body && clone.body.getReader ? clone.body.getReader() : null;
              if (!reader) return response;
              var streaming = type.indexOf("ndjson") >= 0 || type.indexOf("event-stream") >= 0;
              var decoder = new TextDecoder();
              var buffer = "";
              var whole = "";

              function pump() {
                reader.read().then(function (result) {
                  if (result.done) {
                    if (buffer.trim() && interesting(buffer)) {
                      state.frames.http += 1;
                      feed(buffer, Date.now());
                    }
                    if (!streaming && whole && interesting(whole)) {
                      state.frames.http += 1;
                      feed(whole, Date.now());
                    }
                    return;
                  }
                  var at = Date.now();
                  var text = decoder.decode(result.value, { stream: true });
                  if (streaming) {
                    buffer += text;
                    var parts = buffer.split("\n");
                    buffer = parts.pop();
                    for (var i = 0; i < parts.length; i += 1) {
                      var line = parts[i].trim();
                      if (line.length > 20 && interesting(line)) {
                        state.frames.http += 1;
                        feed(line, at);
                      }
                    }
                  } else {
                    whole += text;
                  }
                  pump();
                }).catch(function () {});
              }

              pump();
            } catch (e) {}
            return response;
          });
        } catch (e) {
          return promise;
        }
      };
    }
  })();

  /* ---------- 小工具 ---------- */

  function toTime(value) {
    if (typeof value === "number") return isFinite(value) ? value : 0;
    if (value instanceof Date) return value.getTime();
    if (typeof value === "string") {
      var parsed = Date.parse(value);
      return isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  function num(value) {
    var n = typeof value === "string" ? Number(value) : value;
    return typeof n === "number" && isFinite(n) ? n : 0;
  }

  function fmtDur(ms) {
    if (!ms || ms <= 0) return "0秒";
    var total = Math.round(ms / 1000);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + "小时" + m + "分";
    if (m > 0) return m + "分" + s + "秒";
    return s + "秒";
  }

  function fmtTokens(n) {
    if (!n) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e4) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }

  function fmtTime(ms) {
    if (!ms) return "—";
    var d = new Date(ms);
    function pad(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }

  /* ---------- 事件收集 ---------- */

  var jams = Object.create(null);
  var jamOrder = [];

  function ensureJam(jamId) {
    var jam = jams[jamId];
    if (jam) return jam;
    jam = { id: jamId, events: Object.create(null), ids: [], kinds: Object.create(null) };
    jams[jamId] = jam;
    jamOrder.push(jamId);
    while (jamOrder.length > MAX_JAMS) {
      var oldest = jamOrder.shift();
      if (oldest !== jamId) delete jams[oldest];
    }
    return jam;
  }

  function isEventLike(node) {
    if (!node || typeof node !== "object") return false;
    if (typeof node.jamId !== "string") return false;
    var kind = node.kind || node.type;
    if (typeof kind !== "string") return false;
    return node.payload !== undefined || node.createdAt !== undefined || node.blocks !== undefined;
  }

  function scan(node, out, depth) {
    if (!node || typeof node !== "object" || depth > 9 || out.length >= 400) return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length && i < 300; i += 1) scan(node[i], out, depth + 1);
      return;
    }
    if (isEventLike(node)) {
      out.push(node);
      return;
    }
    var keys = Object.keys(node);
    for (var k = 0; k < keys.length; k += 1) scan(node[keys[k]], out, depth + 1);
  }

  function pick() {
    for (var i = 0; i < arguments.length; i += 1) {
      var value = arguments[i];
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  }

  function summarize(event) {
    var payload = event.payload || event.data || {};
    var kind = String(pick(event.kind, event.type, event.event_kind) || "");
    var createdAt = toTime(pick(event.createdAt, event.created_at, payload.createdAt, payload.created_at));
    var startedAt = toTime(pick(payload.startedAt, payload.started_at, event.startedAt, event.started_at));
    var usage = payload.usage || event.usage || null;
    var blocks = Array.isArray(payload.blocks) ? payload.blocks : [];
    var calls = Array.isArray(payload.calls) ? payload.calls : [];
    var actor = event.actor || payload.actor || {};
    var origin = event.origin || payload.origin || {};

    var toolSteps = 0;
    var toolMs = 0;
    var i;

    for (i = 0; i < blocks.length; i += 1) {
      var block = blocks[i];
      if (!block) continue;
      var blockType = String(block.type || "");
      if (blockType.indexOf("tool") === 0) toolSteps += 1;
      if (block.durationMs !== undefined) toolMs += num(block.durationMs);
    }
    for (i = 0; i < calls.length; i += 1) {
      var call = calls[i];
      if (!call) continue;
      toolSteps += 1;
      toolMs += num(call.durationMs);
    }
    if (!toolSteps && payload.durationMs !== undefined && /tool/i.test(kind)) {
      toolSteps = 1;
      toolMs += num(payload.durationMs);
    }
    // 工具结果里带精确耗时：payload.data.duration_ms（bash 的 exit_code 那一坨）
    var toolData = payload.data;
    if (toolData && typeof toolData === "object") {
      var exact = num(pick(toolData.duration_ms, toolData.durationMs, toolData.elapsed_ms));
      if (exact > 0) {
        if (!toolSteps) toolSteps = 1;
        toolMs += exact;
      }
    }

    var chars = 0;
    for (var t = 0; t < blocks.length; t += 1) {
      var blockText = blocks[t] && blocks[t].text;
      if (typeof blockText === "string") chars += blockText.length;
    }
    if (typeof payload.text === "string") chars += payload.text.length;

    var stateName = String(pick(event.state, payload.state) || "");
    var contextTokens = payload.contextTokens;
    var contextTotal = 0;
    if (contextTokens && typeof contextTokens === "object") {
      var contextKeys = Object.keys(contextTokens);
      for (var c = 0; c < contextKeys.length; c += 1) contextTotal += num(contextTokens[contextKeys[c]]);
    }

    return {
      id: String(event.id || kind + ":" + createdAt + ":" + (event.jamId || "")),
      kind: kind,
      state: stateName,
      complete: !stateName || /committed|answered|complete|settled/.test(stateName),
      toolCallId: String(pick(payload.toolCallId, payload.tool_call_id) || ""),
      isRetryOrEdit: Boolean(payload.retryOf || payload.editOf || payload.retry_of || payload.edit_of),
      contextTotal: contextTotal,
      chars: chars,
      createdAt: createdAt,
      startedAt: startedAt,
      isUserMessage: isUserMessage(kind, payload, blocks, actor, origin),
      toolSteps: toolSteps,
      toolMs: toolMs,
      isToolResult: kind === "tool_result",
      inputTokens: num(usage && usage.inputTokens),
      outputTokens: num(usage && usage.outputTokens),
      cacheReadTokens: num(usage && usage.cacheReadTokens),
      cacheWriteTokens: num(usage && usage.cacheWriteTokens),
      model: String((payload.model && payload.model.modelId) || (event.model && event.model.modelId) || ""),
      payloadKeys: Object.keys(payload).slice(0, 24)
    };
  }

  function isUserMessage(kind, payload, blocks, actor, origin) {
    if (kind !== "message") return false;
    var actorType = String(pick(actor.type, actor.kind, payload.role) || "").toLowerCase();
    if (actorType === "user" || actorType === "service_user" || actorType === "human") return true;
    if (actorType === "agent" || actorType === "system" || actorType === "assistant") return false;
    var originType = String(pick(origin.type, origin.kind) || "").toLowerCase();
    if (originType === "web" || originType === "api" || originType === "slack" || originType === "linear") return true;
    for (var i = 0; i < blocks.length; i += 1) {
      if (blocks[i] && String(blocks[i].type || "").indexOf("tool") === 0) return false;
    }
    return !payload.usage;
  }

  function addEvent(event, at) {
    if (!event || typeof event.jamId !== "string") return;
    var jam = ensureJam(event.jamId);
    var record = summarize(event);
    var live = at !== null;
    var stamp = live ? at || Date.now() : 0;
    record.at = stamp;
    record.firstAt = live ? stamp : 0;
    record.lastAt = stamp;
    record.frames = live ? 1 : 0;
    record.firstChars = record.chars;
    var existing = jam.events[record.id];
    if (existing) {
      // 同一个事件会以多帧到达（流式增量 → committed）：累计到达时序，留信息更全的那份
      if (live) {
        existing.frames = (existing.frames || 0) + 1;
        existing.lastAt = stamp;
        if (!existing.firstAt) {
          existing.firstAt = stamp;
          existing.firstChars = record.chars;
        } else if (stamp < existing.firstAt) {
          existing.firstAt = stamp;
          existing.firstChars = record.chars;
        }
      }
      if (record.chars > (existing.chars || 0)) existing.chars = record.chars;
      var better =
        (record.complete && !existing.complete) ||
        record.outputTokens > existing.outputTokens ||
        record.inputTokens > existing.inputTokens ||
        record.toolMs > existing.toolMs ||
        record.toolSteps > existing.toolSteps ||
        record.contextTotal > existing.contextTotal;
      if (better) {
        record.firstAt = existing.firstAt;
        record.lastAt = existing.lastAt;
        record.frames = existing.frames;
        record.firstChars = existing.firstChars || 0;
        record.chars = Math.max(record.chars || 0, existing.chars || 0);
        jam.events[record.id] = record;
      }
      return;
    }
    jam.events[record.id] = record;
    jam.ids.push(record.id);
    jam.kinds[record.kind] = (jam.kinds[record.kind] || 0) + 1;
    while (jam.ids.length > MAX_EVENTS_PER_JAM) {
      var dropped = jam.ids.shift();
      delete jam.events[dropped];
    }
  }

  function ingest(text, at) {
    var stamp = at === undefined ? Date.now() : at;
    if (typeof text !== "string" || text.length < 20) return;
    var payload = null;
    try {
      payload = JSON.parse(text);
    } catch (e) {
      payload = null;
    }

    if (payload) {
      var found = [];
      scan(payload, found, 0);
      for (var i = 0; i < found.length; i += 1) {
        rememberShape(found[i]);
        addEvent(found[i], stamp);
      }
      return;
    }

    // NDJSON：一行一帧
    var lines = text.split("\n");
    for (var line = 0; line < lines.length && line < 200; line += 1) {
      var trimmed = lines[line].trim();
      if (trimmed.length < 20) continue;
      var frame = null;
      try {
        frame = JSON.parse(trimmed);
      } catch (e2) {
        continue;
      }
      if (!frame) continue;
      var hits = [];
      scan(frame, hits, 0);
      for (var h = 0; h < hits.length; h += 1) {
        rememberShape(hits[h]);
        addEvent(hits[h], stamp);
      }
    }
  }

  /* ---------- 历史：直接读客户端自己的 IndexedDB 缓存 ---------- */

  var historyLoaded = false;
  var historyLoading = false;

  function collectStored(value) {
    var found = [];
    scan(value, found, 0);
    for (var i = 0; i < found.length; i += 1) {
      rememberShape(found[i]);
      addEvent(found[i], null);
    }
  }

  function loadHistory(callback) {
    if (historyLoading || typeof indexedDB === "undefined") {
      if (callback) callback();
      return;
    }
    historyLoading = true;
    var request;
    try {
      request = indexedDB.open("capy-store-v7");
    } catch (e) {
      historyLoading = false;
      if (callback) callback();
      return;
    }
    request.onerror = function () {
      historyLoading = false;
      if (callback) callback();
    };
    request.onblocked = function () {
      historyLoading = false;
      if (callback) callback();
    };
    request.onsuccess = function () {
      var db = request.result;
      var names = Array.prototype.slice.call(db.objectStoreNames).filter(function (name) {
        return name === "records" || name === "windows" || name === "resources";
      });
      var pending = names.length;
      var settled = false;
      function finish() {
        if (settled) return;
        settled = true;
        historyLoading = false;
        historyLoaded = true;
        try {
          db.close();
        } catch (e) {}
        if (callback) callback();
      }
      if (pending === 0) return finish();
      names.forEach(function (name) {
        var tx;
        try {
          tx = db.transaction(name, "readonly");
        } catch (e) {
          pending -= 1;
          if (pending === 0) finish();
          return;
        }
        var cursorRequest;
        try {
          cursorRequest = tx.objectStore(name).openCursor();
        } catch (e) {
          pending -= 1;
          if (pending === 0) finish();
          return;
        }
        var seenRows = 0;
        cursorRequest.onsuccess = function () {
          var cursor = cursorRequest.result;
          if (!cursor) {
            pending -= 1;
            if (pending === 0) finish();
            return;
          }
          seenRows += 1;
          try {
            collectStored(cursor.value);
          } catch (e) {}
          if (seenRows < 6000) cursor.continue();
          else {
            pending -= 1;
            if (pending === 0) finish();
          }
        };
        cursorRequest.onerror = function () {
          pending -= 1;
          if (pending === 0) finish();
        };
      });
    };
  }

  /* ---------- 统计 ---------- */

  function computeStats(jamId) {
    var jam = jams[jamId];
    if (!jam) return null;

    var list = [];
    for (var i = 0; i < jam.ids.length; i += 1) {
      var record = jam.events[jam.ids[i]];
      if (record) list.push(record);
    }
    list.sort(function (a, b) {
      return a.createdAt - b.createdAt;
    });

    var stats = {
      rounds: 0,
      steps: 0,
      toolResults: 0,
      toolMs: 0,
      modelMs: 0,
      modelSamples: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      contextTotal: 0,
      events: list.length,
      countedEvents: 0,
      firstAt: 0,
      lastAt: 0,
      spanMs: 0,
      perRoundMs: 0,
      tokensPerSecond: 0,
      kinds: jam.kinds
    };

    var seenToolCalls = Object.create(null);
    var previousAt = 0;
    var previousKind = "";

    for (var n = 0; n < list.length; n += 1) {
      var item = list[n];
      if (!item.complete) continue;

      stats.countedEvents += 1;
      if (!stats.firstAt) stats.firstAt = item.createdAt;
      if (item.createdAt > stats.lastAt) stats.lastAt = item.createdAt;
      stats.inputTokens += item.inputTokens;
      stats.outputTokens += item.outputTokens;
      stats.cacheReadTokens += item.cacheReadTokens;
      if (item.contextTotal > stats.contextTotal) stats.contextTotal = item.contextTotal;

      if (item.kind === "tool_result") {
        var callKey = item.toolCallId || item.id;
        if (!seenToolCalls[callKey]) {
          seenToolCalls[callKey] = true;
          stats.toolResults += 1;
          // 工具结果自带精确耗时；缺了才退回「上一条事件 → 本次结果」的时间差
          var exactMs = item.toolMs;
          if (exactMs > 0) {
            stats.toolMs += exactMs;
          } else if (previousAt && item.createdAt > previousAt) {
            var gap = item.createdAt - previousAt;
            if (gap > 0 && gap < 10 * 60 * 1000) stats.toolMs += gap;
          }
        }
      } else {
        stats.steps += item.toolSteps;
        if (item.kind === "assistant") {
          // 实测：这一轮被我们看到了多帧（流式增量 → committed）
          if (item.startedAt && item.createdAt > item.startedAt) {
            var windowMs = item.createdAt - item.startedAt;
            if (windowMs > 0 && windowMs < 60 * 60 * 1000) {
              stats.modelMs += windowMs;
              stats.modelSamples += 1;
            }
          } else if (previousKind === "message" && previousAt && item.createdAt > previousAt) {
            // 没有 startedAt 时，用「收到提问 → 本轮回复」的时间差兜底
            var replyMs = item.createdAt - previousAt;
            if (replyMs > 0 && replyMs < 10 * 60 * 1000) {
              stats.modelMs += replyMs;
              stats.modelSamples += 1;
            }
          }
        }
      }

      if (item.isUserMessage && !item.isRetryOrEdit) stats.rounds += 1;

      if (item.createdAt) {
        previousAt = item.createdAt;
        previousKind = item.kind;
      }
    }

    if (stats.toolResults > stats.steps) stats.steps = stats.toolResults;
    stats.spanMs = stats.lastAt > stats.firstAt ? stats.lastAt - stats.firstAt : 0;
    stats.perRoundMs = stats.rounds > 0 ? (stats.modelMs + stats.toolMs) / stats.rounds : 0;

    var seconds = stats.modelMs / 1000;
    stats.tokensPerSecond = seconds > 0 ? stats.outputTokens / seconds : 0;
    return stats;
  }

  var recomputeQueued = false;

  function scheduleRecompute() {
    if (recomputeQueued) return;
    recomputeQueued = true;
    requestAnimationFrame(function () {
      recomputeQueued = false;
      try {
        state.stats = state.threadId ? computeStats(state.threadId) : null;
        renderBar();
        if (tip.getAttribute("data-open") === "1") {
          positionPopover(tip);
          renderTip();
          positionPopover(tip);
        }
      } catch (e) {
        state.lastError = String((e && e.message) || e);
      }
    });
  }

  /* ---------- 通道 ---------- */

  function connect() {
    if (typeof BroadcastChannel !== "function") return;
    var channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = function (message) {
      var data = message && message.data;
      if (!data || typeof data.d !== "string") return;
      if (data.t === "ws") state.frames.ws += 1;
      else if (data.t === "http") state.frames.http += 1;
      state.lastIngestAt = Date.now();
      try {
        ingest(data.d);
        scheduleRecompute();
      } catch (e) {
        state.lastError = String((e && e.message) || e);
      }
    };
  }

  /* ---------- DOM ---------- */

  var host = document.createElement("div");
  host.id = "capy-statusbar-host";

  var style = document.createElement("style");
  style.textContent = [
    "#capy-statusbar-host{position:fixed;inset:0;pointer-events:none;z-index:2147483000;",
    "font-family:ui-sans-serif,-apple-system,'Segoe UI',system-ui,sans-serif;font-size:11px;",
    "line-height:1.4;letter-spacing:.01em;color:var(--muted-foreground,#9aa0a6)}",
    "#capy-statusbar-host .csb-bar{position:absolute;display:flex;align-items:center;justify-content:center;gap:6px;",
    "height:" + BAR_HEIGHT + "px;padding:0 2px;box-sizing:border-box;pointer-events:auto;",
    "white-space:nowrap;max-width:calc(100vw - 16px);transition:opacity .12s ease}",
    "#capy-statusbar-host .csb-bar[hidden]{display:none}",
    "#capy-statusbar-host .csb-label,#capy-statusbar-host .csb-label-inline{font-weight:500;opacity:.85;color:var(--foreground,#e6e6e6);margin-right:2px}",
    "#capy-statusbar-host .csb-items{display:flex;align-items:center;gap:8px;font-variant-numeric:tabular-nums}",
    "#capy-statusbar-host .csb-sep{opacity:.35}",
    "#capy-statusbar-host .csb-dim{opacity:.7}",
    "#capy-statusbar-host .csb-act{pointer-events:auto;border:0;background:transparent;padding:0 2px;",
    "height:18px;min-width:18px;cursor:pointer;color:inherit;opacity:.7;font-size:12px;",
    "border-radius:5px;display:inline-flex;align-items:center;justify-content:center;font-family:inherit}",
    "#capy-statusbar-host .csb-act:hover{opacity:1;background:color-mix(in srgb,currentColor 12%,transparent)}",
    "#capy-statusbar-host .csb-tip{position:absolute;box-sizing:border-box;pointer-events:none;",
    "background:var(--popover,#1b1b1f);border:1px solid color-mix(in srgb,currentColor 16%,transparent);",
    "border-radius:9px;padding:9px 11px;box-shadow:0 10px 30px rgba(0,0,0,.35);display:none;",
    "font-size:11.5px;min-width:214px;color:var(--popover-foreground,#e6e6e6)}",
    "#capy-statusbar-host .csb-tip[data-open='1']{display:block}",
    "#capy-statusbar-host .csb-tip-row{display:flex;justify-content:space-between;gap:18px;padding:2px 0}",
    "#capy-statusbar-host .csb-tip-row span:first-child{opacity:.65}",
    "#capy-statusbar-host .csb-tip-row span:last-child{font-variant-numeric:tabular-nums}",
    "#capy-statusbar-host .csb-tip-foot{margin-top:6px;padding-top:6px;opacity:.55;",
    "border-top:1px solid color-mix(in srgb,currentColor 12%,transparent)}",
    "#capy-statusbar-host .csb-setup{position:absolute;box-sizing:border-box;pointer-events:auto;",
    "display:none;background:var(--popover,#1b1b1f);border:1px solid color-mix(in srgb,currentColor 16%,transparent);",
    "border-radius:9px;padding:10px 11px;box-shadow:0 10px 30px rgba(0,0,0,.35);width:360px;",
    "color:var(--popover-foreground,#e6e6e6);font-size:11.5px}",
    "#capy-statusbar-host .csb-setup[data-open='1']{display:block}",
    "#capy-statusbar-host .csb-setup p{margin:0 0 7px;opacity:.7;line-height:1.5}",
    "#capy-statusbar-host .csb-row{display:flex;gap:6px;justify-content:flex-end;margin-top:8px}",
    "#capy-statusbar-host .csb-btn{pointer-events:auto;height:24px;padding:0 9px;border-radius:6px;",
    "font-size:11.5px;font-family:inherit;cursor:pointer;border:1px solid color-mix(in srgb,currentColor 20%,transparent);",
    "background:transparent;color:inherit}",
    "#capy-statusbar-host .csb-btn:hover{background:color-mix(in srgb,currentColor 10%,transparent)}",
    "#capy-statusbar-host .csb-btn[data-primary='1']{background:color-mix(in srgb,currentColor 16%,transparent);font-weight:500}"
  ].join("");

  var bar = document.createElement("div");
  bar.className = "csb-bar";
  bar.setAttribute("hidden", "");

  var items = document.createElement("span");
  items.className = "csb-items";

  var gear = document.createElement("button");
  gear.className = "csb-act";
  gear.type = "button";
  gear.title = "会话统计设置";
  gear.textContent = "\u2699";

  bar.appendChild(items);
  bar.appendChild(gear);

  var tip = document.createElement("div");
  tip.className = "csb-tip";

  var panel = document.createElement("div");
  panel.className = "csb-setup";

  host.appendChild(style);
  host.appendChild(bar);
  host.appendChild(tip);
  host.appendChild(panel);

  function chip(parent, text, extraClass) {
    var span = document.createElement("span");
    span.textContent = text;
    if (extraClass) span.className = extraClass;
    parent.appendChild(span);
    return span;
  }

  function renderChips(level) {
    items.textContent = "";
    var stats = state.stats;

    if (!stats || stats.events === 0) {
      chip(items, state.frames.ws + state.frames.http > 0 ? "等待本会话的事件…" : "等待会话数据…", "csb-dim");
      return;
    }

    var showLabel = level <= 1;
    var showOutput = level === 0;
    var showTool = level <= 2;
    var showModel = level <= 3;
    var showSteps = level <= 4;
    var showSpeed = true;

    if (showLabel) chip(items, "会话统计", "csb-label-inline");
    chip(items, stats.rounds + "轮");
    if (showSteps) {
      chip(items, "·", "csb-sep");
      chip(items, stats.steps + "步");
    }
    if (showModel && stats.modelMs > 0) {
      chip(items, "·", "csb-sep");
      chip(items, "模型 " + fmtDur(stats.modelMs));
    }
    if (showTool && stats.toolMs > 0) {
      chip(items, "·", "csb-sep");
      chip(items, "工具 " + fmtDur(stats.toolMs));
    }
    if (showOutput && stats.outputTokens > 0) {
      chip(items, "·", "csb-sep");
      chip(items, "输出 " + fmtTokens(stats.outputTokens) + " tok");
    }
    if (showSpeed && stats.tokensPerSecond > 0) {
      chip(items, "·", "csb-sep");
      chip(items, Math.round(stats.tokensPerSecond) + " tok/s");
    }
  }

  function statsSignature() {
    var stats = state.stats;
    if (!stats) return "none";
    return [stats.events, stats.rounds, stats.steps, stats.modelMs, stats.toolMs, stats.outputTokens, Math.round(stats.tokensPerSecond)].join(",");
  }

  function chooseLevel(available) {
    var chosen = 5;
    var fits = false;
    for (var level = 0; level <= 5; level += 1) {
      renderChips(level);
      var width = bar.offsetWidth || 0;
      if (!available || width + 12 <= available) {
        chosen = level;
        fits = true;
        break;
      }
    }
    state.level = chosen;
    renderChips(chosen);
    return fits;
  }

  function renderBar() {
    if (!state.threadId) {
      bar.setAttribute("hidden", "");
      hideTip();
      hidePanel();
      return;
    }
    bar.removeAttribute("hidden");
    renderChips(state.level || 0);
  }

  function renderTip() {
    tip.textContent = "";
    var stats = state.stats;
    if (!stats || stats.events === 0) {
      hideTip();
      return;
    }

    function row(name, value) {
      var div = document.createElement("div");
      div.className = "csb-tip-row";
      var a = document.createElement("span");
      a.textContent = name;
      var b = document.createElement("span");
      b.textContent = value;
      div.appendChild(a);
      div.appendChild(b);
      tip.appendChild(div);
    }

    row("轮次", String(stats.rounds));
    row("步数（工具调用）", String(stats.steps));
    row("模型用时", stats.modelMs > 0 ? fmtDur(stats.modelMs) : "—");
    row("工具调用用时", stats.toolMs > 0 ? fmtDur(stats.toolMs) : "—");
    row("会话总时长", stats.spanMs > 0 ? fmtDur(stats.spanMs) : "—");
    row("平均每轮", stats.perRoundMs > 0 ? fmtDur(stats.perRoundMs) : "—");
    row("当前上下文", stats.contextTotal > 0 ? fmtTokens(stats.contextTotal) + " tokens" : "—");
    row("输出 tokens", fmtTokens(stats.outputTokens));
    row("累计输入 tokens", fmtTokens(stats.inputTokens));
    row("累计缓存读取", fmtTokens(stats.cacheReadTokens));
    row("输出速度", stats.tokensPerSecond > 0 ? Math.round(stats.tokensPerSecond) + " tok/s" : "—");
    row("事件数", stats.countedEvents + " / " + stats.events);

    var foot = document.createElement("div");
    foot.className = "csb-tip-foot";
    foot.textContent =
      "最近事件 " + fmtTime(stats.lastAt) + " · 通道 " + state.frames.ws + "/" + state.frames.http +
      " · 速度 = Σ输出token ÷ Σ(请求开始→完成)，含首字等待";
    tip.appendChild(foot);
  }

  function hideTip() {
    tip.setAttribute("data-open", "0");
  }

  function showTip() {
    if (!state.stats || !state.stats.events) return;
    renderTip();
    tip.setAttribute("data-open", "1");
    positionPopover(tip);
  }

  var panelOpen = false;

  function hidePanel() {
    panelOpen = false;
    panel.setAttribute("data-open", "0");
  }

  var shapes = Object.create(null);

  function shapeOf(value, depth) {
    if (depth > 4) return "…";
    if (value === null) return "null";
    if (Array.isArray(value)) return "[" + value.length + "]" + (value.length ? shapeOf(value[0], depth + 1) : "");
    var type = typeof value;
    if (type === "string") return value.length > 24 ? "string(" + value.length + ")" : JSON.stringify(value);
    if (type === "number" || type === "boolean") return String(value);
    if (type === "object") {
      var keys = Object.keys(value).slice(0, 18);
      var parts = [];
      for (var i = 0; i < keys.length; i += 1) parts.push(keys[i] + ":" + shapeOf(value[keys[i]], depth + 1));
      return "{" + parts.join(", ") + "}";
    }
    return type;
  }

  function rememberShape(event) {
    var kind = String((event && event.kind) || (event && event.type) || "?");
    if (shapes[kind]) return;
    shapes[kind] = shapeOf(event, 0).slice(0, 1600);
  }

  function geometry() {
    var out = {};
    var composer = findComposer();
    var rail = findRail();
    var dock = composer && composer.closest ? composer.closest('[data-slot="composer-dock"]') : null;
    var barRect = bar.getBoundingClientRect();
    out.viewport = { w: window.innerWidth, h: window.innerHeight };
    out.bar = { x: Math.round(barRect.left), y: Math.round(barRect.top), w: Math.round(barRect.width) };
    if (composer) {
      var r = composer.getBoundingClientRect();
      out.composer = { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), width: Math.round(r.width) };
    }
    if (rail) {
      var rr = rail.getBoundingClientRect();
      out.rail = { top: Math.round(rr.top), bottom: Math.round(rr.bottom), left: Math.round(rr.left), width: Math.round(rr.width) };
    }
    if (dock) {
      var dr = dock.getBoundingClientRect();
      out.dock = { top: Math.round(dr.top), bottom: Math.round(dr.bottom) };
    }
    out.gap = state.gap ? { left: Math.round(state.gap.left), right: Math.round(state.gap.right) } : null;
    return out;
  }

  function diagnostics() {
    var stats = state.stats;
    return {
      url: location.href,
      threadId: state.threadId,
      frames: state.frames,
      events: stats ? stats.events : 0,
      kinds: stats ? stats.kinds : {},
      stats: stats,
      shapes: shapes,
      geometry: geometry(),
      lastError: state.lastError,
      workerPatched: !!(window.SharedWorker && window.SharedWorker.__capyPatched)
    };
  }

  function showPanel() {
    panelOpen = true;
    hideTip();
    panel.textContent = "";

    var text = document.createElement("p");
    var stats = state.stats;
    text.textContent =
      "数据直接来自客户端自己的 store worker（抓包），不需要 API Key。" +
      "本会话已收集 " +
      (stats ? stats.events : 0) +
      " 个事件；通道 ws=" +
      state.frames.ws +
      " http=" +
      state.frames.http +
      "。速度只按整段时间戳算——客户端不下发增量帧，做不了逐 token 实测。";

    var hint = document.createElement("p");
    hint.textContent = "如果条上没有数字或数字不对，点「复制诊断」把结果贴给我，我按真实字段调。";

    var row = document.createElement("div");
    row.className = "csb-row";

    var copy = document.createElement("button");
    copy.className = "csb-btn";
    copy.type = "button";
    copy.textContent = "复制诊断";
    copy.onclick = function () {
      var json = JSON.stringify(diagnostics(), null, 2);
      copyText(json);
      copy.textContent = "已复制";
      setTimeout(function () {
        copy.textContent = "复制诊断";
      }, 1500);
    };

    var reset = document.createElement("button");
    reset.className = "csb-btn";
    reset.type = "button";
    reset.textContent = "清空重算";
    reset.onclick = function () {
      jams = Object.create(null);
      jamOrder = [];
      state.stats = null;
      scheduleRecompute();
      hidePanel();
    };

    var close = document.createElement("button");
    close.className = "csb-btn";
    close.type = "button";
    close.setAttribute("data-primary", "1");
    close.textContent = "关闭";
    close.onclick = hidePanel;

    row.appendChild(copy);
    row.appendChild(reset);
    row.appendChild(close);
    panel.appendChild(text);
    panel.appendChild(hint);
    panel.appendChild(row);
    panel.setAttribute("data-open", "1");
    positionPopover(panel);
  }

  function copyText(json) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(json);
        return;
      }
    } catch (e) {}
    try {
      var area = document.createElement("textarea");
      area.value = json;
      area.style.position = "fixed";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    } catch (e2) {}
  }

  function positionPopover(el) {
    var rect = state.composerRect;
    if (!rect) return;
    var width = el === panel ? 360 : Math.min(340, rect.width);
    var centered = rect.left + (rect.width - width) / 2;
    var left = Math.min(Math.max(centered, 8), window.innerWidth - width - 8);
    el.style.left = left + "px";
    el.style.width = width + "px";
    var height = el.offsetHeight || 140;
    var top = bar.getBoundingClientRect().top - 6 - height;
    if (top < 8) top = 8;
    el.style.top = top + "px";
  }

  /* ---------- 定位 ---------- */

  function visibleComposer(nodes) {
    var best = null;
    var bestBottom = -Infinity;
    for (var i = 0; i < nodes.length; i += 1) {
      var r = nodes[i].getBoundingClientRect();
      if (r.width < 180 || r.height < 40 || r.bottom <= 0 || r.top >= window.innerHeight) continue;
      if (r.bottom > bestBottom) {
        bestBottom = r.bottom;
        best = nodes[i];
      }
    }
    return best;
  }

  function findComposer() {
    // 只认会话聊天区里的输入框：图片查看器、评论浮层里也有 composer，不该挂到它们上面
    var own = visibleComposer(document.querySelectorAll('[data-thread-chat] [data-slot="composer"]'));
    if (own) return own;
    if (document.querySelector("[data-thread-chat]")) return null;
    return findComposerFallback();
  }

  function findComposerFallback() {
    var areas = document.querySelectorAll('textarea, [contenteditable="true"]');
    for (var i = 0; i < areas.length; i += 1) {
      var area = areas[i];
      var ar = area.getBoundingClientRect();
      if (ar.width < 120 || ar.height < 16) continue;
      if (ar.bottom < 0 || ar.top > window.innerHeight) continue;
      var el = area;
      for (var d = 0; d < 6; d += 1) {
        if (!el.parentElement) break;
        el = el.parentElement;
        var er = el.getBoundingClientRect();
        if (er.width >= ar.width + 16 && el.querySelectorAll("button, [role=button]").length >= 2) return el;
      }
    }
    return null;
  }

  function findRail() {
    function pick(nodes) {
      for (var i = 0; i < nodes.length; i += 1) {
        var r = nodes[i].getBoundingClientRect();
        if (r.width >= 200 && r.height >= 10 && r.height <= 80 && r.bottom > 0 && r.top < window.innerHeight) {
          return nodes[i];
        }
      }
      return null;
    }
    var scoped = pick(document.querySelectorAll('[data-thread-chat] [data-slot="composer-rail"]'));
    if (scoped) return scoped;
    if (document.querySelector("[data-thread-chat]")) return null;
    return pick(document.querySelectorAll('[data-slot="composer-rail"]'));
  }

  function measureGap(dock, stripTop, stripBottom) {
    if (!dock) return null;
    var dockRect = dock.getBoundingClientRect();
    if (dockRect.width < 40) return null;

    var center = dockRect.left + dockRect.width / 2;
    var bandHeight = Math.max(1, stripBottom - stripTop);
    var left = -Infinity;
    var right = Infinity;
    var nodes = dock.querySelectorAll("*");

    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (el === host || host.contains(el)) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // 只要和这条带子有明显重叠就算进来（不再要求整块装进带子里，chip 的内边距经常超出去）
      var overlap = Math.min(r.bottom, stripBottom) - Math.max(r.top, stripTop);
      if (overlap < Math.min(r.height, bandHeight) * 0.5) continue;
      // 横跨整行的容器（spacer、rail 本身）不算边界
      if (r.width > dockRect.width * 0.6) continue;

      if (r.right <= center) {
        if (r.right > left) left = r.right;
      } else if (r.left >= center) {
        if (r.left < right) right = r.left;
      }
    }

    if (!isFinite(left) || !isFinite(right) || right - left < 40) return null;
    return { left: left + 10, right: right - 10, width: right - left - 20 };
  }

  var lastPath = "";
  var loopStarted = false;

  function mount() {
    if (!document.body) return;
    if (!host.isConnected) document.body.appendChild(host);
  }

  function layout() {
    mount();

    var path = location.pathname;
    if (path !== lastPath) {
      lastPath = path;
      var match = path.match(/\/thread\/([0-9A-Za-z_-]{10,40})/);
      state.threadId = match ? match[1] : null;
      state.gap = null;
      state.stats = state.threadId ? computeStats(state.threadId) : null;
      renderBar();
    }

    var composer = findComposer();
    if (!composer || document.hidden) {
      bar.setAttribute("hidden", "");
      hideTip();
      hidePanel();
      state.visible = false;
      return;
    }

    var rect = composer.getBoundingClientRect();
    var dock = composer.closest ? composer.closest('[data-slot="composer-dock"]') : null;
    var dockRect = dock ? dock.getBoundingClientRect() : rect;
    state.composerRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height, bottom: rect.bottom };
    state.visible = true;
    bar.removeAttribute("hidden");

    var rail = findRail();
    var bandTop = rect.bottom;
    var bandBottom = Math.max(dockRect.bottom, bandTop + BAR_HEIGHT + 2);
    var container = dock;
    var anchorCenter = rect.left + rect.width / 2;

    if (rail) {
      var railRect = rail.getBoundingClientRect();
      bandTop = railRect.top;
      bandBottom = railRect.bottom;
      container = rail;
      anchorCenter = railRect.left + railRect.width / 2;
    }

    var band = bandBottom - bandTop;
    var now = Date.now();
    if (state.gapContainer !== container || !state.gap || now - state.gapAt > 300) {
      state.gap = measureGap(container, bandTop, bandBottom);
      state.gapAt = now;
      state.gapContainer = container;
    }

    var available = state.gap ? state.gap.width : (rail ? Math.round(railRect.width) - 24 : rect.width);
    var signature = statsSignature();
    var needLevel = available !== state.available || signature !== state.signature;
    if (!needLevel && state.fit === false && state.level < 5) needLevel = true;
    if (needLevel) {
      state.available = available;
      state.signature = signature;
      state.fit = chooseLevel(available);
    }

    var contentWidth = bar.offsetWidth || 0;
    var targetCenter = anchorCenter;
    var inBand = false;

    if (state.gap && state.gap.width > 40) {
      if (contentWidth + 16 <= state.gap.width) {
        var half = contentWidth / 2;
        targetCenter = Math.min(Math.max(targetCenter, state.gap.left + half), state.gap.right - half);
        inBand = true;
      }
    } else if (band >= BAR_HEIGHT + 2) {
      inBand = true;
    }

    var top = null;
    if (inBand) {
      top = bandTop + Math.round((band - BAR_HEIGHT) / 2);
    } else {
      var below = Math.max(dockRect.bottom, bandBottom) + 4;
      if (below + BAR_HEIGHT <= window.innerHeight - 2) top = below;
    }
    if (top === null) {
      bar.setAttribute("hidden", "");
      hideTip();
      hidePanel();
      state.visible = false;
      return;
    }
    if (top < 0) top = 0;
    if (top + BAR_HEIGHT > window.innerHeight - 2) top = Math.max(2, window.innerHeight - BAR_HEIGHT - 2);
    bar.style.top = top + "px";

    var left = targetCenter - contentWidth / 2;
    var maxLeft = window.innerWidth - contentWidth - 8;
    if (left > maxLeft) left = maxLeft;
    if (left < 8) left = 8;
    bar.style.left = left + "px";

    if (tip.getAttribute("data-open") === "1") positionPopover(tip);
    if (panel.getAttribute("data-open") === "1") positionPopover(panel);
  }

  function start() {
    if (loopStarted) return;
    loopStarted = true;

    try {
      connect();
    } catch (e) {
      state.lastError = String((e && e.message) || e);
    }

    gear.addEventListener("click", function (event) {
      event.stopPropagation();
      if (panelOpen) hidePanel();
      else showPanel();
    });
    bar.addEventListener("mouseenter", showTip);
    bar.addEventListener("mouseleave", hideTip);

    // 兜底：即使某些帧没抓到，也每 2 秒按当前事件重算一次
    setInterval(function () {
      if (!state.threadId || document.hidden) return;
      try {
        state.stats = computeStats(state.threadId);
        renderBar();
        if (tip.getAttribute("data-open") === "1") renderTip();
      } catch (e) {}
    }, 2000);

    function frame() {
      try {
        layout();
      } catch (e) {
        /* 任何异常都不能打断跟随循环 */
      } finally {
        requestAnimationFrame(frame);
      }
    }
    requestAnimationFrame(frame);

    var match = location.pathname.match(/\/thread\/([0-9A-Za-z_-]{10,40})/);
    state.threadId = match ? match[1] : null;

    loadHistory(function () {
      state.stats = state.threadId ? computeStats(state.threadId) : null;
      renderBar();
    });

    state.stats = state.threadId ? computeStats(state.threadId) : null;
    renderBar();
  }

  window.__capyStatusbarDebug = function () {
    return {
      level: state.level,
      available: state.available,
      fit: state.fit,
      gap: state.gap,
      threadId: state.threadId,
      events: state.stats ? state.stats.events : 0,
      frames: state.frames
    };
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();
