// Install as a Spicetify extension. It is the only component that talks to
// Spotify; the local compatibility server only queues IDs and reads the cache.
(() => {
  const endpoint = 'http://127.0.0.1:8881/v1/queue/next';
  let busy = false;
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const r = await fetch(endpoint, { cache: 'no-store' });
      const job = await r.json();
      if (job && job.id && /^[A-Za-z0-9]{22}$/.test(job.id)) {
        const volume = Spicetify.Player.getVolume();
        await Spicetify.Player.playUri(`spotify:track:${job.id}`);
        Spicetify.Player.setVolume(0);
        await new Promise(resolve => setTimeout(resolve, 1200));
        Spicetify.Player.pause();
        Spicetify.Player.setVolume(volume);
      }
    } catch (_) {} finally { busy = false; }
  }
  setInterval(poll, 500);
})();
