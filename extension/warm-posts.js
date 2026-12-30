// Round-12 document_start instant warm-up probe:
// Triggers live MT wake-up as soon as ANY http(s) page begins loading (instead of waiting 300-1500ms for document_idle),
// with zero DOM blocking, zero audio capture, and zero network requests.
if (!document.hidden && window === top) {
  chrome.runtime.sendMessage({ op: 'warmPage' }).catch(() => {});
}
