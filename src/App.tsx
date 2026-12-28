import { type ReactNode, Suspense, useEffect, useMemo, useState } from 'react'
import { useLocation } from 'wouter'
import { lazyChunk, nothing } from './app/lazyChunk.tsx'
import { usePlainCopy } from './app/plainCopy.ts'
import { HashRouter, Routes } from './app/router.tsx'
import { isFocusRoute } from './app/routes.ts'
import { SaveBanner } from './app/SaveBanner.tsx'
import { SyncProvider, useSync } from './app/syncContext.tsx'
import { useRuntime, useWorkspaceData, WorkspaceProvider } from './app/workspaceContext.tsx'
import { detectFromEnvironment, UI_LOCALE_KEY } from './i18n/index.ts'
import { I18nProvider, useSetLocale, useT } from './i18n/react.tsx'
import UpdateToast from './screens/UpdateToast/index.tsx'
import { AiReadinessCheck } from './ui/ai/ready.ts'
import { ChatSlot } from './ui/chat/ChatButton.tsx'
import { ChatProvider } from './ui/chat/context.tsx'
import { Button } from './ui/components/Button.tsx'
import { EmptyState } from './ui/components/EmptyState.tsx'
import { useStudy } from './ui/data/useStudy.ts'
import { Screen } from './ui/shell/Screen.tsx'
import { Shell } from './ui/shell/Shell.tsx'

// Not needed to paint Today: fetched right after it. Should it fail to load, the app goes on without it.
const Notices = lazyChunk('notices', () => import('./app/Notices.tsx'), nothing)
// Loaded only while the sync guard holds something back.
const HeldReview = lazyChunk('held', () => import('./app/HeldReview.tsx'), nothing)

/** "Sync held back a deletion from another device", on every screen while something is held. */
function HeldBanner() {
  const { status } = useSync()
  if (!status?.held) return null
  return (
    <Suspense fallback={null}>
      <HeldReview />
    </Suspense>
  )
}

const isPaletteKey = (e: KeyboardEvent) =>
  (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k'

/**
 * ⌘K / Ctrl+K works from the first paint: a tiny listener, in place before anything renders, holds a press
 * made while the palette's code is still loading (or before any effect has run), then replays it to the
 * palette once it listens.
 */
let held: { metaKey: boolean; ctrlKey: boolean } | null = null
const holdPress = (e: KeyboardEvent) => {
  if (!isPaletteKey(e)) return
  e.preventDefault()
  held = { metaKey: e.metaKey, ctrlKey: e.ctrlKey }
}
document.addEventListener('keydown', holdPress)

/** The palette listens now: the holding listener steps aside and a held press is replayed. */
function paletteListens() {
  document.removeEventListener('keydown', holdPress)
  const p = held
  held = null
  if (p) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...p }))
}

const LazyPalette = lazyChunk<object>(
  'palette',
  () =>
    import('./ui/CommandPalette.tsx').then(({ CommandPalette }) => ({
      default: function ReadyPalette() {
        // Runs after the palette's own effects: its ⌘K listener is in place.
        useEffect(paletteListens, [])
        return <CommandPalette />
      },
    })),
  // Without its code ⌘K does nothing more; the failure is in the diagnostic report.
  nothing,
)

function Palette() {
  return (
    <Suspense fallback={null}>
      <LazyPalette />
    </Suspense>
  )
}

/** Applies the appearance preference; "system" leaves it to prefers-color-scheme. */
function ThemeSync() {
  const theme = useWorkspaceData(['prefs'], (ws) => ws.prefs.get('theme'))
  useEffect(() => {
    const root = document.documentElement
    if (theme === 'system') delete root.dataset.theme
    else root.dataset.theme = theme
  }, [theme])
  return null
}

/** Applies the language this device picked in Settings (device kv), before the app paints in another one. */
function LocaleBoot({ children }: { children: ReactNode }) {
  const rt = useRuntime()
  const setLocale = useSetLocale()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let live = true
    rt.store
      .read(['kv'], (tx) => tx.get<string>('kv', UI_LOCALE_KEY))
      .then((stored) => setLocale(detectFromEnvironment(stored ?? null)))
      .catch((e: unknown) => console.error('stored language unavailable', e))
      .finally(() => {
        if (live) setReady(true)
      })
    // Automatic mode follows a system language change live; a picked language stays put.
    const onLanguageChange = () => {
      rt.store
        .read(['kv'], (tx) => tx.get<string>('kv', UI_LOCALE_KEY))
        .then((stored) => (stored ? undefined : setLocale(detectFromEnvironment(null))))
        .catch((e: unknown) => console.error('language change not applied', e))
    }
    window.addEventListener('languagechange', onLanguageChange)
    return () => {
      live = false
      window.removeEventListener('languagechange', onLanguageChange)
    }
  }, [rt, setLocale])
  return ready ? children : null
}

function AppShell() {
  usePlainCopy()
  const [location] = useLocation()
  const { courses } = useStudy()
  return (
    <Shell focus={isFocusRoute(location)} courses={courses} aside={<ChatSlot />}>
      <Routes />
    </Shell>
  )
}

function Loading() {
  const t = useT()
  return (
    <main aria-busy="true">
      <p className="sr-only" role="status">
        {t('common.loading')}
      </p>
    </main>
  )
}

function BootFailed({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useT()
  return (
    <main>
      <Screen title={t('common.appName')}>
        <EmptyState
          title={t('common.bootError')}
          body={`${t('common.bootErrorHint')} (${error instanceof Error ? error.name : String(error)})`}
          action={
            <Button variant="primary" onClick={retry}>
              {t('common.retry')}
            </Button>
          }
        />
      </Screen>
    </main>
  )
}

export function App() {
  const locale = useMemo(() => detectFromEnvironment(), [])
  return (
    <I18nProvider locale={locale}>
      <HashRouter>
        <WorkspaceProvider loading={<Loading />} failed={(error, retry) => <BootFailed error={error} retry={retry} />}>
          <LocaleBoot>
            <SyncProvider>
              <ThemeSync />
              <AiReadinessCheck />
              <ChatProvider>
                <AppShell />
                <SaveBanner />
                <HeldBanner />
                <Palette />
              </ChatProvider>
              {/* Separate boundaries: one chunk loading never holds back another. */}
              {/* Eager: storage persistence is asked for and the service worker registered at launch. */}
              <UpdateToast />
              <Suspense fallback={null}>
                <Notices />
              </Suspense>
            </SyncProvider>
          </LocaleBoot>
        </WorkspaceProvider>
      </HashRouter>
    </I18nProvider>
  )
}
