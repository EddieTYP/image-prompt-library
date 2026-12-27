import { useLayoutEffect } from 'react';

let dirtyEditors = 0;

export function hasUnsavedChanges() {
  return dirtyEditors > 0;
}

// Keep inputs and local images in memory. Ask the browser to guard only a
// real navigation or reload, and only while there is something to lose.
export function useUnsavedChanges(dirty: boolean) {
  useLayoutEffect(() => {
    if (!dirty) return;
    dirtyEditors++;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      dirtyEditors--;
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty]);
}
