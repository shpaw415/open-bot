// Injected into the frame bridge. Only a private message port receives bytes.
// Keep decoding inside the authorized app, away from dashboard credentials.
export const TAB_STREAM_SHIM = `
async function shareDesktopTab(options) {
  await discovery;
  if (isEmbedded || hostSurface || !capabilities.has("desktop.share") ||
      typeof MediaSource === "undefined" || !HTMLVideoElement.prototype.captureStream)
    throw failure("unsupported", "Managed tab streaming requires a supported Chromium app frame");
  if (!options || options.source !== "tab" ||
      Object.keys(options).some(k => !["source","tabId","audio","autoReconnect"].includes(k)) ||
      (options.tabId !== undefined && (typeof options.tabId !== "string" || !/^[a-f0-9]{32}$/i.test(options.tabId))) ||
      (options.audio !== undefined && typeof options.audio !== "boolean") ||
      (options.autoReconnect !== undefined && typeof options.autoReconnect !== "boolean"))
    throw failure("invalid_request");
  const audio = options.audio === true;
  const mime = 'video/webm;codecs="vp8' + (audio ? ',opus' : '') + '"';
  if (!MediaSource.isTypeSupported(mime)) throw failure("unsupported");
  const request = {source:"tab", tabId:options.tabId, audio, autoReconnect:options.autoReconnect === true};
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel(), port = channel.port1;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    let output, buffer, stopped = false, sent = false, watchdog, check;
    function close(reason) {
      if (stopped) return;
      stopped = true;
      clearTimeout(watchdog);
      clearInterval(check);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("load", start);
      if (sent) port.postMessage("stop");
      else channel.port2.close();
      port.close();
      if (output) for (const track of output.getTracks()) track.stop();
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      reject(failure(typeof reason === "string" ? reason : "unavailable", "Managed tab share ended or unavailable"));
    }
    function wait(ms) {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => close("timeout"), ms);
    }
    function start() {
      if (stopped || sent || !buffer || document.readyState !== "complete") return;
      try {
        sendParent({source:"open-bot-frame", type:"desktop-share", frame:voiceFrame,
          opts:request}, [channel.port2]);
        sent = true;
        wait(18000);
      } catch (_) { close(); }
    }
    window.addEventListener("pagehide", close);
    window.addEventListener("load", start, {once:true});
    wait(30000);
    video.onerror = close;
    video.onended = close;
    video.onplaying = () => {
      if (stopped || output) return;
      try {
        output = video.captureStream();
        if (output.getVideoTracks().length !== 1 || output.getAudioTracks().length !== Number(audio))
          return close();
        const tracks = output.getTracks();
        check = setInterval(() => {
          if (tracks.every(t => t.readyState === "ended")) close();
        }, 200);
        resolve(output);
      } catch (_) { close(); }
    };
    source.addEventListener("sourceopen", () => {
      if (stopped || buffer) return;
      try {
        buffer = source.addSourceBuffer(mime);
        buffer.onerror = close;
        buffer.onupdateend = () => {
          if (stopped) return;
          try {
            // The recorder can start audio and video at different offsets.
            // MSE waits at zero forever when the first common range starts later.
            const ranges = video.buffered;
            if (ranges.length) {
              const last = ranges.length - 1;
              if (ranges.end(last) - video.currentTime > 4)
                video.currentTime = Math.max(ranges.start(last), ranges.end(last) - .5);
              else if (video.currentTime < ranges.start(last) &&
                  (video.readyState < 3 || ranges.end(last) - video.currentTime > 2))
                video.currentTime = ranges.start(last);
            }
            if (video.currentTime > 18 && buffer.buffered.length &&
                buffer.buffered.start(0) < video.currentTime - 15) {
              buffer.remove(0, video.currentTime - 8);
              return;
            }
            port.postMessage("ready");
          } catch (_) { close(); }
        };
        start();
      } catch (_) { close(); }
    });
    port.onmessage = event => {
      if (stopped) return;
      if (!(event.data instanceof ArrayBuffer)) return close(event.data);
      try {
        if (output) wait(10000);
        buffer.appendBuffer(event.data);
      } catch (_) { close(); }
    };
    video.src = url;
    video.play().catch(close);
  });
}
`
