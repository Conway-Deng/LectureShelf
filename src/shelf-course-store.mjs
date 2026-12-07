// Separate versioned database: no migration or destructive reset of existing
// originals, version history, extraction records or local practice records.
export function createCourseStore() {
  let opening;
  function db() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const request = indexedDB.open('lectureshelf-course-ai', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'key' });
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('course_storage_blocked'));
      request.onsuccess = () => { const result = request.result; result.onversionchange = () => { result.close(); opening = null; }; resolve(result); };
    }).catch(error => { opening = null; throw error; });
    return opening;
  }
  async function transaction(mode, apply) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction('records', mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('course_storage_failed'));
      apply(tx.objectStore('records'), value => { result = value; });
    });
  }
  const key = (courseId,type,id) => JSON.stringify([courseId,type,id]);
  return {
    load(courseId) { return transaction('readonly', (store, done) => { const request = store.getAll(); request.onsuccess = () => done(request.result.filter(row => row.courseId === courseId)); }); },
    put(courseId,type,id,value) { return transaction('readwrite', store => { store.put({ key: key(courseId,type,id), courseId,type,id,value }); }); },
    putIfAbsent(courseId, type, id, value) {
      return transaction('readwrite', (store, done) => {
        const recordKey = key(courseId, type, id);
        const request = store.get(recordKey);
        request.onsuccess = () => {
          if (request.result) {
            done(request.result.value);
            return;
          }
          store.add({ key: recordKey, courseId, type, id, value });
          done(value);
        };
      });
    },
    remove(courseId,type,id) { return transaction('readwrite', store => { store.delete(key(courseId,type,id)); }); },
    deleteCourse(courseId) { return transaction('readwrite', store => { const cursor = store.openCursor(); cursor.onsuccess = () => { const row = cursor.result; if (!row) return; if (row.value.courseId === courseId) row.delete(); row.continue(); }; }); },
  };
}
