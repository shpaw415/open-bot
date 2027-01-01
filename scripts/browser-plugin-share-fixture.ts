// Product shim and dashboard transport on both sides of a sandbox. The
// controller fixture drops the first response after successfully reading it.
import { pluginFrameBridge } from "../apps/control/src/plugin-frame-bridge"

export async function pluginShareFixture() {
  const transport = new Bun.Transpiler({ loader: "ts" }).transformSync(
    await Bun.file(
      `${import.meta.dir}/../apps/web/src/plugin-tab-stream.ts`,
    ).text(),
  )
  const host = `<title>Viewer host</title>
    <iframe sandbox="allow-scripts" allow="autoplay" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>
    <script type=module>
    ${transport}
    const frame = document.querySelector("iframe")
    const desktop = location.search === "?desktop"
    let desk
    window.statusText = "loading"
    function receive(e) {
      if (e.data.type === "ob-ready") {
        const caps = {source:"open-bot-shell",type:"ob-capabilities",capabilities:["desktop.share"]}
        if (desk) desk.postMessage(caps)
        else frame.contentWindow.postMessage(caps,"*")
      } else if (e.data.type === "desktop-share" && e.data.frame === "fixture") {
        window.statusText = "joining"
        window.stopViewer = openTabStream({frame:"fixture",plugin:"fixture",thread:"receipt-fixture",
          revision:"1",install:"1"},e.data.opts,e.ports[0],()=>true,()=>{window.closedViewer = true})
      }
    }
    window.onmessage = e => {
      if (e.source !== frame.contentWindow || e.origin !== "null") return
      if (e.data.statusText) window.statusText = e.data.statusText
      else if (desktop && e.data.type === "ob-desk-connect" && e.data.proof === "fixture") {
        desk = e.ports[0]
        desk.onmessage = receive
      } else if (!desktop) receive(e)
    }
    frame.src="/api/pages/_frame/fixture/" + (desktop ? "desktop" : "classic")
    </script>`
  function viewer(audio: boolean) {
    return `${pluginFrameBridge({ db: false, pluginId: "fixture", desktopProof: audio ? undefined : "fixture" })}
    <button style="position:absolute;inset:0">Measure sound</button>
    <script type=module>
    const report = statusText => parent.postMessage({statusText},"*")
    const audio = ${audio}
    try {
      // Attach with no click. Only the test analyser needs user activation.
      const stream = await openbot.desktop.share({source:"tab",audio,autoReconnect:true})
      if (!(stream instanceof MediaStream) || stream.getAudioTracks().length !== Number(audio))
        throw new Error("Unexpected media")
      report("live")
      const video = document.createElement("video")
      video.muted = true
      video.srcObject = stream
      await video.play()
      const canvas = document.createElement("canvas").getContext("2d")
      let sound = false, blue = false, green = false, meter, samples
      document.querySelector("button").onclick = async () => {
        const context = new AudioContext()
        await context.resume()
        const analyser = context.createAnalyser()
        context.createMediaStreamSource(stream).connect(analyser)
        samples = new Float32Array(analyser.fftSize)
        meter = analyser
      }
      setInterval(() => {
        canvas.drawImage(video,0,0,1,1)
        const [,g,b] = canvas.getImageData(0,0,1,1).data
        blue ||= b > g+25
        green ||= g > b+25
        if (meter) {
          meter.getFloatTimeDomainData(samples)
          sound ||= samples.some(n => Math.abs(n) > .001)
        }
        report(stream.active ? [sound,blue,green].join("/") : "ended")
      },125)
    } catch (error) { report(error.name + " " + error.message) }
    </script>`
  }
  return { host, classic: viewer(true), desktop: viewer(false) }
}
