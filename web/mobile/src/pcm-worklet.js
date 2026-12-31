// Web Audio resamples and mixes the input to mono before it reaches this node.
class PcmProcessor extends AudioWorkletProcessor {
  buffer = new DataView(new ArrayBuffer(2048));
  count = 0;
  sum = 0;

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      const value = Math.min(1, Math.max(-1, sample));
      this.sum += value * value;
      this.buffer.setInt16(this.count * 2, value < 0 ? value * 32768 : value * 32767, true);
      if (++this.count === 1024) {
        const pcm = new Uint8Array(this.buffer.buffer);
        this.port.postMessage({ pcm, rms: Math.sqrt(this.sum / this.count) }, [pcm.buffer]);
        this.buffer = new DataView(new ArrayBuffer(2048));
        this.count = this.sum = 0;
      }
    }
    return true;
  }
}

registerProcessor("lenslink-pcm", PcmProcessor);
