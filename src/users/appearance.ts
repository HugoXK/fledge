import type { Store } from '../db.js'

// #1238: theme and density are per-user preferences, so a signed-in person keeps
// them on every device instead of only in this browser's cookie.
//
// The schema half stays in `src/db.ts`: the two columns in the `users` table
// definition and in `migrateColumns()`'s additions list, plus the version bump.
// That file is at its recorded size ceiling (`scripts/lib/arch-grandfather.json`),
// so the row fields and the two writes live here rather than growing it: the
// conversion from "cookie only" to "stored, else cookie, else default" is one
// concept and it reads as one file.
export interface UserAppearance {
  /** NULL means "no stored choice", which is the cookie, then the default. */
  theme: string | null
  density: string | null
}

declare module '../db.js' {
  interface UserRow extends UserAppearance {}
}

/** A null clears the stored choice, so the cookie applies again on every device. */
export function setUserTheme(store: Store, id: string, theme: string | null): void {
  store.run('UPDATE users SET theme = ? WHERE id = ?', theme, id)
}

export function setUserDensity(store: Store, id: string, density: string | null): void {
  store.run('UPDATE users SET density = ? WHERE id = ?', density, id)
}
