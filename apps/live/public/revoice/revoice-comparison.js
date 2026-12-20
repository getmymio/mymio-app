const pending = new WeakMap();
const PREVIEW_LOAD_TIMEOUT = 15_000;

export function cancelMediaSwitch(player) {
  pending.get(player)?.abort();
}

export async function prepareMedia(player, path, at = player.currentTime) {
  cancelMediaSwitch(player);
  const controller = new AbortController();
  pending.set(player, controller);
  const same = player.getAttribute('src') === path;
  let timeout;
  try {
    if (!same || player.readyState < HTMLMediaElement.HAVE_METADATA) {
      const ready = await new Promise((resolve, reject) => {
        const options = {once: true, signal: controller.signal};
        controller.signal.addEventListener('abort', () => resolve(false), {once: true});
        player.addEventListener('loadedmetadata', () => resolve(true), options);
        player.addEventListener('error', () => reject(new Error('This version could not be loaded. Try selecting it again.')), options);
        timeout = setTimeout(() => reject(new Error('This preview is taking too long to load. Try selecting it again.')), PREVIEW_LOAD_TIMEOUT);
        if (player.preload === 'none') player.preload = 'metadata';
        if (!same) player.src = path;
        player.load();
      });
      if (!ready || controller.signal.aborted) return false;
    }
    if (Number.isFinite(at) && Number.isFinite(player.duration)) {
      player.currentTime = Math.max(0, Math.min(at, player.duration));
    }
    return true;
  } finally {
    clearTimeout(timeout);
    if (pending.get(player) === controller) pending.delete(player);
    controller.abort();
  }
}
