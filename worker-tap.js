/* Capy 状态条：注入到 store.worker 前面的抓包层。
 * install.py 会把这段代码拼在 store.worker-*.js 的最前面，另存为 assets/capy-store-tap.js，
 * 再把页面对 store.worker 的引用改到那份副本上（见 statusbar.js 里的 Worker 改写）。
 *
 * 流式响应（NDJSON / SSE）按行切，每行带上到达时间戳发出去 —— 逐 token 的时序就是在这一层
 * 拿到的，页面用它算实测的首 token 延迟和 decode 速度。
 */
(function () {
  "use strict";
  try {
    var cb = typeof BroadcastChannel === "function" ? new BroadcastChannel("capy-statusbar") : null;
    if (!cb) return;

    var sent = 0;

    function post(kind, text, at) {
      if (sent > 12000) return;
      sent += 1;
      try {
        cb.postMessage({ t: kind, d: text, at: at || Date.now() });
      } catch (e) {}
    }

    function interesting(text) {
      if (typeof text !== "string" || text.length < 20 || text.length > 800000) return false;
      return text.indexOf('"jamId"') >= 0 && (text.indexOf('"kind"') >= 0 || text.indexOf('"payload"') >= 0);
    }

    var BaseSocket = self.WebSocket;
    if (typeof BaseSocket === "function") {
      var Socket = function (url, protocols) {
        var ws = protocols === undefined ? new BaseSocket(url) : new BaseSocket(url, protocols);
        try {
          ws.addEventListener("message", function (event) {
            if (typeof event.data === "string" && interesting(event.data)) post("ws", event.data, Date.now());
          });
        } catch (e) {}
        return ws;
      };
      Socket.prototype = BaseSocket.prototype;
      Socket.CONNECTING = BaseSocket.CONNECTING;
      Socket.OPEN = BaseSocket.OPEN;
      Socket.CLOSING = BaseSocket.CLOSING;
      Socket.CLOSED = BaseSocket.CLOSED;
      self.WebSocket = Socket;
    }

    function isJsonish(type) {
      return type.indexOf("json") >= 0 || type.indexOf("event-stream") >= 0 || type.indexOf("text/plain") >= 0;
    }

    function tapBody(response) {
      var type = (response.headers.get("content-type") || "").toLowerCase();
      if (!isJsonish(type)) return;
      if (Number(response.headers.get("content-length") || 0) > 4000000) return;

      var clone;
      try {
        clone = response.clone();
      } catch (e) {
        return;
      }
      if (!clone.body || typeof clone.body.getReader !== "function") return;

      var reader;
      try {
        reader = clone.body.getReader();
      } catch (e) {
        return;
      }

      var streaming = type.indexOf("ndjson") >= 0 || type.indexOf("event-stream") >= 0;
      var decoder = new TextDecoder();
      var buffer = "";
      var whole = "";

      function emitLines(at) {
        var parts = buffer.split("\n");
        buffer = parts.pop();
        for (var i = 0; i < parts.length; i += 1) {
          var line = parts[i].trim();
          if (line.charAt(0) === "d" && line.slice(0, 5) === "data:") line = line.slice(5).trim();
          if (line.length > 20 && interesting(line)) post("line", line, at);
        }
      }

      function pump() {
        reader.read().then(function (result) {
          if (result.done) {
            if (buffer.trim() && interesting(buffer)) post(streaming ? "line" : "http", buffer, Date.now());
            buffer = "";
            if (!streaming && whole && interesting(whole)) post("http", whole, Date.now());
            whole = "";
            return;
          }
          var at = Date.now();
          var text = decoder.decode(result.value, { stream: true });
          if (streaming) {
            buffer += text;
            emitLines(at);
          } else {
            whole += text;
            if (whole.length > 3000000) whole = "";
          }
          pump();
        }).catch(function () {});
      }

      pump();
    }

    var baseFetch = self.fetch;
    if (typeof baseFetch === "function") {
      self.fetch = function () {
        var promise = baseFetch.apply(self, arguments);
        try {
          return promise.then(function (response) {
            try {
              tapBody(response);
            } catch (e) {}
            return response;
          });
        } catch (e) {
          return promise;
        }
      };
    }
  } catch (e) {}
})();
