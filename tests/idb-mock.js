// Minimal IndexedDB test double. Requests run in order and writes commit only if every request succeeds.
export function memoryIndexedDB() {
  const databases = new Map();
  let nextFailure;
  return {
    failNextWrite(error) { nextFailure = error; },
    open(name) {
      const request = {};
      queueMicrotask(() => {
        let stores = databases.get(name);
        const upgrade = !stores;
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }
        request.result = {
          close() {},
          createObjectStore(key) {
            stores.set(key, new Map());
            return { createIndex() {} };
          },
          transaction(keys, mode) {
            const working = new Map(keys.map(key => [key, new Map(stores.get(key))]));
            const queue = [];
            let stopped = false;
            function enqueue(operation) {
              const request = {};
              queue.push(() => {
                request.result = operation(request);
                request.onsuccess?.();
              });
              return request;
            }
            const transaction = {
              abort() {
                stopped = true;
                setImmediate(() => transaction.onabort?.());
              },
              objectStore(key) {
                const records = working.get(key);
                return {
                  put(record) {
                    return enqueue(() => {
                      if (nextFailure) {
                        const error = nextFailure;
                        nextFailure = undefined;
                        throw error;
                      }
                      records.set(record.id, structuredClone(record));
                      return record.id;
                    });
                  },
                  delete(id) { return enqueue(() => { records.delete(id); }); },
                  clear() { return enqueue(() => { records.clear(); }); },
                  get(id) { return enqueue(() => structuredClone(records.get(id))); },
                  getAll() { return enqueue(() => structuredClone([...records.values()])); },
                  index() {
                    return {
                      openKeyCursor(videoId) {
                        const ids = [...records.values()].filter(record => record.video?.id === videoId).map(record => record.id);
                        let current = 0;
                        return enqueue(request => {
                          const cursor = () => ids[current] === undefined ? null : {
                            primaryKey: ids[current],
                            continue() {
                              current += 1;
                              queue.push(() => { request.result = cursor(); request.onsuccess(); });
                            },
                          };
                          return cursor();
                        });
                      },
                    };
                  },
                };
              },
            };
            setImmediate(() => {
              try {
                while (!stopped && queue.length) queue.shift()();
                if (stopped) return;
                if (mode === "readwrite") for (const key of keys) stores.set(key, working.get(key));
                transaction.oncomplete();
              } catch (error) {
                transaction.error = error;
                transaction.abort();
              }
            });
            return transaction;
          },
        };
        if (upgrade) request.onupgradeneeded();
        request.onsuccess();
      });
      return request;
    },
  };
}
