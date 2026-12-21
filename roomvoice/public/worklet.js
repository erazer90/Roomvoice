// Nimmt Mikrofon-Samples ab, rechnet auf 48 kHz um und liefert 20-ms-Pakete PCM16.
const TARGET = 48000;
const FRAME = 960;

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET;
    this.t = 0;
    this.last = 0;
    this.out = new Int16Array(FRAME);
    this.n = 0;
    this.sq = 0;
  }

  emit(v) {
    const s = Math.max(-1, Math.min(1, v));
    this.sq += s * s;
    this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.n === FRAME) {
      const level = Math.sqrt(this.sq / FRAME);
      this.port.postMessage({ pcm: this.out.buffer, level }, [this.out.buffer]);
      this.out = new Int16Array(FRAME);
      this.n = 0;
      this.sq = 0;
    }
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const N = ch.length;
    if (this.ratio === 1) {
      for (let i = 0; i < N; i++) this.emit(ch[i]);
      return true;
    }
    // Lineare Interpolation, Position läuft blockübergreifend weiter.
    while (this.t < N - 1) {
      const i = Math.floor(this.t);
      const f = this.t - i;
      const a = i < 0 ? this.last : ch[i];
      const b = ch[i + 1];
      this.emit(a + (b - a) * f);
      this.t += this.ratio;
    }
    this.t -= N;
    this.last = ch[N - 1];
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
