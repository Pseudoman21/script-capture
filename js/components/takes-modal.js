import { bus } from '../store.js';

class TakesModal extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `
      <div id="review" class="modal" hidden>
        <div class="modal-card">
          <div class="modal-head">
            <h2>Takes</h2>
            <button id="reviewClose" class="btn btn-ghost">Close</button>
          </div>
          <video id="reviewVideo" controls playsinline></video>
          <div class="modal-actions">
            <button id="downloadBtn" class="btn btn-primary">Download</button>
            <button id="deleteBtn" class="btn btn-ghost">Delete take</button>
          </div>
          <p id="boostNote" class="hint" hidden></p>
          <ul id="takesList" class="takes"></ul>
          <p class="hint">Takes live in this tab only — download the ones you want before closing or reloading.</p>
        </div>
      </div>`;

    this.modal = this.querySelector('#review');
    this.reviewVideo = this.querySelector('#reviewVideo');
    this.takesList = this.querySelector('#takesList');
    this.downloadBtn = this.querySelector('#downloadBtn');
    this.boostNote = this.querySelector('#boostNote');
    this.takes = [];
    this.activeTake = null;

    this.querySelector('#reviewClose').addEventListener('click', () => this.close());
    this.modal.addEventListener('click', e => { if (e.target === this.modal) this.close(); });

    this.querySelector('#downloadBtn').addEventListener('click', () => this.download(this.activeTake));

    this.querySelector('#deleteBtn').addEventListener('click', () => {
      if (!this.activeTake) return;
      const i = this.takes.indexOf(this.activeTake);
      URL.revokeObjectURL(this.activeTake.url);
      this.takes.splice(i, 1);
      this.activeTake = this.takes[0] || null;
      bus.dispatchEvent(new CustomEvent('takes:updated', { detail: { count: this.takes.length } }));
      if (!this.activeTake) { this.close(); return; }
      this.select(this.activeTake);
    });

    bus.addEventListener('take:added', e => {
      this.takes.unshift(e.detail.take);
      bus.dispatchEvent(new CustomEvent('takes:updated', { detail: { count: this.takes.length } }));
      this.open(e.detail.take);
    });

    bus.addEventListener('take:changed', e => {
      const t = e.detail.take;
      if (!this.takes.includes(t)) return;
      if (t === this.activeTake && !this.modal.hidden) this.select(t);
      else this.renderList();
    });
  }

  // Phones: hand the file to the share sheet ("Save Video" / "Save to Files").
  // Chrome on iPhone ignores <a download> for in-memory videos, and Chrome on
  // Android often does too, so the share sheet is the reliable path there.
  // Desktop: a real link, attached to the page, clicked once (a detached link
  // is not always followed by Chrome).
  async download(take) {
    if (!take) return;
    const mobile = matchMedia('(pointer: coarse)').matches;
    if (mobile && take.blob && navigator.canShare) {
      const file = new File([take.blob], take.name, { type: take.blob.type });
      if (navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file] }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
    }
    const a = document.createElement('a');
    a.href = take.url;
    a.download = take.name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  select(t) {
    this.activeTake = t;
    if (this.reviewVideo.getAttribute('src') !== t.url) this.reviewVideo.src = t.url;
    this.downloadBtn.disabled = !!t.boosting;
    this.downloadBtn.textContent = t.boosting ? 'Boosting audio…' : 'Download';
    this.boostNote.hidden = !(t.boosting || t.boostFailed);
    this.boostNote.textContent = t.boosting
      ? 'Making the audio louder. This preview is the original; it updates when done.'
      : "Couldn't boost this take's audio, so it's saved at the original volume.";
    this.renderList();
  }

  renderList() {
    this.takesList.innerHTML = '';
    this.takes.forEach(t => {
      const li = document.createElement('li');
      li.className = this.activeTake && t.id === this.activeTake.id ? 'active' : '';
      const meta = t.boosting ? 'Boosting audio…' : `${(t.size / 1048576).toFixed(1)} MB`;
      li.innerHTML = `<span>${t.name}</span><span class="meta">${meta}</span>`;
      li.addEventListener('click', () => this.select(t));
      this.takesList.appendChild(li);
    });
  }

  open(take) {
    if (!take && !this.takes.length) return;
    this.select(take || this.activeTake || this.takes[0]);
    this.modal.hidden = false;
  }

  close() {
    this.modal.hidden = true;
    this.reviewVideo.pause();
    this.reviewVideo.removeAttribute('src');
  }
}
customElements.define('takes-modal', TakesModal);
