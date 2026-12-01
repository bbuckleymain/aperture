import { html, Icon, bytes, rate, eta } from "../util.js";
import { useLive, toast } from "../store.js";
import { Button, Empty, IconButton } from "../components.js";
import * as bridge from "../bridge.js";
import { play as playSession } from "../session.js";

function statusLine(d) {
  const pct = d.total ? Math.floor((d.downloaded / d.total) * 100) : null;
  switch (d.status) {
    case "queued": return "Waiting for a free slot";
    case "downloading": return [pct != null ? `${pct}%` : bytes(d.downloaded), rate(d.speed), d.total ? eta(d.total - d.downloaded, d.speed) : ""].filter(Boolean).join(" · ");
    case "paused": return `Paused${pct != null ? ` at ${pct}%` : ""}`;
    case "done": return `Done · ${bytes(d.total ?? d.downloaded)}`;
    case "failed": return d.error || "Failed";
    case "canceled": return "Canceled";
  }
  return "";
}

function Row({ d }) {
  const act = (cmd, extra) => bridge.downloads.act(cmd, d.id, extra).catch((e) => toast(e.message, { kind: "error" }));
  const pct = d.total ? (d.downloaded / d.total) * 100 : 0;
  const m = d.meta || {};
  const play = () => {
    const url = bridge.sys.assetUrl(d.path);
    if (!url) return toast("Offline playback needs the app", { kind: "error" });
    playSession({
      type: m.type || "movie", id: m.id || d.id, videoId: m.videoId || m.id || d.id, name: m.name || d.title,
      poster: m.poster, season: m.season ?? null, episode: m.episode ?? null,
      stream: { url, localPath: d.path, title: "Downloaded file", addonName: "Offline" },
    });
  };
  const sub = m.season != null ? `S${m.season} E${m.episode}` : "";
  return html`<li class=${"dl dl-" + d.status}>
    <div class="dl-thumb">${m.poster ? html`<img src=${m.poster} alt="" loading="lazy" />` : html`<${Icon} name="film" />`}</div>
    <div class="dl-body">
      <div class="dl-title"><span title=${d.filename}>${d.title}</span>${sub ? html`<span class="muted"> · ${sub}</span>` : null}</div>
      <div class=${"dl-status" + (d.status === "failed" ? " error-text" : "")}>${statusLine(d)}</div>
      ${d.status !== "done" ? html`<div class="bar" role="progressbar" aria-label=${"Progress for " + d.title} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${Math.round(pct)}><span style=${{ width: pct + "%" }}></span></div>` : null}
    </div>
    <div class="dl-actions">
      ${d.status === "done" ? html`<${IconButton} icon="play" label="Play offline" onClick=${play} />${bridge.isAndroid ? null : html`<${IconButton} icon="folder" label="Show in folder" onClick=${() => bridge.sys.openPath(d.path.replace(/\/[^/]*$/, "")).catch((e) => toast(e.message, { kind: "error" }))} />`}` : null}
      ${d.status === "downloading" || d.status === "queued" ? html`<${IconButton} icon="pause" label="Pause" onClick=${() => act("pause")} />` : null}
      ${d.status === "paused" ? html`<${IconButton} icon="play" label="Resume" onClick=${() => act("resume")} />` : null}
      ${d.status === "failed" || d.status === "canceled" ? html`<${IconButton} icon="refresh" label="Retry" onClick=${() => act("resume")} />` : null}
      ${["downloading", "queued", "paused"].includes(d.status) ? html`<${IconButton} icon="x" label="Cancel" onClick=${() => act("cancel")} />` : null}
      <${IconButton} icon="trash" label=${d.status === "done" ? "Delete file" : "Remove from list"} onClick=${() => act("remove", { deleteFile: d.status === "done" })} />
    </div>
  </li>`;
}

export function Downloads() {
  const { downloads, downloadDir } = useLive();
  const active = downloads.filter((d) => d.status === "downloading");
  const speed = active.reduce((a, d) => a + d.speed, 0);
  const order = { downloading: 0, queued: 1, paused: 2, failed: 3, done: 4, canceled: 5 };
  const sorted = downloads.slice().sort((a, b) => order[a.status] - order[b.status] || b.added_at - a.added_at);
  const finished = downloads.some((d) => d.status === "done" || d.status === "canceled");

  return html`<div class="page">
    <div class="page-head">
      <h1>Downloads</h1>
      <span class="muted">${active.length ? `${active.length} active${speed ? " · " + rate(speed) : ""}` : downloads.length ? "Nothing active" : ""}</span>
      <span class="grow"></span>
      ${finished ? html`<${Button} onClick=${() => bridge.downloads.clearFinished()}>Clear finished</${Button}>` : null}
    </div>
    ${downloadDir ? html`<p class="folder-line"><${Icon} name="folder" size=${15} /> <code>${bridge.isAndroid ? "Inside the app" : downloadDir}</code> ${bridge.isAndroid ? null : html`<button class="link-btn" onClick=${() => bridge.sys.openPath(downloadDir).catch((e) => toast(e.message, { kind: "error" }))}>Open</button>`}</p>` : null}
    ${downloads.length === 0
      ? html`<${Empty} icon="download" title="No downloads yet"><p>Open any title, pick a stream and press the download button beside it. Files keep downloading while you browse, and resume if the app closes.</p></${Empty}>`
      : html`<ul class="dl-list">${sorted.map((d) => html`<${Row} key=${d.id} d=${d} />`)}</ul>`}
  </div>`;
}
