export async function readBoundedJson(message, maxBytes, signal) {
  if (!message.body || Number(message.headers.get('Content-Length')) > maxBytes || signal?.aborted) return null;
  const reader = message.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) return null;
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > maxBytes) {
        cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    cancel();
    return null;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
