// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * AudioWorklet: averages input down to 16 kHz mono (or passes it through when
 * the context already runs at 16 kHz), converts to Int16 and posts 20 ms
 * frames (320 samples) with their peak level. `flush` posts the partial
 * frame so nothing said right before release is lost.
 *
 * Ported from Minnow's src/voice/input.ts (same author).
 */

const FRAME = 320;

class WaywardPcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.target = options.processorOptions.targetRate;
    this.step = sampleRate / this.target;
    this.pos = 0;
    this.frame = new Int16Array(FRAME);
    this.fill = 0;
    this.peak = 0;
    this.acc = 0;
    this.count = 0;
    this.port.onmessage = (event) => {
      if (event.data === 'flush') {
        if (this.fill > 0) {
          const out = this.frame.slice(0, this.fill);
          this.port.postMessage({ pcm: out, peak: this.peak }, [out.buffer]);
          this.fill = 0;
          this.peak = 0;
        }
        this.port.postMessage({ flushed: true });
      }
    };
  }

  push(value) {
    const v = Math.max(-1, Math.min(1, value));
    const abs = v < 0 ? -v : v;
    if (abs > this.peak) this.peak = abs;
    this.frame[this.fill++] = v < 0 ? v * 32768 : v * 32767;
    if (this.fill === FRAME) {
      this.port.postMessage({ pcm: this.frame, peak: this.peak }, [this.frame.buffer]);
      this.frame = new Int16Array(FRAME);
      this.fill = 0;
      this.peak = 0;
    }
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const data = channels[0];
    if (this.step === 1) {
      for (let i = 0; i < data.length; i++) this.push(data[i]);
      return true;
    }
    for (let i = 0; i < data.length; i++) {
      this.acc += data[i];
      this.count += 1;
      this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        this.push(this.acc / this.count);
        this.acc = 0;
        this.count = 0;
      }
    }
    return true;
  }
}

registerProcessor('wayward-pcm-capture', WaywardPcmCapture);
