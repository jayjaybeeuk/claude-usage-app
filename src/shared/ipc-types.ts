import type { TBackgroundHue, TPlatform, TTheme } from './constants'

export interface Credentials {
  sessionKey: string | null
  organizationId: string | null
}

export interface SaveCredentialsPayload {
  sessionKey: string
  organizationId?: string
}

export interface WindowPosition {
  x: number
  y: number
}

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface OrganizationInfo {
  id: string
  name?: string | null
  ravenType?: string | null
}

export interface ValidationResult {
  success: boolean
  organizationId?: string
  error?: string
}

export interface DetectSessionResult {
  success: boolean
  sessionKey?: string
  error?: string
}

export interface TrayOrgUsage {
  name?: string | null
  session: number
  weekly: number
}

export interface TrayUsageStats {
  session: number
  weekly: number
  sonnet: number
  codexSession?: number
  codexWeekly?: number
  /** Additional Claude organizations beyond the primary one */
  orgs?: TrayOrgUsage[]
}

export interface UsageHistoryEntry {
  timestamp: number
  session: number
  weekly: number
  sonnet: number
  opus?: number
  cowork?: number
  oauthApps?: number
  codexSession?: number
  codexWeekly?: number
}

export interface UsageTimePeriod {
  utilization?: number
  resets_at?: string | null
}

export interface ExtraUsage {
  utilization?: number
  resets_at?: string | null
  /** As sent by the API; false when extra usage is switched off. */
  is_enabled?: boolean | null
  used_cents?: number
  limit_cents?: number
  balance_cents?: number
  /** ISO 4217 code for used_cents/limit_cents, when the API reports one. */
  currency?: string | null
  /** ISO 4217 code for balance_cents, when the API reports one. */
  balance_currency?: string | null
}

export interface UsageData {
  five_hour?: UsageTimePeriod
  seven_day?: UsageTimePeriod
  seven_day_sonnet?: UsageTimePeriod
  seven_day_opus?: UsageTimePeriod
  seven_day_cowork?: UsageTimePeriod
  seven_day_oauth_apps?: UsageTimePeriod
  extra_usage?: ExtraUsage
  [key: string]: UsageTimePeriod | ExtraUsage | undefined
}

export interface CachedUsageData {
  data: UsageData
  timestamp: number  // Unix ms — when live data was last fetched from the API
}

export interface CodexCredentials {
  accessToken: string | null
}

export interface SaveCodexCredentialsPayload {
  accessToken: string
  cookieName?: string
}

export interface DetectCodexResult {
  success: boolean
  accessToken?: string
  cookieName?: string
  error?: string
}

export interface CodexUsageData {
  five_hour?: UsageTimePeriod
  seven_day?: UsageTimePeriod
}

export interface CachedCodexUsageData {
  data: CodexUsageData
  timestamp: number
}

export interface ElectronAPI {
  getCredentials: () => Promise<Credentials>
  saveCredentials: (credentials: SaveCredentialsPayload) => Promise<boolean>
  deleteCredentials: () => Promise<boolean>
  validateSessionKey: (sessionKey: string) => Promise<ValidationResult>
  detectSessionKey: () => Promise<DetectSessionResult>
  minimizeWindow: () => void
  closeWindow: () => void
  resizeWindow: (height: number) => void
  getWindowPosition: () => Promise<WindowBounds | null>
  setWindowPosition: (position: WindowPosition) => Promise<boolean>
  onRefreshUsage: (callback: () => void) => void
  onSessionExpired: (callback: () => void) => void
  onWindowVisibility: (callback: (visible: boolean) => void) => void
  onDebugLog: (callback: (label: string, data: unknown) => void) => void
  fetchUsageData: () => Promise<UsageData>
  getCachedUsage: () => Promise<CachedUsageData | null>
  getOrganizations: () => Promise<OrganizationInfo[]>
  fetchUsageDataForOrg: (organizationId: string) => Promise<UsageData>
  openExternal: (url: string) => void
  updateTrayUsage: (stats: TrayUsageStats) => void
  /** Entries at or after sinceTimestamp (Unix ms), or all of them. */
  getUsageHistory: (sinceTimestamp?: number) => Promise<UsageHistoryEntry[]>
  saveUsageHistoryEntry: (entry: UsageHistoryEntry) => Promise<boolean>
  clearUsageHistory: () => Promise<boolean>
  getPlatform: () => Promise<string>
  getRefreshIntervalMinutes: () => Promise<number>
  setRefreshIntervalMinutes: (minutes: number) => Promise<number>
  // Auto-start settings
  isAutoStartSupported: () => Promise<boolean>
  getAutoStart: () => Promise<boolean>
  setAutoStart: (enabled: boolean) => Promise<boolean>
  // Theme settings
  getTheme: () => Promise<TTheme>
  setTheme: (theme: TTheme) => Promise<TTheme>
  getBackgroundHue: () => Promise<TBackgroundHue>
  setBackgroundHue: (backgroundHue: TBackgroundHue) => Promise<TBackgroundHue>
  platform: TPlatform
  // Codex
  getCodexCredentials: () => Promise<CodexCredentials>
  saveCodexCredentials: (credentials: SaveCodexCredentialsPayload) => Promise<boolean>
  deleteCodexCredentials: () => Promise<boolean>
  detectCodexToken: () => Promise<DetectCodexResult>
  fetchCodexUsageData: () => Promise<CodexUsageData>
  getCachedCodexUsage: () => Promise<CachedCodexUsageData | null>
  onCodexSessionExpired: (callback: () => void) => void
}
