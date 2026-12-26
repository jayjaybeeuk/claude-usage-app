/** Node-style platform names, as reported by window.electronAPI.platform. */
export const PLATFORM = {
  mac: 'darwin',
  windows: 'win32',
  linux: 'linux',
} as const

export type TPlatform = (typeof PLATFORM)[keyof typeof PLATFORM]

// Keep THEME and BACKGROUND_HUE in sync with VALID_THEMES and
// VALID_BACKGROUND_HUES in src-tauri/src/commands.rs.
export const THEME = {
  purple: 'purple',
  lilac: 'lilac',
  orange: 'orange',
  green: 'green',
  metallic: 'metallic',
} as const

export type TTheme = (typeof THEME)[keyof typeof THEME]

export const BACKGROUND_HUE = {
  /** Follow the theme rather than overriding its background. */
  match: 'match',
  ...THEME,
} as const

export type TBackgroundHue = (typeof BACKGROUND_HUE)[keyof typeof BACKGROUND_HUE]

/** Markers the Rust commands put in their error strings (src-tauri/src/*.rs). */
export const ERROR_CODE = {
  sessionExpired: 'SessionExpired',
  unauthorized: 'Unauthorized',
  codexSessionExpired: 'CodexSessionExpired',
  missingCodexCredentials: 'Missing Codex',
  credentialStoreFailed: 'CredentialStoreFailed',
} as const

export type TErrorCode = (typeof ERROR_CODE)[keyof typeof ERROR_CODE]
