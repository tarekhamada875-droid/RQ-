/**
 * Sound utility for UI feedback using Web Audio API (Programmatic Synthesis)
 * This avoids external file dependencies and CORS issues.
 */

class SoundManager {
  private context: AudioContext | null = null;

  constructor() {
    // Context is created lazily on first play to comply with browser policies
  }

  private initContext() {
    if (!this.context) {
      this.context = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    }
    if (this.context.state === 'suspended') {
      this.context.resume();
    }
  }

  private createOscillator(freq: number, type: OscillatorType, startTime: number, duration: number, volume: number = 0.5) {
    this.initContext();
    if (!this.context) return;

    const osc = this.context.createOscillator();
    const gain = this.context.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    
    // Snappy envelope for high performance
    gain.gain.setValueAtTime(0, startTime);
    gain.gain.linearRampToValueAtTime(volume, startTime + 0.002); // Faster attack
    gain.gain.linearRampToValueAtTime(volume * 0.5, startTime + duration * 0.5);
    gain.gain.linearRampToValueAtTime(0, startTime + duration);

    osc.connect(gain);
    gain.connect(this.context.destination);

    osc.start(startTime);
    osc.stop(startTime + duration);
  }

  /**
   * A warm kalimba pluck (the owner prototype's playWarmNote): triangle body
   * with a fast attack and exponential decay, plus an optional half-volume
   * sub-octave sine that gives the outer notes their warmth.
   */
  private createPluck(freq: number, startTime: number, duration: number, volume: number, includeSubOctave: boolean) {
    this.initContext();
    if (!this.context) return;

    const body = this.context.createOscillator();
    const bodyGain = this.context.createGain();
    body.type = 'triangle';
    body.frequency.setValueAtTime(freq, startTime);
    bodyGain.gain.setValueAtTime(0.0001, startTime);
    bodyGain.gain.linearRampToValueAtTime(volume, startTime + 0.01);
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    body.connect(bodyGain);
    bodyGain.connect(this.context.destination);
    body.start(startTime);
    body.stop(startTime + duration + 0.02);

    if (!includeSubOctave) return;

    const sub = this.context.createOscillator();
    const subGain = this.context.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(freq * 0.5, startTime);
    subGain.gain.setValueAtTime(0.0001, startTime);
    subGain.gain.linearRampToValueAtTime(volume * 0.55, startTime + 0.01);
    subGain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration * 0.85);
    sub.connect(subGain);
    subGain.connect(this.context.destination);
    sub.start(startTime);
    sub.stop(startTime + duration * 0.85 + 0.02);
  }

  play(name: 'checkIn' | 'checkOut' | 'error' | 'setting' | 'kalimba') {
    setTimeout(() => {
      try {
        this.initContext();
        if (!this.context) return;

        const now = this.context.currentTime;

        if (name === 'setting') {
          // Soft gentle chime
          this.createOscillator(523.25, 'sine', now, 0.15, 0.3); // C5
          this.createOscillator(659.25, 'sine', now + 0.08, 0.25, 0.3); // E5
          return;
        }

        if (name === 'kalimba') {
          // The owner's renewal prototype ("5 coins kalimba", ported
          // 2026-12-26): a bright kalimba pluck F5 → A5 → C6, identical on
          // every tap. Warm exponential-decay triangle bodies, the outer
          // notes carry a half-volume sub-octave sine for warmth.
          this.createPluck(698.46, now, 0.2, 0.25, true); // F5
          this.createPluck(880.0, now + 0.075, 0.22, 0.25, false); // A5
          this.createPluck(1046.5, now + 0.15, 0.36, 0.27, true); // C6
          return;
        }

        if (name === 'checkIn' || name === 'checkOut') {
          // The one you liked (Triple High Alert) - Sharp & Clear for street
          // Using precise scheduling to ensure zero lag
          this.createOscillator(880, 'square', now, 0.08, 0.7);
          this.createOscillator(880, 'square', now + 0.1, 0.08, 0.7);
          this.createOscillator(880, 'square', now + 0.2, 0.12, 0.7);
          return;
        }

        if (name === 'error') {
          this.createOscillator(220, 'sawtooth', now, 0.1, 0.6);
          this.createOscillator(233.08, 'sawtooth', now, 0.1, 0.6);
          this.createOscillator(110, 'sawtooth', now + 0.1, 0.3, 0.7);
          return;
        }
      } catch (e) {
        console.warn('Sound synthesis failed', e);
      }
    }, 0);
  }

  resume() {
    try {
      this.initContext();
    } catch {
      // Ignore
    }
  }
}

export const soundManager = new SoundManager();
