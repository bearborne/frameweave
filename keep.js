// keep.js: keeps captures in this browser's own storage (IndexedDB) on this device,
// so they survive a reload or iPhone closing the app. Nothing is ever sent anywhere.
'use strict';
const Keep = (() => {
  let dbP = null;
  function db() {
    if (!dbP) {
      dbP = new Promise((resolve, reject) => {
        if (!('indexedDB' in self)) { reject(new Error('no storage')); return; }
        const req = indexedDB.open('frameweave', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('caps', { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      dbP.catch(() => { dbP = null; });
    }
    return dbP;
  }
  // Run one request in a transaction and wait until it is really written.
  async function run(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction('caps', mode);
      const req = fn(tx.objectStore('caps'));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('storage failed'));
    });
  }
  let asked = false;
  return {
    put(rec) {
      if (!asked && navigator.storage && navigator.storage.persist) {
        asked = true;
        navigator.storage.persist().catch(() => {}); // ask the browser not to clear this storage
      }
      return run('readwrite', (s) => s.put(rec));
    },
    del(id) { return run('readwrite', (s) => s.delete(id)); },
    all() { return run('readonly', (s) => s.getAll()); },
  };
})();
