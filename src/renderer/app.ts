import './tauri-api' // installs window.electronAPI — must stay the first import
import '@fontsource/libre-baskerville/latin-400.css' // title bar
import './styles.css'
import {
  BACKGROUND_HUE,
  ERROR_CODE,
  PLATFORM,
  THEME,
  type TBackgroundHue,
  type TErrorCode,
  type TTheme,
} from '../shared/constants'
import { DEFAULT_REFRESH_MINUTES, MAX_REFRESH_MINUTES, MIN_REFRESH_MINUTES } from '../shared/refresh-interval'
import type {
  Credentials,
  UsageData,
  UsageTimePeriod,
  ExtraUsage,
  UsageHistoryEntry,
  CodexUsageData,
  OrganizationInfo,
} from '../shared/ipc-types'

// Application state
let credentials: Credentials | null = null
let updateInterval: ReturnType<typeof setInterval> | null = null
let latestUsageData: UsageData | null = null
let isExpanded = false
let isGraphVisible = false
let isPieVisible = false
let lastRefreshTime: number | null = null
let lastRecordedRefresh: number | null = null
let refreshIntervalMinutes = DEFAULT_REFRESH_MINUTES
let isSettingsOpen = false
let isOffline = false
let offlineRetryInterval: ReturnType<typeof setInterval> | null = null
const WIDGET_HEIGHT_COLLAPSED = 164 // 140 base + 24 status bar
const WIDGET_ROW_HEIGHT = 30
const GRAPH_HEIGHT = 170 // graph section height including padding
const PIE_HEIGHT = 162 // pie section height including padding — must match .pie-section CSS height
const SONNET_ROW_HEIGHT = 30 // sonnet row height
const EXTRA_ORG_SECTION_HEIGHT = 28 + 32 + 32 // divider + session row + weekly row
let lastNonSettingsHeight = WIDGET_HEIGHT_COLLAPSED
let lastAppliedHeight: number | null = null

// Additional Claude organizations (the session may access several orgs, e.g.
// an enterprise and a team org; the primary org uses the main section above)
let extraOrgs: Array<{ org: OrganizationInfo; data: UsageData }> = []

// Codex state
let codexHasData = false
let latestCodexData: CodexUsageData | null = null
let isCodexGraphVisible = false
let isCodexPieVisible = false
let codexLastRefreshTime: number | null = null
const CODEX_SECTION_BASE_HEIGHT = 28 + 32 + 32 // divider + 2 usage rows
const CODEX_LOGIN_HEIGHT = CODEX_SECTION_BASE_HEIGHT + 20
const CODEX_GRAPH_HEIGHT = 170
const CODEX_PIE_HEIGHT = 162
const CODEX_STATUS_HEIGHT = 34
const WIDGET_HEIGHT_BUFFER = 8

// Debug logging — only shows in DevTools (development mode).
// Regular users won't see verbose logs in production.
const DEBUG = new URLSearchParams(window.location.search).has('debug')
function debugLog(...args: unknown[]): void {
  if (DEBUG) console.log('[Debug]', ...args)
}

function hasErrorCode(error: unknown, ...codes: TErrorCode[]): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return codes.some((code) => message.includes(code))
}

// A login that validated but could not be stored needs its own message:
// retrying with a different key or token will not help.
function connectErrorMessage(error: unknown, fallback: string): string {
  return hasErrorCode(error, ERROR_CODE.credentialStoreFailed)
    ? "Couldn't save your login to the system keychain."
    : fallback
}

// Helper to safely get DOM elements with type assertion
function getElement<T extends Element = HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Element #${id} not found`)
  return el as unknown as T
}

// Helper to get CSS custom property values
function getCSSVariable(propertyName: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(propertyName).trim()
}

function getThemeColors(): Record<string, string> {
  return {
    claudePrimary: getCSSVariable('--claude-primary'),
    claudeSecondary: getCSSVariable('--claude-secondary'),
    claudeSecondaryLight: getCSSVariable('--claude-secondary-light'),
    codexPrimary: getCSSVariable('--codex-primary'),
    codexSecondary: getCSSVariable('--codex-secondary'),
    codexSecondaryLight: getCSSVariable('--codex-secondary-light'),
  }
}

// Helper to convert hex color to rgba with alpha
function hexToRgba(hex: string, alpha: number): string {
  // Remove the hash if it exists
  hex = hex.replace('#', '')
  
  // Parse RGB values
  const r = parseInt(hex.substr(0, 2), 16)
  const g = parseInt(hex.substr(2, 2), 16)
  const b = parseInt(hex.substr(4, 2), 16)
  
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

// DOM elements
const elements = {
  widgetContainer: getElement<HTMLDivElement>('widgetContainer'),
  titleBar: getElement<HTMLDivElement>('titleBar'),
  loadingContainer: getElement<HTMLDivElement>('loadingContainer'),
  loginContainer: getElement<HTMLDivElement>('loginContainer'),
  noUsageContainer: getElement<HTMLDivElement>('noUsageContainer'),
  mainContent: getElement<HTMLDivElement>('mainContent'),
  loginStep1: getElement<HTMLDivElement>('loginStep1'),
  loginStep2: getElement<HTMLDivElement>('loginStep2'),
  autoDetectBtn: getElement<HTMLButtonElement>('autoDetectBtn'),
  autoDetectError: getElement<HTMLParagraphElement>('autoDetectError'),
  openBrowserLink: getElement<HTMLAnchorElement>('openBrowserLink'),
  nextStepBtn: getElement<HTMLButtonElement>('nextStepBtn'),
  backStepBtn: getElement<HTMLButtonElement>('backStepBtn'),
  sessionKeyInput: getElement<HTMLInputElement>('sessionKeyInput'),
  connectBtn: getElement<HTMLButtonElement>('connectBtn'),
  sessionKeyError: getElement<HTMLParagraphElement>('sessionKeyError'),
  refreshBtn: getElement<HTMLButtonElement>('refreshBtn'),
  minimizeBtn: getElement<HTMLButtonElement>('minimizeBtn'),
  closeBtn: getElement<HTMLButtonElement>('closeBtn'),

  sessionPercentage: getElement<HTMLSpanElement>('sessionPercentage'),
  sessionProgress: getElement<HTMLDivElement>('sessionProgress'),
  sessionTimer: getElement<SVGCircleElement>('sessionTimer'),
  sessionTimeText: getElement<HTMLDivElement>('sessionTimeText'),
  sessionUsageRing: getElement<SVGCircleElement>('sessionUsageRing'),

  weeklyPercentage: getElement<HTMLSpanElement>('weeklyPercentage'),
  weeklyProgress: getElement<HTMLDivElement>('weeklyProgress'),
  weeklyTimer: getElement<SVGCircleElement>('weeklyTimer'),
  weeklyTimeText: getElement<HTMLDivElement>('weeklyTimeText'),
  weeklyUsageRing: getElement<SVGCircleElement>('weeklyUsageRing'),

  sonnetRow: getElement<HTMLDivElement>('sonnetRow'),
  sonnetPercentage: getElement<HTMLSpanElement>('sonnetPercentage'),
  sonnetProgress: getElement<HTMLDivElement>('sonnetProgress'),
  sonnetTimer: getElement<SVGCircleElement>('sonnetTimer'),
  sonnetTimeText: getElement<HTMLDivElement>('sonnetTimeText'),

  statusBar: getElement<HTMLDivElement>('statusBar'),
  statusText: getElement<HTMLSpanElement>('statusText'),
  graphToggleBtn: getElement<HTMLButtonElement>('graphToggleBtn'),
  graphSection: getElement<HTMLDivElement>('graphSection'),
  usageChart: getElement<HTMLCanvasElement>('usageChart'),

  pieToggleBtn: getElement<HTMLButtonElement>('pieToggleBtn'),
  pieSection: getElement<HTMLDivElement>('pieSection'),
  pieChart: getElement<HTMLCanvasElement>('pieChart'),
  extraUsageToggleBtn: getElement<HTMLButtonElement>('extraUsageToggleBtn'),

  expandSection: getElement<HTMLDivElement>('expandSection'),
  extraRows: getElement<HTMLDivElement>('extraRows'),
  extraOrgsSection: getElement<HTMLDivElement>('extraOrgsSection'),

  settingsBtn: getElement<HTMLButtonElement>('settingsBtn'),
  settingsOverlay: getElement<HTMLDivElement>('settingsOverlay'),
  settingsContent: getElement<HTMLDivElement>('settingsContent'),
  closeSettingsBtn: getElement<HTMLButtonElement>('closeSettingsBtn'),
  logoutBtn: getElement<HTMLButtonElement>('logoutBtn'),
  clearHistoryBtn: getElement<HTMLButtonElement>('clearHistoryBtn'),
  coffeeBtn: getElement<HTMLButtonElement>('coffeeBtn'),
  coffeeBtnAlt: getElement<HTMLButtonElement>('coffeeBtnAlt'),
  refreshIntervalSlider: getElement<HTMLInputElement>('refreshIntervalSlider'),
  refreshIntervalValue: getElement<HTMLSpanElement>('refreshIntervalValue'),
  autoStartSection: getElement<HTMLDivElement>('autoStartSection'),
  autoStartToggle: getElement<HTMLInputElement>('autoStartToggle'),
  themeDropdown: getElement<HTMLSelectElement>('themeDropdown'),
  backgroundHueDropdown: getElement<HTMLSelectElement>('backgroundHueDropdown'),

  // Codex
  codexSection: getElement<HTMLDivElement>('codexSection'),
  codexLoginContainer: getElement<HTMLDivElement>('codexLoginContainer'),
  codexContent: getElement<HTMLDivElement>('codexContent'),
  codexAutoDetectBtn: getElement<HTMLButtonElement>('codexAutoDetectBtn'),
  codexManualBtn: getElement<HTMLButtonElement>('codexManualBtn'),
  codexManualInput: getElement<HTMLDivElement>('codexManualInput'),
  codexTokenInput: getElement<HTMLInputElement>('codexTokenInput'),
  codexSaveBtn: getElement<HTMLButtonElement>('codexSaveBtn'),
  codexTokenError: getElement<HTMLParagraphElement>('codexTokenError'),
  codexBackBtn: getElement<HTMLButtonElement>('codexBackBtn'),
  codexLoginError: getElement<HTMLParagraphElement>('codexLoginError'),
  codexStatusText: getElement<HTMLSpanElement>('codexStatusText'),
  codexGraphToggleBtn: getElement<HTMLButtonElement>('codexGraphToggleBtn'),
  codexGraphSection: getElement<HTMLDivElement>('codexGraphSection'),
  codexUsageChart: getElement<HTMLCanvasElement>('codexUsageChart'),
  codexPieToggleBtn: getElement<HTMLButtonElement>('codexPieToggleBtn'),
  codexPieSection: getElement<HTMLDivElement>('codexPieSection'),
  codexPieChart: getElement<HTMLCanvasElement>('codexPieChart'),

  codexSessionProgress: getElement<HTMLDivElement>('codexSessionProgress'),
  codexSessionPercentage: getElement<HTMLSpanElement>('codexSessionPercentage'),
  codexSessionTimer: getElement<SVGCircleElement>('codexSessionTimer'),
  codexSessionTimeText: getElement<HTMLDivElement>('codexSessionTimeText'),
  codexSessionUsageRing: getElement<SVGCircleElement>('codexSessionUsageRing'),

  codexWeeklyProgress: getElement<HTMLDivElement>('codexWeeklyProgress'),
  codexWeeklyPercentage: getElement<HTMLSpanElement>('codexWeeklyPercentage'),
  codexWeeklyTimer: getElement<SVGCircleElement>('codexWeeklyTimer'),
  codexWeeklyTimeText: getElement<HTMLDivElement>('codexWeeklyTimeText'),
  codexWeeklyUsageRing: getElement<SVGCircleElement>('codexWeeklyUsageRing'),
}

// The CSP blocks inline styles in markup (style attributes, including ones set
// through innerHTML, and style elements); only styles set from script, as
// below, apply. So the markup carries data-* attributes instead.

/** Turn data-initially-hidden into a scripted display:none the UI code can toggle. */
function hideInitialElements(): void {
  document.querySelectorAll<HTMLElement>('[data-initially-hidden]').forEach((el) => {
    el.style.display = 'none'
    el.removeAttribute('data-initially-hidden')
  })
}
hideInitialElements()

/** Apply the data-width percentages of progress bars rendered via innerHTML. */
function applyProgressWidths(container: HTMLElement): void {
  container.querySelectorAll<HTMLElement>('.progress-fill[data-width]').forEach((el) => {
    el.style.width = `${el.dataset.width}%`
  })
}

function clampRefreshMinutes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_REFRESH_MINUTES
  return Math.min(MAX_REFRESH_MINUTES, Math.max(MIN_REFRESH_MINUTES, Math.round(value)))
}

function formatRefreshInterval(minutes: number): string {
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

function updateRefreshIntervalUI(minutes: number): void {
  elements.refreshIntervalSlider.value = String(minutes)
  elements.refreshIntervalValue.textContent = formatRefreshInterval(minutes)
}

/** Resize the native window, unless it already has this height. */
function applyWindowHeight(height: number): void {
  if (height === lastAppliedHeight) return
  lastAppliedHeight = height
  window.electronAPI.resizeWindow(height)
}

function resizeForSettings(): void {
  const contentHeight = Math.ceil(elements.settingsContent.getBoundingClientRect().height)
  const height = Math.max(WIDGET_HEIGHT_COLLAPSED, contentHeight + 140)
  applyWindowHeight(height)
}

async function loadRefreshInterval(): Promise<void> {
  try {
    const saved = await window.electronAPI.getRefreshIntervalMinutes()
    refreshIntervalMinutes = clampRefreshMinutes(saved)
  } catch (error) {
    console.warn('Failed to load refresh interval, using default:', error)
    refreshIntervalMinutes = DEFAULT_REFRESH_MINUTES
  }
  updateRefreshIntervalUI(refreshIntervalMinutes)
}

// One refresh cycle: fetch everything, then record history, update the tray and
// redraw the charts once, from the combined result.
async function refreshAllUsageData(): Promise<void> {
  const logFailure = (error: unknown): void => console.error('Refresh failed:', error)
  await Promise.all([
    fetchCodexUsageData().catch(logFailure),
    fetchUsageData().catch(logFailure),
  ])
  // Needs the primary org's result, to decide whether another org replaces it.
  await fetchExtraOrgsUsage()
  await recordUsageHistory()
  pushTrayUsage()
  renderVisibleCharts()
}

async function recordUsageHistory(): Promise<void> {
  // Only live data that has not been recorded yet: while offline the figures
  // are cached ones, and after a failed fetch they are the previous cycle's.
  if (!latestUsageData || isOffline || !lastRefreshTime || lastRefreshTime === lastRecordedRefresh) return
  // A dataless org reports no five_hour/seven_day periods at all —
  // recording it would fill the graph with meaningless zeros. Only keep
  // such an entry when it carries Codex values worth graphing.
  if (hasNoUsage(latestUsageData) && !latestCodexData) return

  lastRecordedRefresh = lastRefreshTime
  recentHistory = null
  try {
    await window.electronAPI.saveUsageHistoryEntry({
      timestamp: lastRefreshTime,
      session: latestUsageData.five_hour?.utilization || 0,
      weekly: latestUsageData.seven_day?.utilization || 0,
      sonnet: latestUsageData.seven_day_sonnet?.utilization || 0,
      opus: latestUsageData.seven_day_opus?.utilization,
      cowork: latestUsageData.seven_day_cowork?.utilization,
      oauthApps: latestUsageData.seven_day_oauth_apps?.utilization,
      codexSession: latestCodexData?.five_hour?.utilization,
      codexWeekly: latestCodexData?.seven_day?.utilization,
    })
  } catch (error) {
    console.error('Failed to save usage history:', error)
  }
}

// Push the tray stats built from the latest known data (primary org,
// additional orgs, and Codex when available).
function pushTrayUsage(): void {
  if (!latestUsageData) return
  window.electronAPI.updateTrayUsage({
    session: latestUsageData.five_hour?.utilization || 0,
    weekly: latestUsageData.seven_day?.utilization || 0,
    sonnet: latestUsageData.seven_day_sonnet?.utilization || 0,
    codexSession: latestCodexData?.five_hour?.utilization,
    codexWeekly: latestCodexData?.seven_day?.utilization,
    orgs: extraOrgs.map(({ org, data }) => ({
      name: org.name ?? null,
      session: data.five_hour?.utilization || 0,
      weekly: data.seven_day?.utilization || 0,
    })),
  })
}

// ─── Additional Claude organizations ─────────────────────────────────────────

async function fetchExtraOrgsUsage(allowPromotion = true): Promise<void> {
  try {
    if (!credentials?.sessionKey || !credentials.organizationId) {
      extraOrgs = []
      renderExtraOrgSections()
      return
    }

    const requestedAs = credentials
    const orgs = await window.electronAPI.getOrganizations()
    if (credentials !== requestedAs) return
    const primaryId = credentials.organizationId
    const others = orgs.filter((org) => org.id !== primaryId)

    // Label the primary section with its org name once we know there are
    // several orgs, so the sections are distinguishable.
    if (orgs.length > 1) {
      const primary = orgs.find((org) => org.id === primaryId)
      const subtitle = document.querySelector('.claude-divider .service-divider-subtitle')
      if (primary?.name && subtitle) {
        subtitle.textContent = primary.name
      }
    }

    const results = await Promise.all(
      others.map(async (org) => {
        try {
          const data = await window.electronAPI.fetchUsageDataForOrg(org.id)
          return { org, data }
        } catch (error) {
          debugLog('Secondary org usage fetch failed:', org.id, error)
          return null
        }
      }),
    )
    if (credentials !== requestedAs) return
    extraOrgs = results.filter((entry): entry is { org: OrganizationInfo; data: UsageData } => entry !== null)

    // A dataless primary org (e.g. an enterprise org that reports no
    // per-seat usage) leaves the widget on the "no usage yet" screen and
    // fills the history with zeros even though another org has real stats.
    // Promote the first org that reports usage and re-fetch as that org.
    if (allowPromotion && latestUsageData && hasNoUsage(latestUsageData)) {
      const candidate = extraOrgs.find(({ data }) => !hasNoUsage(data))
      const sessionKey = credentials?.sessionKey
      if (candidate && sessionKey) {
        debugLog('Primary org reports no usage data, promoting:', candidate.org.id)
        credentials = { sessionKey, organizationId: candidate.org.id }
        await window.electronAPI.saveCredentials({
          sessionKey,
          organizationId: candidate.org.id,
        })
        await fetchUsageData()
        await fetchExtraOrgsUsage(false)
        return
      }
    }

    renderExtraOrgSections()
    resizeWidget()
  } catch (error) {
    // Non-fatal: the primary section is unaffected by multi-org failures.
    debugLog('Failed to load additional organizations:', error)
  }
}

function extraOrgRowHTML(label: string, period: UsageTimePeriod | undefined, colorClass: string, totalMinutes: number): string {
  const utilization = Math.min(Math.max(period?.utilization ?? 0, 0), 100)
  const levelClass = utilization >= 90 ? ' danger' : utilization >= 75 ? ' warning' : ''
  return `
        <div class="usage-section">
            <span class="usage-label">${label}</span>
            <div class="progress-bar">
                <div class="progress-fill ${colorClass}${levelClass}" data-width="${utilization}"></div>
            </div>
            <span class="usage-percentage">${Math.round(utilization)}%</span>
            <div class="timer-container">
                <div class="timer-text" data-resets="${escapeAttr(period?.resets_at || '')}" data-total="${totalMinutes}">--:--</div>
                <svg class="mini-timer" width="24" height="24" viewBox="0 0 24 24">
                    <circle class="timer-bg" cx="12" cy="12" r="10" />
                    <circle class="timer-progress ${colorClass}" cx="12" cy="12" r="10"
                        stroke-dasharray="63" stroke-dashoffset="63" />
                </svg>
            </div>
        </div>`
}

function renderExtraOrgSections(): void {
  const container = elements.extraOrgsSection
  if (extraOrgs.length === 0) {
    container.innerHTML = ''
    return
  }

  container.innerHTML = extraOrgs
    .map(({ org, data }) => {
      const name = org.name || 'Claude Organization'
      return `
        <div class="service-divider claude-divider">
            <span class="service-divider-label">Claude</span>
            <span class="service-divider-subtitle">${escapeHtml(name)}</span>
        </div>
        ${extraOrgRowHTML('Current Session', data.five_hour, '', 5 * 60)}
        ${extraOrgRowHTML('Weekly Limit', data.seven_day, 'weekly', 7 * 24 * 60)}`
    })
    .join('')

  applyProgressWidths(container)
  refreshExtraOrgTimers()
}

function escapeHtml(text: string): string {
  const div = document.createElement('div')
  div.textContent = text
  return div.innerHTML
}

// escapeHtml does not escape quotes, so API-provided values placed inside
// HTML attributes (e.g. data-resets="...") need this instead.
function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function refreshExtraOrgTimers(): void {
  const timerTexts = elements.extraOrgsSection.querySelectorAll<HTMLDivElement>('.timer-text')
  const timerCircles = elements.extraOrgsSection.querySelectorAll<SVGCircleElement>('.timer-progress')
  timerTexts.forEach((textEl, i) => {
    const resetsAt = textEl.dataset.resets
    const totalMinutes = parseInt(textEl.dataset.total || '0')
    const circleEl = timerCircles[i]
    if (circleEl) {
      updateTimer(circleEl, textEl, resetsAt || null, totalMinutes)
    }
  })
}

async function setRefreshIntervalMinutes(minutes: number): Promise<void> {
  const clamped = clampRefreshMinutes(minutes)
  const stored = await window.electronAPI.setRefreshIntervalMinutes(clamped)
  refreshIntervalMinutes = clampRefreshMinutes(stored)
  updateRefreshIntervalUI(refreshIntervalMinutes)
  if (credentials?.sessionKey && credentials.organizationId) {
    startAutoUpdate()
  }
}

// Theme management
function applyTheme(theme: TTheme): void {
  document.documentElement.setAttribute('data-theme', theme)
  requestAnimationFrame(renderVisibleCharts)
}

function renderVisibleCharts(): void {
  if (latestUsageData) {
    if (isGraphVisible) void renderUsageChart()
    if (isPieVisible) renderPieChart()
  }

  if (latestCodexData) {
    if (isCodexGraphVisible) void renderCodexUsageChart()
    if (isCodexPieVisible) renderCodexPieChart()
  }
}

function applyBackgroundHue(backgroundHue: TBackgroundHue): void {
  if (backgroundHue === BACKGROUND_HUE.match) {
    document.documentElement.removeAttribute('data-background-hue')
    return
  }

  document.documentElement.setAttribute('data-background-hue', backgroundHue)
}

async function loadTheme(): Promise<void> {
  try {
    const savedTheme = await window.electronAPI.getTheme()
    const theme = savedTheme || THEME.purple
    elements.themeDropdown.value = theme
    applyTheme(theme)
  } catch (error) {
    console.warn('Failed to load theme, using purple as default:', error)
    applyTheme(THEME.purple)
  }
}

async function loadBackgroundHue(): Promise<void> {
  try {
    const savedBackgroundHue = await window.electronAPI.getBackgroundHue()
    const backgroundHue = savedBackgroundHue || BACKGROUND_HUE.match
    elements.backgroundHueDropdown.value = backgroundHue
    applyBackgroundHue(backgroundHue)
  } catch (error) {
    console.warn('Failed to load background hue, matching theme:', error)
    applyBackgroundHue(BACKGROUND_HUE.match)
  }
}

async function setTheme(theme: TTheme): Promise<void> {
  try {
    await window.electronAPI.setTheme(theme)
    applyTheme(theme)
  } catch (error) {
    console.error('Failed to save theme:', error)
  }
}

async function setBackgroundHue(backgroundHue: TBackgroundHue): Promise<void> {
  try {
    await window.electronAPI.setBackgroundHue(backgroundHue)
    applyBackgroundHue(backgroundHue)
    applyTheme(elements.themeDropdown.value as TTheme)
  } catch (error) {
    console.error('Failed to save background hue:', error)
  }
}

// Auto-start functionality
async function checkAutoStartSupport(): Promise<void> {
  try {
    const isSupported = await window.electronAPI.isAutoStartSupported()
    if (isSupported) {
      elements.autoStartSection.style.display = 'block'
      await loadAutoStartSetting()
    } else {
      elements.autoStartSection.style.display = 'none'
    }
  } catch (error) {
    debugLog('Failed to check auto-start support:', error)
    elements.autoStartSection.style.display = 'none'
  }
}

async function loadAutoStartSetting(): Promise<void> {
  try {
    const enabled = await window.electronAPI.getAutoStart()
    elements.autoStartToggle.checked = enabled
  } catch (error) {
    debugLog('Failed to load auto-start setting:', error)
    elements.autoStartToggle.checked = false
  }
}

async function setAutoStartEnabled(enabled: boolean): Promise<void> {
  try {
    const result = await window.electronAPI.setAutoStart(enabled)
    elements.autoStartToggle.checked = result
  } catch (error) {
    debugLog('Failed to set auto-start:', error)
    // Revert toggle state on error
    elements.autoStartToggle.checked = !enabled
  }
}

async function loadCredentials(): Promise<Credentials> {
  try {
    return await window.electronAPI.getCredentials()
  } catch (error) {
    // A failing settings store must not leave the app stuck on the
    // loading spinner — fall through to the login screen.
    console.error('Failed to load credentials:', error)
    return { sessionKey: null, organizationId: null }
  }
}

// Initialize
async function init(): Promise<void> {
  // Apply platform-specific CSS class to body
  const platform = window.electronAPI.platform
  if (platform === PLATFORM.mac) {
    document.body.classList.add('platform-darwin')
  } else if (platform === PLATFORM.windows) {
    document.body.classList.add('platform-win32')
  } else {
    document.body.classList.add('platform-linux')
  }

  setupEventListeners()
  const [savedCredentials] = await Promise.all([
    loadCredentials(),
    loadRefreshInterval(),
    loadTheme(),
    loadBackgroundHue(),
    checkAutoStartSupport(),
  ])
  credentials = savedCredentials

  if (credentials.sessionKey && credentials.organizationId) {
    showMainContent()
    await initCodexSection()
    await refreshAllUsageData()
    startAutoUpdate()
  } else {
    showLoginRequired()
  }
}

// Event Listeners
function setupEventListeners(): void {
  // Step 1: Login via BrowserWindow
  elements.autoDetectBtn.addEventListener('click', handleAutoDetect)

  // Step navigation
  elements.nextStepBtn.addEventListener('click', () => {
    elements.loginStep1.style.display = 'none'
    elements.loginStep2.style.display = 'block'
    elements.sessionKeyInput.focus()
  })

  elements.backStepBtn.addEventListener('click', () => {
    elements.loginStep2.style.display = 'none'
    elements.loginStep1.style.display = 'flex'
    elements.sessionKeyError.textContent = ''
  })

  // Open browser link in step 2
  elements.openBrowserLink.addEventListener('click', (e: Event) => {
    e.preventDefault()
    window.electronAPI.openExternal('https://claude.ai')
  })

  // Step 2: Manual sessionKey connect
  elements.connectBtn.addEventListener('click', handleConnect)
  elements.sessionKeyInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') handleConnect()
    elements.sessionKeyError.textContent = ''
  })

  elements.refreshBtn.addEventListener('click', async () => {
    debugLog('Refresh button clicked')
    elements.refreshBtn.classList.add('spinning')
    try {
      await refreshAllUsageData()
    } finally {
      elements.refreshBtn.classList.remove('spinning')
    }
  })

  elements.minimizeBtn.addEventListener('click', () => {
    window.electronAPI.minimizeWindow()
  })

  elements.closeBtn.addEventListener('click', () => {
    window.electronAPI.closeWindow()
  })

  // Graph toggle
  elements.graphToggleBtn.addEventListener('click', () => {
    isGraphVisible = !isGraphVisible
    elements.graphSection.style.display = isGraphVisible ? 'block' : 'none'
    elements.graphToggleBtn.classList.toggle('active', isGraphVisible)
    if (isGraphVisible) {
      renderUsageChart()
    }
    resizeWidget()
  })

  // Pie chart toggle
  elements.pieToggleBtn.addEventListener('click', () => {
    isPieVisible = !isPieVisible
    elements.pieSection.style.display = isPieVisible ? 'block' : 'none'
    elements.pieToggleBtn.classList.toggle('active', isPieVisible)
    if (isPieVisible) {
      renderPieChart()
    }
    resizeWidget()
  })

  // Extra usage toggle
  elements.extraUsageToggleBtn.addEventListener('click', () => {
    isExpanded = !isExpanded
    elements.extraUsageToggleBtn.classList.toggle('active', isExpanded)
    elements.expandSection.style.display = isExpanded ? 'block' : 'none'
    resizeWidget()
  })

  // Settings calls
  elements.settingsBtn.addEventListener('click', () => {
    elements.settingsOverlay.style.display = 'flex'
    isSettingsOpen = true
    requestAnimationFrame(() => resizeForSettings())
  })

  elements.closeSettingsBtn.addEventListener('click', () => {
    elements.settingsOverlay.style.display = 'none'
    isSettingsOpen = false
    applyWindowHeight(lastNonSettingsHeight)
  })

  elements.refreshIntervalSlider.addEventListener('input', (event: Event) => {
    const value = Number((event.target as HTMLInputElement).value)
    const clamped = clampRefreshMinutes(value)
    updateRefreshIntervalUI(clamped)
  })

  elements.refreshIntervalSlider.addEventListener('change', async (event: Event) => {
    const value = Number((event.target as HTMLInputElement).value)
    await setRefreshIntervalMinutes(value)
  })

  // Auto-start toggle
  elements.autoStartToggle.addEventListener('change', async (event: Event) => {
    const enabled = (event.target as HTMLInputElement).checked
    await setAutoStartEnabled(enabled)
  })

  // Theme dropdown
  elements.themeDropdown.addEventListener('change', async (event: Event) => {
    const theme = (event.target as HTMLSelectElement).value as TTheme
    await setTheme(theme)
  })

  elements.backgroundHueDropdown.addEventListener('change', async (event: Event) => {
    const backgroundHue = (event.target as HTMLSelectElement).value as TBackgroundHue
    await setBackgroundHue(backgroundHue)
  })

  elements.logoutBtn.addEventListener('click', async () => {
    await window.electronAPI.deleteCredentials()
    credentials = { sessionKey: null, organizationId: null }
    elements.settingsOverlay.style.display = 'none'
    isSettingsOpen = false
    showLoginRequired()
    applyWindowHeight(WIDGET_HEIGHT_COLLAPSED)
  })

  elements.clearHistoryBtn.addEventListener('click', async () => {
    await window.electronAPI.clearUsageHistory()
    recentHistory = null
    elements.clearHistoryBtn.textContent = 'Cleared!'
    setTimeout(() => {
      elements.clearHistoryBtn.textContent = 'Clear History'
    }, 1500)
    if (isGraphVisible) {
      renderUsageChart()
    }
    if (isCodexGraphVisible) {
      renderCodexUsageChart()
    }
  })

  elements.coffeeBtn.addEventListener('click', () => {
    const url = elements.coffeeBtn.dataset.donationUrl || 'https://github.com/sponsors/jayjaybeeuk'
    window.electronAPI.openExternal(url)
  })

  elements.coffeeBtnAlt.addEventListener('click', () => {
    const url = elements.coffeeBtnAlt.dataset.donationUrl || 'https://github.com/sponsors/jayjaybeeuk'
    window.electronAPI.openExternal(url)
  })

  // Listen for refresh requests from tray
  window.electronAPI.onRefreshUsage(async () => {
    await refreshAllUsageData()
  })

  // Listen for session expiration events (403 errors)
  window.electronAPI.onSessionExpired(() => {
    debugLog('Session expired event received')
    credentials = { sessionKey: null, organizationId: null }
    showLoginRequired()
  })

  // Hidden to the tray: nothing to animate until the window is shown again
  window.electronAPI.onWindowVisibility((visible) => {
    isWindowHidden = !visible
    if (visible) renderTick(true)
    syncTicker()
  })

  // Forward debug logs from main process to renderer DevTools console
  window.electronAPI.onDebugLog((label: string, data: unknown) => {
    console.log('[Debug]', label, data)
  })

  // Codex login flow
  elements.codexAutoDetectBtn.addEventListener('click', handleCodexAutoDetect)
  elements.codexManualBtn.addEventListener('click', () => {
    elements.codexManualInput.style.display = 'block'
    elements.codexAutoDetectBtn.style.display = 'none'
    elements.codexManualBtn.style.display = 'none'
    elements.codexTokenInput.focus()
  })
  elements.codexBackBtn.addEventListener('click', () => {
    elements.codexManualInput.style.display = 'none'
    elements.codexAutoDetectBtn.style.display = ''
    elements.codexManualBtn.style.display = ''
    elements.codexTokenError.textContent = ''
  })
  elements.codexSaveBtn.addEventListener('click', handleCodexManualToken)
  elements.codexTokenInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') handleCodexManualToken()
    elements.codexTokenError.textContent = ''
  })

  elements.codexGraphToggleBtn.addEventListener('click', () => {
    isCodexGraphVisible = !isCodexGraphVisible
    elements.codexGraphSection.style.display = isCodexGraphVisible ? 'block' : 'none'
    elements.codexGraphToggleBtn.classList.toggle('active', isCodexGraphVisible)
    if (isCodexGraphVisible) {
      renderCodexUsageChart()
    }
    resizeWidget()
  })

  elements.codexPieToggleBtn.addEventListener('click', () => {
    isCodexPieVisible = !isCodexPieVisible
    elements.codexPieSection.style.display = isCodexPieVisible ? 'block' : 'none'
    elements.codexPieToggleBtn.classList.toggle('active', isCodexPieVisible)
    if (isCodexPieVisible) {
      renderCodexPieChart()
    }
    resizeWidget()
  })

  window.electronAPI.onCodexSessionExpired(() => {
    debugLog('Codex session expired')
    latestCodexData = null
    codexHasData = false
    showCodexLogin()
    resizeWidget()
  })
}

// Handle manual sessionKey connect
async function handleConnect(): Promise<void> {
  const sessionKey = elements.sessionKeyInput.value.trim()
  if (!sessionKey) {
    elements.sessionKeyError.textContent = 'Please paste your session key'
    return
  }

  elements.connectBtn.disabled = true
  elements.connectBtn.textContent = '...'
  elements.sessionKeyError.textContent = ''

  try {
    const result = await window.electronAPI.validateSessionKey(sessionKey)
    if (result.success) {
      await window.electronAPI.saveCredentials({ sessionKey, organizationId: result.organizationId })
      credentials = { sessionKey, organizationId: result.organizationId ?? null }
      elements.sessionKeyInput.value = ''
      showMainContent()
      await initCodexSection()
      await refreshAllUsageData()
      startAutoUpdate()
    } else {
      elements.sessionKeyError.textContent = result.error || 'Invalid session key'
    }
  } catch (error) {
    elements.sessionKeyError.textContent = connectErrorMessage(error, 'Connection failed. Check your key.')
  } finally {
    elements.connectBtn.disabled = false
    elements.connectBtn.textContent = 'Connect'
  }
}

// Handle auto-detect from browser cookies
async function handleAutoDetect(): Promise<void> {
  elements.autoDetectBtn.disabled = true
  elements.autoDetectBtn.textContent = 'Waiting...'
  elements.autoDetectError.textContent = ''

  try {
    const result = await window.electronAPI.detectSessionKey()
    if (!result.success) {
      elements.autoDetectError.textContent = result.error || 'Login failed'
      return
    }

    // Got sessionKey from login, now validate it
    elements.autoDetectBtn.textContent = 'Validating...'
    const validation = await window.electronAPI.validateSessionKey(result.sessionKey!)

    if (validation.success) {
      await window.electronAPI.saveCredentials({
        sessionKey: result.sessionKey!,
        organizationId: validation.organizationId,
      })
      credentials = {
        sessionKey: result.sessionKey!,
        organizationId: validation.organizationId ?? null,
      }
      showMainContent()
      await initCodexSection()
      await refreshAllUsageData()
      startAutoUpdate()
    } else {
      elements.autoDetectError.textContent = 'Session invalid. Try again or use Manual →'
    }
  } catch (error) {
    elements.autoDetectError.textContent = connectErrorMessage(error, (error as Error).message || 'Login failed')
  } finally {
    elements.autoDetectBtn.disabled = false
    elements.autoDetectBtn.textContent = 'Log in'
  }
}

// Fetch usage data from Claude API
async function fetchUsageData(): Promise<void> {
  debugLog('fetchUsageData called')

  if (!credentials?.sessionKey || !credentials?.organizationId) {
    debugLog('Missing credentials, showing login')
    showLoginRequired()
    return
  }

  // Logging out or switching account replaces this object; a response that
  // arrives afterwards belongs to the old login and must be dropped.
  const requestedAs = credentials

  try {
    debugLog('Calling electronAPI.fetchUsageData...')
    const data = await window.electronAPI.fetchUsageData()
    if (credentials !== requestedAs) return
    debugLog('Received usage data:', data)
    // Going offline paused auto-refresh; resume it here too, since a manual or
    // tray refresh can get through before the offline retry does.
    if (isOffline) startAutoUpdate()
    isOffline = false
    stopOfflineRetry()
    updateUI(data)

    lastRefreshTime = Date.now()
    updateStatusText()
    setTicking({ status: true })
  } catch (error) {
    if (credentials !== requestedAs) return
    console.error('Error fetching usage data:', error)
    if (hasErrorCode(error, ERROR_CODE.sessionExpired, ERROR_CODE.unauthorized)) {
      credentials = { sessionKey: null, organizationId: null }
      showLoginRequired()
    } else {
      // Network or API error — try to show cached data
      const cached = await window.electronAPI.getCachedUsage()
      if (cached && credentials === requestedAs) {
        isOffline = true
        stopAutoUpdate()                            // pause normal refresh while offline
        updateUI(cached.data)
        lastRefreshTime = cached.timestamp          // use original fetch time, NOT Date.now()
        updateStatusText()
        setTicking({ status: true })
        startOfflineRetry()
      }
      // If no cache: remain on whatever screen was already shown (login or loading state)
    }
  }
}

// Check if there's no usage data
function hasNoUsage(data: UsageData): boolean {
  const sessionUtilization = data.five_hour?.utilization || 0
  const sessionResetsAt = data.five_hour?.resets_at
  const weeklyUtilization = data.seven_day?.utilization || 0
  const weeklyResetsAt = data.seven_day?.resets_at

  return sessionUtilization === 0 && !sessionResetsAt && weeklyUtilization === 0 && !weeklyResetsAt
}

// Update UI with usage data
// Extra row label mapping for API fields
interface ExtraRowConfig {
  label: string
  color: string
}

const EXTRA_ROW_CONFIG: Record<string, ExtraRowConfig> = {
  // seven_day_sonnet is shown as a dedicated row above, not in extras
  seven_day_opus: { label: 'Opus (7d)', color: 'opus' },
  seven_day_cowork: { label: 'Cowork (7d)', color: 'weekly' },
  seven_day_oauth_apps: { label: 'OAuth Apps (7d)', color: 'weekly' },
  extra_usage: { label: 'Extra Usage', color: 'extra' },
}

// Amounts are in GBP unless the API names a currency.
const DEFAULT_CURRENCY = 'GBP'

function formatMoney(cents: number, currency: string | null | undefined): string {
  const format = (code: string): string =>
    new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(cents / 100)
  try {
    return format(currency || DEFAULT_CURRENCY)
  } catch {
    return format(DEFAULT_CURRENCY) // malformed currency code
  }
}

function buildExtraRows(data: UsageData): number {
  elements.extraRows.innerHTML = ''
  let count = 0
  for (const [key, config] of Object.entries(EXTRA_ROW_CONFIG)) {
    const value = data[key] as (UsageTimePeriod & ExtraUsage) | undefined
    // extra_usage is valid with utilization OR balance_cents (prepaid only).
    // The API sends it with null fields when extra usage is switched off.
    const hasUtilization = value?.utilization != null && value.is_enabled !== false
    const hasBalance = key === 'extra_usage' && value && value.balance_cents != null
    if (!hasUtilization && !hasBalance) continue

    const utilization = value!.utilization || 0
    const resetsAt = value!.resets_at
    const colorClass = config.color

    let percentageHTML: string
    let timerHTML: string

    if (key === 'extra_usage') {
      const extraValue = value as ExtraUsage
      // Percentage area → spending amounts
      if (extraValue.used_cents != null && extraValue.limit_cents != null) {
        const usedAmount = formatMoney(extraValue.used_cents, extraValue.currency)
        const limitAmount = formatMoney(extraValue.limit_cents, extraValue.currency)
        percentageHTML = `<span class="usage-percentage extra-spending">${usedAmount}/${limitAmount}</span>`
      } else {
        percentageHTML = `<span class="usage-percentage">${Math.round(utilization)}%</span>`
      }
      // Timer area → prepaid balance
      if (extraValue.balance_cents != null) {
        const balanceAmount = formatMoney(extraValue.balance_cents, extraValue.balance_currency ?? extraValue.currency)
        timerHTML = `
                    <div class="timer-container">
                        <span class="timer-text extra-balance">Bal ${balanceAmount}</span>
                    </div>
                `
      } else {
        timerHTML = `<div class="timer-container"></div>`
      }
    } else {
      percentageHTML = `<span class="usage-percentage">${Math.round(utilization)}%</span>`
      const totalMinutes = key.includes('seven_day') ? 7 * 24 * 60 : 5 * 60
      timerHTML = `
                <div class="timer-container">
                    <div class="timer-text" data-resets="${escapeAttr(resetsAt || '')}" data-total="${totalMinutes}">--:--</div>
                    <svg class="mini-timer" width="24" height="24" viewBox="0 0 24 24">
                        <circle class="timer-bg" cx="12" cy="12" r="10" />
                        <circle class="timer-progress ${colorClass}" cx="12" cy="12" r="10"
                            stroke-dasharray="63" stroke-dashoffset="63" />
                    </svg>
                </div>
            `
    }

    const row = document.createElement('div')
    row.className = 'usage-section'
    row.innerHTML = `
            <span class="usage-label">${config.label}</span>
            <div class="progress-bar">
                <div class="progress-fill ${colorClass}" data-width="${Math.min(utilization, 100)}"></div>
            </div>
            ${percentageHTML}
            ${timerHTML}
        `
    applyProgressWidths(row)

    // Apply warning/danger classes
    const progressEl = row.querySelector('.progress-fill')
    if (progressEl) {
      if (utilization >= 90) progressEl.classList.add('danger')
      else if (utilization >= 75) progressEl.classList.add('warning')
    }

    elements.extraRows.appendChild(row)
    count++
  }

  // Hide toggle if no extra rows
  elements.extraUsageToggleBtn.style.display = count > 0 ? 'flex' : 'none'
  if (count === 0 && isExpanded) {
    isExpanded = false
    elements.extraUsageToggleBtn.classList.remove('active')
    elements.expandSection.style.display = 'none'
  }

  return count
}

function refreshExtraTimers(): void {
  const timerTexts = elements.extraRows.querySelectorAll<HTMLDivElement>('.timer-text')
  const timerCircles = elements.extraRows.querySelectorAll<SVGCircleElement>('.timer-progress')

  timerTexts.forEach((textEl, i) => {
    const resetsAt = textEl.dataset.resets
    const totalMinutes = parseInt(textEl.dataset.total || '0')
    const circleEl = timerCircles[i]
    if (resetsAt && circleEl) {
      updateTimer(circleEl, textEl, resetsAt, totalMinutes)
    }
  })
}

function resizeWidget(): void {
  if (elements.mainContent.style.display === 'none') {
    lastNonSettingsHeight = WIDGET_HEIGHT_COLLAPSED
    if (!isSettingsOpen) {
      applyWindowHeight(WIDGET_HEIGHT_COLLAPSED)
    }
    return
  }

  let height = WIDGET_HEIGHT_COLLAPSED

  // Add Sonnet row if visible
  const sonnetVisible = elements.sonnetRow.style.display !== 'none'
  if (sonnetVisible) {
    height += SONNET_ROW_HEIGHT
  }

  // Add graph if visible
  if (isGraphVisible) {
    height += GRAPH_HEIGHT
  }

  // Add pie chart if visible
  if (isPieVisible) {
    height += PIE_HEIGHT
  }

  // Add expanded extra rows
  const extraCount = elements.extraRows.children.length
  if (isExpanded && extraCount > 0) {
    height += 12 + extraCount * WIDGET_ROW_HEIGHT
  }

  // Add sections for additional Claude organizations
  height += extraOrgs.length * EXTRA_ORG_SECTION_HEIGHT

  // Codex section is always visible on the same page
  if (codexHasData) {
    height += CODEX_SECTION_BASE_HEIGHT + CODEX_STATUS_HEIGHT
    if (isCodexGraphVisible) {
      height += CODEX_GRAPH_HEIGHT
    }
    if (isCodexPieVisible) {
      height += CODEX_PIE_HEIGHT
    }
  } else {
    height += CODEX_LOGIN_HEIGHT
  }

  // Ensure window is never smaller than actual rendered content (and can still retract).
  const titleBarHeight = Math.ceil(elements.titleBar.getBoundingClientRect().height)
  const mainContentHeight = Math.ceil(elements.mainContent.scrollHeight)
  const measuredHeight = titleBarHeight + mainContentHeight + WIDGET_HEIGHT_BUFFER
  height = Math.max(height + WIDGET_HEIGHT_BUFFER, measuredHeight)

  lastNonSettingsHeight = height
  if (!isSettingsOpen) {
    applyWindowHeight(height)
  }
}

function updateUI(data: UsageData): void {
  latestUsageData = data

  if (hasNoUsage(data)) {
    showNoUsage()
    return
  }

  showMainContent()

  // Show/hide Weekly Sonnet row
  const sonnetData = data.seven_day_sonnet
  if (sonnetData && sonnetData.utilization !== undefined) {
    elements.sonnetRow.style.display = ''
    updateProgressBar(elements.sonnetProgress, elements.sonnetPercentage, sonnetData.utilization)
    updateTimer(elements.sonnetTimer, elements.sonnetTimeText, sonnetData.resets_at ?? null, 7 * 24 * 60)
  } else {
    elements.sonnetRow.style.display = 'none'
  }

  buildExtraRows(data)
  refreshTimers()
  if (isExpanded) refreshExtraTimers()
  resizeWidget()
  setTicking({ usage: true })
}

// Track if we've already triggered a refresh for expired timers
let sessionResetTriggered = false
let weeklyResetTriggered = false

function refreshTimers(): void {
  if (!latestUsageData) return

  // Session data
  const sessionUtilization = latestUsageData.five_hour?.utilization || 0
  const sessionResetsAt = latestUsageData.five_hour?.resets_at

  // Check if session timer has expired and we need to refresh
  if (sessionResetsAt) {
    const sessionDiff = new Date(sessionResetsAt).getTime() - Date.now()
    if (sessionDiff <= 0 && !sessionResetTriggered) {
      sessionResetTriggered = true
      debugLog('Session timer expired, triggering refresh...')
      // Wait a few seconds for the server to update, then refresh
      setTimeout(refreshAllUsageData, 3000)
    } else if (sessionDiff > 0) {
      sessionResetTriggered = false // Reset flag when timer is active again
    }
  }

  updateProgressBar(elements.sessionProgress, elements.sessionPercentage, sessionUtilization)
  updateUsageRing(elements.sessionUsageRing, sessionUtilization)

  updateTimer(elements.sessionTimer, elements.sessionTimeText, sessionResetsAt ?? null, 5 * 60) // 5 hours in minutes

  // Weekly data
  const weeklyUtilization = latestUsageData.seven_day?.utilization || 0
  const weeklyResetsAt = latestUsageData.seven_day?.resets_at

  // Check if weekly timer has expired and we need to refresh
  if (weeklyResetsAt) {
    const weeklyDiff = new Date(weeklyResetsAt).getTime() - Date.now()
    if (weeklyDiff <= 0 && !weeklyResetTriggered) {
      weeklyResetTriggered = true
      debugLog('Weekly timer expired, triggering refresh...')
      setTimeout(refreshAllUsageData, 3000)
    } else if (weeklyDiff > 0) {
      weeklyResetTriggered = false
    }
  }

  updateProgressBar(elements.weeklyProgress, elements.weeklyPercentage, weeklyUtilization)
  updateUsageRing(elements.weeklyUsageRing, weeklyUtilization)

  updateTimer(
    elements.weeklyTimer,
    elements.weeklyTimeText,
    weeklyResetsAt ?? null,
    7 * 24 * 60, // 7 days in minutes
  )
}

// ─── Ticker ──────────────────────────────────────────────────────────────────
// A single 1-second interval drives every countdown and "Refreshed X ago" text.
// It only runs while something needs it and the window is visible.

const STATUS_EVERY_TICKS = 30
const ticking = { usage: false, status: false, codex: false, codexStatus: false }
let ticker: ReturnType<typeof setInterval> | null = null
let tickCount = 0
let isWindowHidden = false
let hiddenResetTimeout: ReturnType<typeof setTimeout> | null = null

function renderTick(includeStatus: boolean): void {
  if (ticking.usage) {
    refreshTimers()
    refreshSonnetTimer()
    if (isExpanded) refreshExtraTimers()
    if (extraOrgs.length > 0) refreshExtraOrgTimers()
  }
  if (ticking.codex && latestCodexData) updateCodexUI(latestCodexData)
  if (!includeStatus) return
  if (ticking.status) updateStatusText()
  if (ticking.codexStatus) updateCodexStatusText()
}

function syncTicker(): void {
  const needed = !isWindowHidden && Object.values(ticking).some(Boolean)
  if (needed && !ticker) {
    ticker = setInterval(() => {
      tickCount += 1
      renderTick(tickCount % STATUS_EVERY_TICKS === 0)
    }, 1000)
  } else if (!needed && ticker) {
    clearInterval(ticker)
    ticker = null
  }
  scheduleHiddenReset()
}

// refreshTimers also refetches when a usage window resets. While hidden, wake
// up once for the next reset so the tray does not keep showing old figures.
function scheduleHiddenReset(): void {
  if (hiddenResetTimeout) clearTimeout(hiddenResetTimeout)
  hiddenResetTimeout = null
  if (!isWindowHidden || !ticking.usage || !latestUsageData) return

  const now = Date.now()
  const upcoming = [latestUsageData.five_hour, latestUsageData.seven_day]
    .map((period) => (period?.resets_at ? new Date(period.resets_at).getTime() : 0))
    .filter((time) => time > now)
  if (upcoming.length > 0) {
    hiddenResetTimeout = setTimeout(() => {
      refreshTimers()
      scheduleHiddenReset()
    }, Math.min(...upcoming) - now + 1000)
  }
}

function setTicking(changes: Partial<typeof ticking>): void {
  Object.assign(ticking, changes)
  syncTicker()
}

function refreshSonnetTimer(): void {
  if (!latestUsageData) return
  const sonnetData = latestUsageData.seven_day_sonnet
  if (!sonnetData || sonnetData.utilization === undefined) return
  if (elements.sonnetRow.style.display === 'none') return

  updateProgressBar(elements.sonnetProgress, elements.sonnetPercentage, sonnetData.utilization)
  updateTimer(elements.sonnetTimer, elements.sonnetTimeText, sonnetData.resets_at ?? null, 7 * 24 * 60)
}

// Update progress bar
function updateProgressBar(
  progressElement: HTMLDivElement,
  percentageElement: HTMLSpanElement,
  value: number,
): void {
  const percentage = Math.min(Math.max(value, 0), 100)

  progressElement.style.width = `${percentage}%`
  percentageElement.textContent = `${Math.round(percentage)}%`

  // Update color based on usage level
  progressElement.classList.remove('warning', 'danger')
  if (percentage >= 90) {
    progressElement.classList.add('danger')
  } else if (percentage >= 75) {
    progressElement.classList.add('warning')
  }
}

// Update circular timer
function updateTimer(
  timerElement: SVGCircleElement,
  textElement: HTMLElement,
  resetsAt: string | null | undefined,
  totalMinutes: number,
): void {
  if (!resetsAt) {
    textElement.textContent = '--:--'
    textElement.style.opacity = '0.5'
    textElement.title = 'Starts when a message is sent'
    timerElement.style.strokeDashoffset = '63'
    return
  }

  // Clear the greyed out styling and tooltip when timer is active
  textElement.style.opacity = '1'
  textElement.title = ''

  const resetDate = new Date(resetsAt)
  const now = new Date()
  const diff = resetDate.getTime() - now.getTime()

  if (diff <= 0) {
    textElement.textContent = 'Resetting...'
    timerElement.style.strokeDashoffset = '0'
    return
  }

  // Calculate remaining time
  const hours = Math.floor(diff / (1000 * 60 * 60))
  const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60))

  // Format time display
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    const remainingHours = hours % 24
    textElement.textContent = `${days}d ${remainingHours}h`
  } else if (hours > 0) {
    textElement.textContent = `${hours}h ${minutes}m`
  } else {
    textElement.textContent = `${minutes}m`
  }

  // Calculate progress (elapsed percentage)
  const totalMs = totalMinutes * 60 * 1000
  const elapsedMs = totalMs - diff
  const elapsedPercentage = (elapsedMs / totalMs) * 100

  // Update circle (63 is ~2*pi*10)
  const circumference = 63
  const offset = circumference - (elapsedPercentage / 100) * circumference
  timerElement.style.strokeDashoffset = String(offset)

  // Update color based on remaining time
  timerElement.classList.remove('warning', 'danger')
  if (elapsedPercentage >= 90) {
    timerElement.classList.add('danger')
  } else if (elapsedPercentage >= 75) {
    timerElement.classList.add('warning')
  }
}

// Update inner usage ring (shows percentage utilization)
function updateUsageRing(ringElement: SVGCircleElement, utilization: number): void {
  const percentage = Math.min(Math.max(utilization, 0), 100)
  const circumference = 2 * Math.PI * 6 // r=6, so ~37.7
  const offset = circumference - (percentage / 100) * circumference
  ringElement.style.strokeDashoffset = String(offset)
}

// UI State Management
function showLoginRequired(): void {
  extraOrgs = []
  // Drop stale usage state so the countdown cannot keep re-rendering it
  // (or schedule expired-window refetches) after logout.
  latestUsageData = null
  sessionResetTriggered = false
  weeklyResetTriggered = false
  elements.extraOrgsSection.innerHTML = ''
  elements.loadingContainer.style.display = 'none'
  elements.loginContainer.style.display = 'flex'
  elements.noUsageContainer.style.display = 'none'
  elements.mainContent.style.display = 'none'
  // Reset to step 1
  elements.loginStep1.style.display = 'flex'
  elements.loginStep2.style.display = 'none'
  elements.sessionKeyError.textContent = ''
  elements.sessionKeyInput.value = ''
  stopAutoUpdate()
  stopOfflineRetry()
  setTicking({ usage: false, status: false, codex: false, codexStatus: false })
}

function showNoUsage(): void {
  elements.loadingContainer.style.display = 'none'
  elements.loginContainer.style.display = 'none'
  elements.noUsageContainer.style.display = 'flex'
  elements.mainContent.style.display = 'none'
}

function showMainContent(): void {
  elements.loadingContainer.style.display = 'none'
  elements.loginContainer.style.display = 'none'
  elements.noUsageContainer.style.display = 'none'
  elements.mainContent.style.display = 'block'
}

// Auto-update management
function startAutoUpdate(): void {
  stopAutoUpdate()
  // The user may have logged out during the refresh that precedes this.
  if (!credentials?.sessionKey) return
  updateInterval = setInterval(() => {
    refreshAllUsageData()
  }, refreshIntervalMinutes * 60 * 1000)
}

function stopAutoUpdate(): void {
  if (updateInterval) {
    clearInterval(updateInterval)
    updateInterval = null
  }
}

function startOfflineRetry(): void {
  stopOfflineRetry()
  offlineRetryInterval = setInterval(async () => {
    const requestedAs = credentials
    try {
      const data = await window.electronAPI.fetchUsageData()
      if (credentials !== requestedAs) return
      // Success — back online
      isOffline = false
      stopOfflineRetry()
      updateUI(data)
      lastRefreshTime = Date.now()
      updateStatusText()
      setTicking({ status: true })
      startAutoUpdate()
    } catch {
      // Still offline — the status text keeps ticking
    }
  }, refreshIntervalMinutes * 60 * 1000)
}

function stopOfflineRetry(): void {
  if (offlineRetryInterval) {
    clearInterval(offlineRetryInterval)
    offlineRetryInterval = null
  }
}

// Status bar "Refreshed X minutes ago" logic
function updateStatusText(): void {
  if (!lastRefreshTime) {
    elements.statusText.textContent = isOffline ? 'Offline · No data' : 'Refreshed just now'
    return
  }
  const elapsed = Date.now() - lastRefreshTime
  const minutes = Math.floor(elapsed / 60000)
  let timeStr: string
  if (minutes < 1) {
    timeStr = 'just now'
  } else if (minutes === 1) {
    timeStr = '1 minute ago'
  } else {
    timeStr = `${minutes} minutes ago`
  }

  if (isOffline) {
    elements.statusText.textContent = `Offline · Last updated ${timeStr}`
  } else {
    elements.statusText.textContent = minutes < 1 ? 'Refreshed just now' : `Refreshed ${timeStr}`
  }
}

function updateCodexStatusText(): void {
  if (!codexLastRefreshTime) {
    elements.codexStatusText.textContent = 'Refreshed just now'
    return
  }
  const elapsed = Date.now() - codexLastRefreshTime
  const minutes = Math.floor(elapsed / 60000)
  if (minutes < 1) {
    elements.codexStatusText.textContent = 'Refreshed just now'
  } else if (minutes === 1) {
    elements.codexStatusText.textContent = 'Refreshed 1 minute ago'
  } else {
    elements.codexStatusText.textContent = `Refreshed ${minutes} minutes ago`
  }
}

// ─── Codex Functions ──────────────────────────────────────────────────────────

async function initCodexSection(): Promise<void> {
  const creds = await window.electronAPI.getCodexCredentials()
  if (creds.accessToken) {
    // Reserve Codex space immediately to avoid visible layout jump while data loads.
    showCodexContent()
    updateCodexUI(latestCodexData ?? {})
    elements.codexStatusText.textContent = 'Refreshing...'
    resizeWidget()
  } else {
    showCodexLogin()
    resizeWidget()
  }
}

function showCodexLogin(): void {
  codexHasData = false
  elements.codexLoginContainer.style.display = 'block'
  elements.codexContent.style.display = 'none'
  elements.codexManualInput.style.display = 'none'
  elements.codexAutoDetectBtn.style.display = ''
  elements.codexManualBtn.style.display = ''
  elements.codexLoginError.textContent = ''
  isCodexGraphVisible = false
  isCodexPieVisible = false
  elements.codexGraphSection.style.display = 'none'
  elements.codexPieSection.style.display = 'none'
  elements.codexGraphToggleBtn.classList.remove('active')
  elements.codexPieToggleBtn.classList.remove('active')
  setTicking({ codex: false, codexStatus: false })
  elements.codexStatusText.textContent = 'Connect Codex to load usage'
}

function showCodexContent(): void {
  elements.codexLoginContainer.style.display = 'none'
  elements.codexContent.style.display = 'block'
  codexHasData = true
}

async function fetchCodexUsageData(): Promise<void> {
  try {
    const data = await window.electronAPI.fetchCodexUsageData()
    if (!credentials?.sessionKey) return // logged out meanwhile
    latestCodexData = data
    showCodexContent()
    updateCodexUI(data)
    codexLastRefreshTime = Date.now()
    updateCodexStatusText()
    setTicking({ codex: true, codexStatus: true })

    resizeWidget()
  } catch (error) {
    if (!credentials?.sessionKey) return
    if (hasErrorCode(error, ERROR_CODE.codexSessionExpired, ERROR_CODE.missingCodexCredentials)) {
      codexHasData = false
      showCodexLogin()
    } else {
      // Try cached
      const cached = await window.electronAPI.getCachedCodexUsage()
      if (!credentials?.sessionKey) return
      if (cached) {
        latestCodexData = cached.data
        showCodexContent()
        updateCodexUI(cached.data)
        codexLastRefreshTime = cached.timestamp
        updateCodexStatusText()
        setTicking({ codex: true, codexStatus: true })
        resizeWidget()
      } else {
        codexHasData = false
        showCodexLogin()
        elements.codexLoginError.textContent = 'Failed to fetch. Try reconnecting.'
      }
    }
  }
}

function updateCodexUI(data: CodexUsageData): void {
  const sessionUtil = data.five_hour?.utilization ?? 0
  const weeklyUtil = data.seven_day?.utilization ?? 0

  updateProgressBar(elements.codexSessionProgress, elements.codexSessionPercentage, sessionUtil)
  updateUsageRing(elements.codexSessionUsageRing, sessionUtil)
  updateTimer(elements.codexSessionTimer, elements.codexSessionTimeText, data.five_hour?.resets_at ?? null, 5 * 60)

  updateProgressBar(elements.codexWeeklyProgress, elements.codexWeeklyPercentage, weeklyUtil)
  updateUsageRing(elements.codexWeeklyUsageRing, weeklyUtil)
  updateTimer(elements.codexWeeklyTimer, elements.codexWeeklyTimeText, data.seven_day?.resets_at ?? null, 7 * 24 * 60)
}

async function handleCodexAutoDetect(): Promise<void> {
  elements.codexAutoDetectBtn.disabled = true
  elements.codexAutoDetectBtn.textContent = 'Detecting...'
  elements.codexLoginError.textContent = ''

  try {
    const result = await window.electronAPI.detectCodexToken()
    if (result.success && result.accessToken) {
      await window.electronAPI.saveCodexCredentials({
        accessToken: result.accessToken,
        cookieName: result.cookieName,
      })
      await fetchCodexUsageData()
      pushTrayUsage()
    } else {
      elements.codexLoginError.textContent = result.error || 'Detection failed'
    }
  } catch (err) {
    elements.codexLoginError.textContent = connectErrorMessage(err, (err as Error).message || 'Detection failed')
  } finally {
    elements.codexAutoDetectBtn.disabled = false
    elements.codexAutoDetectBtn.textContent = 'Connect'
  }
}

async function handleCodexManualToken(): Promise<void> {
  const token = elements.codexTokenInput.value.trim()
  if (!token) {
    elements.codexTokenError.textContent = 'Please paste your Codex token'
    return
  }

  elements.codexSaveBtn.disabled = true
  elements.codexSaveBtn.textContent = '...'
  elements.codexTokenError.textContent = ''

  try {
    await window.electronAPI.saveCodexCredentials({ accessToken: token })
    elements.codexTokenInput.value = ''
    await fetchCodexUsageData()
    pushTrayUsage()
    if (!codexHasData) {
      elements.codexTokenError.textContent = 'Token saved but fetch failed. Check the token is valid.'
    }
  } catch (error) {
    elements.codexTokenError.textContent = connectErrorMessage(error, 'Failed to connect. Check your token.')
  } finally {
    elements.codexSaveBtn.disabled = false
    elements.codexSaveBtn.textContent = 'Save'
  }
}

// ─────────────────────────────────────────────────────────────────────────────

// Group usage history entries by hour
function groupHistoryByHour(recent: UsageHistoryEntry[]): Record<string, UsageHistoryEntry> {
  const hourlyData: Record<string, UsageHistoryEntry> = {}
  for (const entry of recent) {
    const date = new Date(entry.timestamp)
    const hourKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:00`
    if (!hourlyData[hourKey] || entry.timestamp > hourlyData[hourKey].timestamp) {
      hourlyData[hourKey] = entry
    }
  }
  return hourlyData
}

const CHART_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
let recentHistory: Promise<UsageHistoryEntry[]> | null = null

/** The last 7 days of history. Charts drawn together share one request. */
function loadRecentHistory(): Promise<UsageHistoryEntry[]> {
  if (!recentHistory) {
    const request = window.electronAPI.getUsageHistory(Date.now() - CHART_WINDOW_MS)
    recentHistory = request
    const release = (): void => {
      if (recentHistory === request) recentHistory = null
    }
    request.then(release, release)
  }
  return recentHistory
}

// Lightweight Canvas 2D usage history chart (no external dependencies)
async function renderUsageChart(): Promise<void> {
  try {
    const { claudePrimary, claudeSecondary, claudeSecondaryLight } = getThemeColors()
    const recent = await loadRecentHistory()

    // Group by hour for cleaner display
    const hourlyData = groupHistoryByHour(recent)

    const sortedKeys = Object.keys(hourlyData).sort()
    const len = sortedKeys.length
    const labels = new Array(len)
    const sessionData = new Array(len)
    const weeklyData = new Array(len)
    const sonnetData = new Array(len)
    const opusData = new Array(len)
    const coworkData = new Array(len)

    let hasOpus = false
    let hasCowork = false

    for (let i = 0; i < len; i++) {
      const k = sortedKeys[i]
      const parts = k.split(' ')
      const dateParts = parts[0].split('-')
      labels[i] = `${dateParts[1]}/${dateParts[2]} ${parts[1]}`

      const data = hourlyData[k]
      sessionData[i] = data.session
      weeklyData[i] = data.weekly
      sonnetData[i] = data.sonnet || 0

      const opus = data.opus || 0
      opusData[i] = opus
      if (opus > 0) hasOpus = true

      const cowork = data.cowork || 0
      coworkData[i] = cowork
      if (cowork > 0) hasCowork = true
    }

    const canvas = elements.usageChart
    const dpr = window.devicePixelRatio || 1
    const rect = canvas.parentElement!.getBoundingClientRect()
    const chartHeight = rect.height - 28
    canvas.width = rect.width * dpr
    canvas.height = chartHeight * dpr // account for padding + subtitle
    canvas.style.width = rect.width + 'px'
    canvas.style.height = chartHeight + 'px'

    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(dpr, dpr)

    const w = rect.width
    const h = chartHeight
    const padLeft = 30
    const padRight = 10
    const padTop = 20
    const padBottom = 20
    const chartW = w - padLeft - padRight
    const chartH = h - padTop - padBottom

    // Clear
    ctx.clearRect(0, 0, w, h)

    // No data message
    if (sortedKeys.length < 2) {
      ctx.fillStyle = '#505050'
      ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText('Usage history will appear after a few refreshes', w / 2, h / 2)
      return
    }

    // Y-axis labels and grid
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    ctx.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
    for (let pct = 0; pct <= 100; pct += 25) {
      const y = padTop + chartH - (pct / 100) * chartH
      ctx.fillStyle = '#505050'
      ctx.fillText(pct + '%', padLeft - 4, y)
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(padLeft, y)
      ctx.lineTo(padLeft + chartW, y)
      ctx.stroke()
    }

    // X-axis labels (show ~6 labels)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    const labelStep = Math.max(1, Math.floor(sortedKeys.length / 6))
    for (let i = 0; i < sortedKeys.length; i += labelStep) {
      const x = padLeft + (i / (sortedKeys.length - 1)) * chartW
      ctx.fillStyle = '#505050'
      ctx.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.fillText(labels[i], x, padTop + chartH + 4)
    }

    // Draw line helper
    function drawLine(data: number[], color: string, fillColor: string): void {
      if (data.length < 2) return
      ctx!.beginPath()
      for (let i = 0; i < data.length; i++) {
        const x = padLeft + (i / (data.length - 1)) * chartW
        const y = padTop + chartH - (data[i] / 100) * chartH
        if (i === 0) ctx!.moveTo(x, y)
        else ctx!.lineTo(x, y)
      }
      ctx!.strokeStyle = color
      ctx!.lineWidth = 1.5
      ctx!.stroke()

      // Fill area
      const lastX = padLeft + ((data.length - 1) / (data.length - 1)) * chartW
      ctx!.lineTo(lastX, padTop + chartH)
      ctx!.lineTo(padLeft, padTop + chartH)
      ctx!.closePath()
      ctx!.fillStyle = fillColor
      ctx!.fill()
    }

    drawLine(sessionData, claudePrimary, hexToRgba(claudePrimary, 0.1))
    drawLine(weeklyData, claudeSecondary, hexToRgba(claudeSecondary, 0.08))
    drawLine(sonnetData, claudePrimary, hexToRgba(claudePrimary, 0.06))
    if (hasOpus) drawLine(opusData, '#f59e0b', 'rgba(245, 158, 11, 0.06)')
    if (hasCowork) drawLine(coworkData, '#10b981', 'rgba(16, 185, 129, 0.06)')

    // Legend — dynamic based on available series
    interface LegendItem {
      label: string
      color: string
    }
    const legendItems: LegendItem[] = [
      { label: 'Session', color: claudePrimary },
      { label: 'Weekly', color: claudeSecondaryLight || claudeSecondary },
      { label: 'Sonnet', color: claudePrimary },
    ]
    if (hasOpus) legendItems.push({ label: 'Opus', color: '#f59e0b' })
    if (hasCowork) legendItems.push({ label: 'Cowork', color: '#10b981' })

    const legendY = 6
    ctx.font = '9px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    let legendX = padLeft
    for (const item of legendItems) {
      ctx.fillStyle = item.color
      ctx.fillRect(legendX, legendY - 3, 10, 6)
      ctx.fillStyle = '#a0a0a0'
      ctx.fillText(item.label, legendX + 14, legendY)
      legendX += 54
    }
  } catch (error) {
    debugLog('Chart rendering failed:', error)
  }
}

// Two-ring donut chart:
//   Outer ring = weekly model proportional split (Sonnet, Opus, etc.)
//              = dim placeholder when no per-model data available
//   Inner ring = session utilisation arc (used vs remaining)
//   Centre     = session % label
function renderPieChart(): void {
  if (!latestUsageData) return
  const { claudePrimary } = getThemeColors()

  const canvas = elements.pieChart
  const dpr = window.devicePixelRatio || 1
  const rect = canvas.parentElement!.getBoundingClientRect()
  const chartHeight = rect.height - 28
  canvas.width = rect.width * dpr
  canvas.height = chartHeight * dpr
  canvas.style.width = rect.width + 'px'
  canvas.style.height = chartHeight + 'px'

  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.scale(dpr, dpr)

  const w = rect.width
  const h = chartHeight

  ctx.clearRect(0, 0, w, h)

  interface PieSlice {
    label: string
    value: number // 0-100 utilization %
    color: string
  }

  // Outer ring: per-model weekly slices, sized by proportional share.
  // Future model keys (e.g. seven_day_haiku) surface automatically via the index signature.
  const MODEL_COLORS: Record<string, string> = {
    seven_day_sonnet:     claudePrimary,
    seven_day_opus:       '#f59e0b',
    seven_day_cowork:     '#10b981',
    seven_day_oauth_apps: '#06b6d4',
  }
  const MODEL_LABELS: Record<string, string> = {
    seven_day_sonnet:     'Sonnet',
    seven_day_opus:       'Opus',
    seven_day_cowork:     'Cowork',
    seven_day_oauth_apps: 'OAuth',
  }

  const outerSlices: PieSlice[] = Object.entries(latestUsageData)
    .filter(([key, val]) => key.startsWith('seven_day_') && (val as UsageTimePeriod)?.utilization != null)
    .map(([key, val]) => ({
      label: MODEL_LABELS[key] ?? key.replace('seven_day_', '').replace(/_/g, ' '),
      value: (val as UsageTimePeriod).utilization!,
      color: MODEL_COLORS[key] ?? '#a0a0a0',
    }))
    .filter((s) => s.value > 0)

  const sessionPct = latestUsageData.five_hour?.utilization || 0
  const weeklyPct  = latestUsageData.seven_day?.utilization  || 0
  const hasModels  = outerSlices.length > 0
  const hasData    = hasModels || sessionPct > 0 || weeklyPct > 0

  if (!hasData) {
    ctx.fillStyle = '#505050'
    ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('No data available', w / 2, h / 2)
    return
  }

  // Geometry — donut center shifted left to leave room for right-side legend
  const legendColW  = 96
  const maxR        = Math.min((w - legendColW) / 2, h / 2) * 0.88
  const ringW       = maxR * 0.28          // thickness of each ring
  const ringGap     = maxR * 0.07          // gap between outer and inner rings
  const outerOuter  = maxR
  const outerInner  = maxR - ringW
  const innerOuter  = outerInner - ringGap
  const innerInner  = innerOuter - ringW
  const cx  = (w - legendColW) / 2
  const cy  = h / 2
  const TAU = 2 * Math.PI
  const START     = -Math.PI / 2          // 12 o'clock
  const OUTER_GAP = hasModels && outerSlices.length > 1 ? 0.025 : 0

  // Helper: filled donut arc segment
  function drawArc(ro: number, ri: number, a0: number, a1: number, color: string): void {
    ctx!.beginPath()
    ctx!.arc(cx, cy, ro, a0, a1)
    ctx!.arc(cx, cy, ri, a1, a0, true)
    ctx!.closePath()
    ctx!.fillStyle = color
    ctx!.fill()
  }

  // --- Outer ring: weekly model breakdown ---
  if (hasModels) {
    const total = outerSlices.reduce((sum, s) => sum + s.value, 0)
    let angle = START
    for (const slice of outerSlices) {
      const sweep = (slice.value / total) * TAU - OUTER_GAP
      drawArc(outerOuter, outerInner, angle + OUTER_GAP / 2, angle + sweep + OUTER_GAP / 2, slice.color)
      angle += (slice.value / total) * TAU
    }
  } else {
    // No per-model data yet — dim placeholder full ring
    drawArc(outerOuter, outerInner, START, START + TAU, 'rgba(255,255,255,0.06)')
  }

  // --- Inner ring: session utilisation arc ---
  const usedAngle = (Math.min(sessionPct, 100) / 100) * TAU
  // Used portion (purple)
  if (usedAngle > 0.01) {
    drawArc(innerOuter, innerInner, START, START + usedAngle, claudePrimary)
  }
  // Remaining portion (dim)
  if (usedAngle < TAU - 0.01) {
    drawArc(innerOuter, innerInner, START + usedAngle, START + TAU, hexToRgba(claudePrimary, 0.14))
  }

  // --- Centre label: session % ---
  const labelSize = Math.max(8, Math.round(innerInner * 0.42))
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `bold ${labelSize}px -apple-system, BlinkMacSystemFont, sans-serif`
  ctx.fillStyle = '#c0c0c0'
  ctx.fillText(`${Math.round(sessionPct)}%`, cx, cy)

  // --- Right-side legend ---
  const legendX    = cx + outerOuter + 14
  const itemH      = 16
  const headerH    = 12

  // Calculate total legend height to vertically centre it
  const modelRows  = hasModels ? outerSlices.length : 1   // 1 for "No model data" placeholder
  const totalH     = headerH + modelRows * itemH + 8 + headerH + itemH
  let ly = cy - totalH / 2

  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'

  function legendHeader(text: string): void {
    ctx!.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx!.fillStyle = '#808080'
    ctx!.fillText(text, legendX, ly + headerH / 2)
    ly += headerH
  }

  function legendRow(color: string, label: string, sub: string): void {
    ctx!.fillStyle = color
    ctx!.fillRect(legendX, ly + itemH / 2 - 3, 8, 6)
    ctx!.font = '9px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx!.fillStyle = '#c0c0c0'
    ctx!.fillText(label, legendX + 12, ly + itemH / 2 - 3)
    ctx!.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx!.fillStyle = '#606060'
    ctx!.fillText(sub, legendX + 12, ly + itemH / 2 + 5)
    ly += itemH
  }

  // Weekly models section
  legendHeader('WEEKLY MODELS')
  if (hasModels) {
    const total = outerSlices.reduce((sum, s) => sum + s.value, 0)
    for (const s of outerSlices) {
      legendRow(s.color, s.label, `${Math.round(s.value)}% · ${Math.round((s.value / total) * 100)}% share`)
    }
  } else {
    ctx.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx.fillStyle = '#404040'
    ctx.fillText('No model data from API', legendX, ly + itemH / 2)
    ly += itemH
  }

  // Session section
  ly += 8
  legendHeader('SESSION')
  legendRow(claudePrimary, `${Math.round(sessionPct)}% used`, `of 5h window`)
}

async function renderCodexUsageChart(): Promise<void> {
  try {
    const { codexPrimary, codexSecondary } = getThemeColors()
    const history = await loadRecentHistory()
    const recent = history.filter((e) => e.codexSession != null || e.codexWeekly != null)

    const hourlyData = groupHistoryByHour(recent)

    const sortedKeys = Object.keys(hourlyData).sort()
    const len = sortedKeys.length
    const sessionData = new Array(len)
    const weeklyData = new Array(len)
    const labels = new Array(len)
    for (let i = 0; i < len; i++) {
      const k = sortedKeys[i]
      const data = hourlyData[k]
      sessionData[i] = data.codexSession ?? 0
      weeklyData[i] = data.codexWeekly ?? 0
      const parts = k.split(' ')
      const dateParts = parts[0].split('-')
      labels[i] = `${dateParts[1]}/${dateParts[2]} ${parts[1]}`
    }

    const canvas = elements.codexUsageChart
    const dpr = window.devicePixelRatio || 1
    const rect = canvas.parentElement!.getBoundingClientRect()
    const chartHeight = rect.height - 28
    canvas.width = rect.width * dpr
    canvas.height = chartHeight * dpr
    canvas.style.width = rect.width + 'px'
    canvas.style.height = chartHeight + 'px'

    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(dpr, dpr)

    const w = rect.width
    const h = chartHeight
    const padLeft = 30
    const padRight = 10
    const padTop = 20
    const padBottom = 20
    const chartW = w - padLeft - padRight
    const chartH = h - padTop - padBottom

    ctx.clearRect(0, 0, w, h)

    if (sortedKeys.length < 2) {
      ctx.fillStyle = '#505050'
      ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText('Codex history will appear after a few refreshes', w / 2, h / 2)
      return
    }

    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    ctx.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
    for (let pct = 0; pct <= 100; pct += 25) {
      const y = padTop + chartH - (pct / 100) * chartH
      ctx.fillStyle = '#505050'
      ctx.fillText(pct + '%', padLeft - 4, y)
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(padLeft, y)
      ctx.lineTo(padLeft + chartW, y)
      ctx.stroke()
    }

    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    const labelStep = Math.max(1, Math.floor(sortedKeys.length / 6))
    for (let i = 0; i < sortedKeys.length; i += labelStep) {
      const x = padLeft + (i / (sortedKeys.length - 1)) * chartW
      ctx.fillStyle = '#505050'
      ctx.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.fillText(labels[i], x, padTop + chartH + 4)
    }

    function drawLine(data: number[], color: string, fillColor: string): void {
      if (data.length < 2) return
      ctx!.beginPath()
      for (let i = 0; i < data.length; i++) {
        const x = padLeft + (i / (data.length - 1)) * chartW
        const y = padTop + chartH - (data[i] / 100) * chartH
        if (i === 0) ctx!.moveTo(x, y)
        else ctx!.lineTo(x, y)
      }
      ctx!.strokeStyle = color
      ctx!.lineWidth = 1.5
      ctx!.stroke()
      ctx!.lineTo(padLeft + chartW, padTop + chartH)
      ctx!.lineTo(padLeft, padTop + chartH)
      ctx!.closePath()
      ctx!.fillStyle = fillColor
      ctx!.fill()
    }

    drawLine(sessionData, codexPrimary, hexToRgba(codexPrimary, 0.12))
    drawLine(weeklyData, codexSecondary, hexToRgba(codexSecondary, 0.09))

    const legendY = 6
    ctx.font = '9px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = codexPrimary
    ctx.fillRect(padLeft, legendY - 3, 10, 6)
    ctx.fillStyle = '#a0a0a0'
    ctx.fillText('Session', padLeft + 14, legendY)
    ctx.fillStyle = codexSecondary
    ctx.fillRect(padLeft + 72, legendY - 3, 10, 6)
    ctx.fillStyle = '#a0a0a0'
    ctx.fillText('Weekly', padLeft + 86, legendY)
  } catch (error) {
    debugLog('Codex chart rendering failed:', error)
  }
}

function renderCodexPieChart(): void {
  if (!latestCodexData) return
  const { codexPrimary, codexSecondary } = getThemeColors()

  const sessionPct = latestCodexData.five_hour?.utilization ?? 0
  const weeklyPct = latestCodexData.seven_day?.utilization ?? 0

  const canvas = elements.codexPieChart
  const dpr = window.devicePixelRatio || 1
  const rect = canvas.parentElement!.getBoundingClientRect()
  const chartHeight = rect.height - 28
  canvas.width = rect.width * dpr
  canvas.height = chartHeight * dpr
  canvas.style.width = rect.width + 'px'
  canvas.style.height = chartHeight + 'px'

  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.scale(dpr, dpr)

  const w = rect.width
  const h = chartHeight
  ctx.clearRect(0, 0, w, h)

  const cx = w * 0.36
  const cy = h / 2
  const outerRadius = Math.min(w, h) * 0.32
  const outerWidth = outerRadius * 0.3
  const innerRadius = outerRadius * 0.6
  const innerWidth = outerRadius * 0.3
  const start = -Math.PI / 2
  const tau = 2 * Math.PI

  function drawRing(radius: number, width: number, value: number, usedColor: string, remainColor: string): void {
    const pct = Math.max(0, Math.min(100, value))
    ctx!.beginPath()
    ctx!.arc(cx, cy, radius, start, start + tau, false)
    ctx!.lineWidth = width
    ctx!.strokeStyle = remainColor
    ctx!.stroke()
    ctx!.beginPath()
    ctx!.arc(cx, cy, radius, start, start + (pct / 100) * tau, false)
    ctx!.lineWidth = width
    ctx!.strokeStyle = usedColor
    ctx!.stroke()
  }

  drawRing(outerRadius, outerWidth, weeklyPct, codexSecondary, hexToRgba(codexSecondary, 0.16))
  drawRing(innerRadius, innerWidth, sessionPct, codexPrimary, hexToRgba(codexPrimary, 0.16))

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = 'bold 16px -apple-system, BlinkMacSystemFont, sans-serif'
  ctx.fillStyle = '#c0c0c0'
  ctx.fillText(`${Math.round(sessionPct)}%`, cx, cy)
  ctx.font = '8px -apple-system, BlinkMacSystemFont, sans-serif'
  ctx.fillStyle = '#707070'
  ctx.fillText('session used', cx, cy + 14)

  const legendX = w * 0.68
  const baseY = cy - 20
  ctx.textAlign = 'left'
  ctx.fillStyle = codexSecondary
  ctx.fillRect(legendX, baseY, 8, 8)
  ctx.fillStyle = '#c0c0c0'
  ctx.font = '9px -apple-system, BlinkMacSystemFont, sans-serif'
  ctx.fillText(`Weekly: ${Math.round(weeklyPct)}% used`, legendX + 12, baseY + 4)
  ctx.fillStyle = codexPrimary
  ctx.fillRect(legendX, baseY + 18, 8, 8)
  ctx.fillStyle = '#c0c0c0'
  ctx.fillText(`Session: ${Math.round(sessionPct)}% used`, legendX + 12, baseY + 22)
}

// Start the application
init()

// Cleanup on unload
window.addEventListener('beforeunload', () => {
  stopAutoUpdate()
  stopOfflineRetry()
  if (ticker) clearInterval(ticker)
  if (hiddenResetTimeout) clearTimeout(hiddenResetTimeout)
})
