// Injected verbatim into the Classic and Desktop device shims. The enclosing
// script supplies say(), die() and the per-document request counter mid.
export const MEDIA_SHIM = `
var media = new Map();
var mediaPrefix = "m" + Math.random().toString(36).slice(2) + "-";
// Desktop already has its own attested port. In Classic bind the reply to
// this document, even when another page takes over the same iframe.
var mediaFrame = typeof deskPort === "undefined" && location.pathname?.split("/")[4]?.slice(0,20);
function stopPlayout(p) {
  if (!p.playout) return;
  p.playout.pause();
  p.playout.srcObject = null;
  p.playout = null;
}
// Chrome can receive RTP but feed Web Audio silence until a media element
// plays the remote track. Keep it muted and independent of any video preview.
async function startPlayout(p, track) {
  try {
    var audio = p.playout = new Audio();
    audio.muted = true;
    audio.srcObject = new MediaStream([track]);
    await audio.play();
  } catch(e) {
    // Browsers that can consume the track directly still get the stream.
    if (p.playout === audio) stopPlayout(p);
  }
}
function finishMedia(p, reason, release) {
  if (!media.delete(p.id)) return;
  if (p.timer) clearTimeout(p.timer);
  stopPlayout(p);
  if (p.beforeLoad) window.removeEventListener("load",p.beforeLoad);
  else if (release) say({type:"media-release",id:p.id});
  if (p.port) p.port.close();
  if (p.pc) p.pc.close();
  var remaining = Array.from(p.tracks.values());
  p.tracks.clear();
  for (var t of remaining) {
    t.stop();
    t.dispatchEvent(new Event("ended"));
  }
  if (!p.delivered) p.reject(new DOMException(reason || "capture ended", "NotAllowedError"));
}
function waitMedia(p, ms) {
  if (p.timer) clearTimeout(p.timer);
  p.timer = setTimeout(function() {
    if (!media.has(p.id)) return;
    var reason = "Device request expired. Ask for access again.";
    if (!p.ack) {
      reason = "media bridge unavailable — the dashboard tab may be stale; refresh the dashboard page";
      say({type:"media-blocked",error:reason});
    }
    finishMedia(p, reason, true);
  }, ms);
}
function ask(c, display) {
  if (!window.RTCPeerConnection || !window.parent || window.parent === window) return die();
  return new Promise(function(resolve, reject) {
    var id = mediaPrefix + (++mid);
    var p = {id:id,resolve:resolve,reject:reject,tracks:new Map()};
    media.set(id,p);
    var request = {type:"media-request",id:id,relay:2,display:display,
      audio:c.audio || false,video:display ? (c.video || true) : (c.video || false)};
    function sendRequest() {
      if (!media.has(id)) return;
      p.beforeLoad = null;
      waitMedia(p,12000);
      if (display || !mediaFrame || typeof MessageChannel === "undefined") return say(request);
      var channel = new MessageChannel();
      p.port = channel.port1;
      p.port.onmessage = function(event) {
        var d = event.data;
        if (d && d.source === "open-bot-shell" && d.id === id) {
          p.bound = true;
          receiveMedia(d);
        }
      };
      request.source = "open-bot-frame";
      request.frame = mediaFrame;
      try { parent.postMessage(request,"*",[channel.port2]); }
      catch(e) { finishMedia(p,"media bridge unavailable",false); }
    }
    // The dashboard retires the previous Classic document on iframe load.
    // Waiting for page resources must not consume the host's acknowledgement time.
    if (!display && mediaFrame && document.readyState !== "complete") {
      p.beforeLoad = sendRequest;
      p.timer = setTimeout(function(){ finishMedia(p,"App load timed out",false); },120000);
      window.addEventListener("load",sendRequest,{once:true});
    } else sendRequest();
  });
}
function gUM(c) {
  if (!c || (!c.audio && !c.video)) return die();
  return ask(c,false);
}
function gDM(c) {
  if (c && c.video === false) return Promise.reject(new TypeError("Screen capture requires video"));
  return ask(c || {},true);
}
function mirrorMedia(p) {
  (p.state || []).forEach(function(s,i) {
    var t = s.kind ? p.tracks.get(s.kind) : Array.from(p.tracks.values())[i];
    if (t) try { Object.defineProperty(t,"muted",{get:function(){return !!s.muted},configurable:true}); } catch(e) {}
  });
}
function stopMediaTrack(p,kind,remote) {
  var t = p.tracks.get(kind);
  if (!t) return;
  p.tracks.delete(kind);
  if (kind === "audio") stopPlayout(p);
  if (remote) { t.stop(); t.dispatchEvent(new Event("ended")); }
  if (!p.tracks.size) finishMedia(p,"capture ended",true);
  else if (!remote) say({type:"media-release",id:p.id,kind:kind});
}
async function acceptMedia(p, d) {
  try {
    var pc = p.pc = new RTCPeerConnection();
    function deliver() {
      if (!media.has(p.id) || p.delivered || !p.stream || pc.connectionState !== "connected") return;
      if (p.timer) clearTimeout(p.timer);
      p.delivered = true;
      if (p.tracks.has("audio")) startPlayout(p,p.tracks.get("audio"));
      p.resolve(p.stream);
    }
    pc.onconnectionstatechange = function() {
      if (["failed","disconnected","closed"].includes(pc.connectionState)) finishMedia(p,"connection lost",true);
      else deliver();
    };
    pc.ontrack = function(e) {
      var t = e.track;
      if (!media.has(p.id)) { t.stop(); return; }
      p.stream = e.streams[0] || p.stream || new MediaStream();
      if (!e.streams[0]) p.stream.addTrack(t);
      p.tracks.set(t.kind,t);
      var stop = t.stop.bind(t);
      t.stop = function() {
        stop();
        if (p.tracks.get(t.kind) === t) stopMediaTrack(p,t.kind,false);
      };
      t.addEventListener("ended",function(){stopMediaTrack(p,t.kind,false)});
      mirrorMedia(p);
      deliver();
    };
    await pc.setRemoteDescription({type:"offer",sdp:d.sdp});
    await pc.setLocalDescription(await pc.createAnswer());
    var done = false;
    function sendAnswer() {
      if (done || !media.has(p.id)) return;
      done = true;
      if (!pc.localDescription) return finishMedia(p,"no local description",true);
      var answer = {type:"media-answer",id:p.id,sdp:pc.localDescription.sdp};
      if (p.bound) p.port.postMessage(answer);
      else say(answer);
    }
    if (pc.iceGatheringState === "complete") sendAnswer();
    else {
      pc.addEventListener("icegatheringstatechange",function(){
        if (pc.iceGatheringState === "complete") sendAnswer();
      });
      setTimeout(sendAnswer,3000);
    }
  } catch(e) {
    finishMedia(p,"media bridge failed: " + (e.message || "answer failed"),true);
  }
}
function receiveMedia(d) {
  var p = media.get(d.id);
  if (!p) return;
  if (d.type === "media-denied") finishMedia(p,d.error || "user denied",false);
  if (d.type === "media-pending" && !p.pc) {
    p.ack = true;
    waitMedia(p,120000);
  }
  if (d.type === "media-offer" && !p.pc) {
    p.ack = true;
    waitMedia(p,15000);
    acceptMedia(p,d);
  }
  if (d.type === "media-track-state") { p.state = d.tracks; mirrorMedia(p); }
  if (d.type === "media-ended") {
    if (d.kind && p.delivered) stopMediaTrack(p,d.kind,true);
    else finishMedia(p,"capture ended",!!d.kind);
  }
}
if (window.addEventListener) window.addEventListener("pagehide",function(){
  for (var p of media.values()) finishMedia(p,"page closed",true);
});
`
