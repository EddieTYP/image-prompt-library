import { useEffect, useRef, useState } from 'react';

// Single keystrokes share a short pause. Pasting a phrase or clearing a
// search should never force the user to wait for the typing timer.
export function useDebouncedValue(value: string, delay = 85) {
  const [debounced, setDebounced] = useState(value);
  const previous = useRef(value);
  useEffect(() => {
    const before = previous.current;
    previous.current = value;
    if (value === debounced) return;
    if (!value || Math.abs(value.length - before.length) > 1) {
      setDebounced(value);
      return;
    }
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay, debounced]);
  return debounced;
}
