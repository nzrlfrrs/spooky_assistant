const { execFile } = require('child_process');
const EventEmitter = require('events');

const POLL_MS = 15000;
const MIN_LISTEN_MS = 15000;
const MIN_COOLDOWN_MS = 15 * 60 * 1000;

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

class SpotifyWatcher extends EventEmitter {
  constructor() {
    super();
    this.timer = null;
    this.isPaused = false;
    this.isChecking = false;
    this.currentTrackKey = '';
    this.trackFirstSeenAt = 0;
    this.countedTrackKey = '';
    this.hasCommentedFirst = false;
    this.songsSinceComment = 0;
    this.nextTargetSongs = randomInt(5, 14);
    this.lastCommentAt = 0;
  }

  start() {
    if (this.timer || process.platform !== 'win32') return;
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  setPaused(paused) {
    this.isPaused = !!paused;
  }

  static fetchCurrentTrack() {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve(null);
      const cmd =
        "(Get-Process Spotify -ErrorAction SilentlyContinue | " +
        "Where-Object { $_.MainWindowTitle -like '*-*' } | " +
        "Select-Object -First 1 -ExpandProperty MainWindowTitle)";
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { windowsHide: true, timeout: 4000 },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const raw = String(stdout).trim();
          const idx = raw.indexOf(' - ');
          if (idx === -1) return resolve(null);
          const artist = raw.slice(0, idx).trim();
          const title = raw.slice(idx + 3).trim();
          if (!artist || !title || /advertisement/i.test(raw)) return resolve(null);
          resolve({ artist, title, key: `${artist} - ${title}` });
        }
      );
    });
  }

  async poll() {
    if (this.isPaused || this.isChecking) return;
    this.isChecking = true;
    try {
      const track = await SpotifyWatcher.fetchCurrentTrack();
      if (!track) {
        this.currentTrackKey = '';
        this.trackFirstSeenAt = 0;
        return;
      }

      const now = Date.now();
      if (track.key !== this.currentTrackKey) {
        this.currentTrackKey = track.key;
        this.trackFirstSeenAt = now;
        return;
      }

      if (this.countedTrackKey === track.key) return;
      if (now - this.trackFirstSeenAt < MIN_LISTEN_MS) return;

      this.countedTrackKey = track.key;

      if (!this.hasCommentedFirst) {
        this.hasCommentedFirst = true;
        this.lastCommentAt = now;
        this.songsSinceComment = 0;
        this.nextTargetSongs = randomInt(5, 14);
        this.emit('comment-trigger', track);
        return;
      }

      this.songsSinceComment += 1;
      const cooldownMet = now - this.lastCommentAt >= MIN_COOLDOWN_MS;
      if (this.songsSinceComment >= this.nextTargetSongs && cooldownMet) {
        this.songsSinceComment = 0;
        this.lastCommentAt = now;
        this.nextTargetSongs = randomInt(5, 14);
        this.emit('comment-trigger', track);
      }
    } catch {
    } finally {
      this.isChecking = false;
    }
  }
}

module.exports = SpotifyWatcher;
