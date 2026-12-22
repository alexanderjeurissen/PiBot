const PHYSICAL_SYMBOLS: Readonly<Record<string, string>> = {
  "/": "Slash",
  ",": "Comma",
  ".": "Period",
};

function physicalCode(key: string): string | undefined {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return PHYSICAL_SYMBOLS[key];
}

/**
 * Whether a keydown is the shortcut letter or symbol `key` ("n", "/") in the user's own layout.
 * `KeyboardEvent.code` names the physical US-QWERTY position, so on Dvorak ⌘N fired on the key
 * labelled B. A layout without that ASCII character (Cyrillic, Greek, Hebrew) falls back to the
 * physical position, as macOS menus do, so those users keep the shortcut.
 */
export function isShortcutKey(event: Pick<KeyboardEvent, "key" | "code">, key: string): boolean {
  const wanted = key.toLowerCase();
  const typed = event.key.length === 1 ? event.key.toLowerCase() : "";
  if (/^[\x21-\x7e]$/.test(typed)) return typed === wanted;
  return event.code === physicalCode(wanted);
}
