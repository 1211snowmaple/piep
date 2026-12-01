import type { Event, EventCallback } from "@tauri-apps/api/event";

let nextId = 0;
const listeners = new Map<string, Map<number, EventCallback<unknown>>>();

export async function listenInPreview<T>(event: string, handler: EventCallback<T>) {
  const id = nextId++;
  let current = listeners.get(event);
  if (!current) {
    current = new Map();
    listeners.set(event, current);
  }
  const registered = current;
  registered.set(id, (value) => handler(value as Event<T>));
  return () => {
    registered.delete(id);
    if (!registered.size && listeners.get(event) === registered) listeners.delete(event);
  };
}

export function emitInPreview<T>(event: string, payload: T) {
  for (const id of listeners.get(event)?.keys() ?? []) {
    queueMicrotask(() => listeners.get(event)?.get(id)?.({ event, id, payload }));
  }
}
