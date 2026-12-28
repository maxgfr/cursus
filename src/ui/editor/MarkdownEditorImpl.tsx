import {
  cursorDocEnd,
  cursorDocStart,
  defaultKeymap,
  indentWithTab,
  selectDocEnd,
  selectDocStart,
} from '@codemirror/commands'
import { Compartment, EditorSelection, EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import { EditorView, keymap, placeholder as placeholderExt } from '@codemirror/view'
import { Redo2, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import * as Y from 'yjs'
import { useRuntime } from '../../app/workspaceContext.tsx'
import { blobIdsIn, photoMarkdown } from '../../core/content/photos'
import { getPhoto, photoLabel } from '../../core/model/photos'
import { useT } from '../../i18n/react.tsx'
import { capturePhotos } from '../../screens/Photos/capture.ts'
import { useBlobResolver } from '../../screens/Photos/files.ts'
import { useUntitled } from '../../screens/Photos/text.ts'
import { noteError } from '../../screens/settings/Diagnostic/recent.ts'
import { IconButton } from '../components/IconButton.tsx'
import { revealCaret } from '../shell/revealCaret.ts'
import { applyStep, planWrite } from './aiWrite.ts'
import { inCode, visibleText } from './clipboard.ts'
import { HTML_TYPE, MARKDOWN_TYPE } from './clipboardTypes.ts'
import { type Anchor, LinkPopover, MathPopover, TablePopover } from './EditorPopover.tsx'
import {
  activeFormats,
  type Format,
  linkAddress,
  linkMarkdown,
  mathMarkdown,
  parseTable,
  pendingFormat,
  setHeading,
  tableMarkdown,
  toggleCloze,
  toggleList,
  toggleMarker,
  toggleQuote,
  toggleTask,
} from './format.ts'
import { linkAt, liveMarkdown, mathAt, tableAt } from './livePlan.ts'
import {
  type LiveActions,
  type LiveLabels,
  type LiveOptions,
  livePreview,
  photoUrls,
  setPhotoUrls,
  sourcePhotos,
} from './livePreview.ts'
import styles from './MarkdownEditor.module.css'
import type { MarkdownEditorProps } from './MarkdownEditor.tsx'
import { readShowMarkdown, writeShowMarkdown } from './prefs.ts'
import { Toolbar } from './Toolbar.tsx'

/** Applies a formatting command to the editor, then gives it the focus back. */
function apply(view: EditorView, spec: TransactionSpec | null): boolean {
  if (spec === null) return false
  view.dispatch(spec, { scrollIntoView: true, userEvent: 'input.format' })
  view.focus()
  return true
}

const theme = EditorView.theme({
  '&': {
    color: 'var(--ink)',
    backgroundColor: 'transparent',
    // As the rendered text (16 px at least: iOS zooms into smaller fields).
    fontSize: 'max(16px, var(--text-body))',
  },
  '.cm-content': {
    // All of the frame takes a tap, not only the lines written so far (as tall as `.host`).
    minHeight: '10rem',
    padding: 'var(--space-4)',
    fontFamily: 'var(--font-sans)',
    lineHeight: '1.55',
    caretColor: 'var(--accent)',
  },
  // Lines start where rendered text starts.
  '.cm-line': { padding: '0' },
  '.cm-scroller': { fontFamily: 'var(--font-sans)', lineHeight: '1.55' },
  '&.cm-focused': { outline: '2px solid var(--focus)', outlineOffset: '-2px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--selection)',
  },
  '.cm-placeholder': { color: 'var(--ink-3)' },
  '.cm-ySelectionInfo': { display: 'none' },
  // Under a line of text, a photo is set off from it; in place of its line, the blank lines around make the gap.
  '.cm-photoUnder': { padding: 'var(--space-2) 0' },
  '.cm-photoPreview img': { display: 'block' },
  // A drawn formula, table or link opens its editor.
  '.cm-md-math, .cm-md-table, .cm-md-link': { cursor: 'pointer' },
  '.cm-md-task': { marginInlineEnd: '0.5em' },
})

/** The text as it reads (live) or its raw Markdown (source). */
function view(source: boolean, labels: LiveLabels, options: LiveOptions, actions: LiveActions): Extension {
  return source ? sourcePhotos() : livePreview(labels, options, actions)
}

/** Pasted HTML worth reading for its formatting (a plain run of text pastes as text). */
const RICH =
  /<(b|strong|i|em|s|del|mark|h[1-6]|ul|ol|li|table|blockquote|code|pre)\b|font-weight:\s*(bold|[6-9]00)|font-style:\s*italic|MsoListParagraph/i

/** What a popover is editing: where it sits in the text, and what it shows. */
type Editing =
  | {
      kind: 'link'
      anchor: Anchor
      from: number
      to: number
      url: string
      text: string | null
      existing: boolean
      focus: boolean
    }
  | { kind: 'math'; anchor: Anchor; from: number; to: number; latex: string; block: boolean }
  | { kind: 'table'; anchor: Anchor; from: number; to: number; rows: string[][]; existing: boolean }

function anchorAt(v: EditorView, pos: number): Anchor {
  const at = v.coordsAtPos(pos) ?? v.contentDOM.getBoundingClientRect()
  return { left: at.left, top: at.top, bottom: at.bottom }
}

/**
 * What is typed or edited scrolls only when the caret is out of sight. CodeMirror takes the visible part to start at
 * the window's top: with the keyboard up, iOS moves it lower, and the page would move at every keystroke. It does
 * not know the editor's sticky toolbar either, which would hide the caret.
 */
const revealTyped = EditorView.scrollHandler.of((view, range, options) => {
  if (options.y !== 'nearest') return false
  // The layout cannot be read from here (the editor is being updated): it is in the measure that follows.
  view.requestMeasure({
    key: revealTyped,
    read: (v) => {
      const head = Math.min(range.head, v.state.doc.length)
      const bar = v.dom.closest(`.${styles.frame}`)?.querySelector('[role="toolbar"]')
      return { caret: v.coordsAtPos(head, range.assoc || 1), bar: bar ? bar.getBoundingClientRect().height + 8 : 0 }
    },
    write: ({ caret, bar }, v) => {
      if (caret !== null) revealCaret(v.dom, caret, bar)
    },
  })
  return true
})

/**
 * The caret is revealed as soon as the edit is done, not on the next frame: a busy device may draw it much later, and
 * would take back a scroll made by hand in the meantime.
 */
const keepCaretInSight = [
  revealTyped,
  EditorView.updateListener.of((u) => {
    if (!u.transactions.some((tr) => tr.scrollIntoView)) return
    // Reading a position runs the measure that waits, and the scroll with it.
    queueMicrotask(() => u.view.coordsAtPos(u.view.state.selection.main.head))
  }),
]

/** Between two writes of an AI's text, at least this long: a line at a time, not a keystroke at a time. */
const WRITE_EVERY_MS = 100

const editable = [EditorView.editable.of(true), EditorState.readOnly.of(false)]
const locked = [EditorView.editable.of(false), EditorState.readOnly.of(true)]

export default function MarkdownEditorImpl({
  text,
  label,
  placeholder,
  cloze = false,
  photos,
  writer,
  autoFocus = false,
}: MarkdownEditorProps) {
  const t = useT()
  const rt = useRuntime()
  const untitled = useUntitled()
  const host = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const editor = useRef<EditorView | null>(null)
  const mode = useRef(new Compartment())
  const lock = useRef(new Compartment())
  const [source, setSource] = useState(readShowMarkdown)
  const sourceNow = useRef(source)
  sourceNow.current = source
  const [undo, setUndo] = useState<Y.UndoManager | null>(null)
  const [active, setActive] = useState<ReadonlySet<Format>>(new Set())
  const [editing, setEditing] = useState<Editing | null>(null)
  const [photoFailed, setPhotoFailed] = useState(false)
  const taskLabel = useCallback(
    (task: string) => (task === '' ? t('common.edTask') : t('common.edTaskOf', { task })),
    [t],
  )
  const labels = useRef<LiveLabels>({ task: taskLabel })
  labels.current = { task: taskLabel }
  const clozeNow = useRef(cloze)
  clozeNow.current = cloze
  const autoFocusNow = useRef(autoFocus)
  autoFocusNow.current = autoFocus
  /** What the live view was last configured with. */
  const configured = useRef({ taskLabel, cloze })
  // The text as it stands, so its photos can be loaded and shown in the editor.
  const subscribeText = useCallback(
    (fn: () => void) => {
      text.observe(fn)
      return () => text.unobserve(fn)
    },
    [text],
  )
  const current = useSyncExternalStore(subscribeText, () => text.toString())
  const resolveBlob = useBlobResolver(current)

  /**
   * Opens the link editor on the link at `at` (the caret by default), or for a new one over the selection. A tap
   * on a link shows its card and leaves the focus in the text (`focus` false).
   */
  const openLink = (v: EditorView, at?: number, focus = true): boolean => {
    const { state } = v
    const pos = at ?? state.selection.main.head
    const link = linkAt(state, pos)
    if (link) {
      const { from, to, url } = link
      setEditing({ kind: 'link', anchor: anchorAt(v, link.textFrom), from, to, url, text: null, existing: true, focus })
      return true
    }
    const { from, to } = state.selection.main
    setEditing({
      kind: 'link',
      anchor: anchorAt(v, from),
      from,
      to,
      url: '',
      text: from === to ? '' : null,
      existing: false,
      focus: true,
    })
    return true
  }

  /** Opens the formula editor on the formula at `at` (the caret by default), or for a new one. */
  const openMath = (v: EditorView, at?: number): boolean => {
    const { state } = v
    const math = mathAt(state, at ?? state.selection.main.head)
    if (math) {
      setEditing({ kind: 'math', anchor: anchorAt(v, math.from), ...math })
      return true
    }
    const { from, to } = state.selection.main
    setEditing({
      kind: 'math',
      anchor: anchorAt(v, from),
      from,
      to,
      latex: state.doc.sliceString(from, to),
      block: false,
    })
    return true
  }

  /** Opens the table editor on the table at `at` (the caret by default), or for a new one under the caret's line. */
  const openTable = (v: EditorView, at?: number): boolean => {
    const { state } = v
    const table = tableAt(state, at ?? state.selection.main.head)
    if (table) {
      setEditing({
        kind: 'table',
        anchor: anchorAt(v, table.from),
        ...table,
        rows: parseTable(table.source),
        existing: true,
      })
      return true
    }
    const line = state.doc.lineAt(state.selection.main.head)
    setEditing({
      kind: 'table',
      anchor: anchorAt(v, line.from),
      // An empty line becomes the table; otherwise it goes under the caret's line.
      from: line.text.trim() === '' ? line.from : line.to,
      to: line.to,
      rows: [
        [t('common.edTableColumn', { n: 1 }), t('common.edTableColumn', { n: 2 })],
        ['', ''],
      ],
      existing: false,
    })
    return true
  }

  const commands: Record<Format, (v: EditorView) => boolean> = {
    bold: (v) => apply(v, toggleMarker(v.state, '**')),
    italic: (v) => apply(v, toggleMarker(v.state, '*')),
    strike: (v) => apply(v, toggleMarker(v.state, '~~')),
    highlight: (v) => apply(v, toggleMarker(v.state, '==')),
    important: (v) => apply(v, toggleMarker(v.state, '!!')),
    code: (v) => apply(v, toggleMarker(v.state, '`')),
    h1: (v) => apply(v, setHeading(v.state, 1)),
    h2: (v) => apply(v, setHeading(v.state, 2)),
    h3: (v) => apply(v, setHeading(v.state, 3)),
    bullet: (v) => apply(v, toggleList(v.state, 'bullet')),
    numbered: (v) => apply(v, toggleList(v.state, 'numbered')),
    task: (v) => apply(v, toggleList(v.state, 'task')),
    quote: (v) => apply(v, toggleQuote(v.state)),
    link: (v) => openLink(v),
    math: (v) => openMath(v),
    table: (v) => openTable(v),
    cloze: (v) => apply(v, toggleCloze(v.state)),
  }
  // The editor is built once per text: its keys and its drawn elements reach the latest commands through these.
  const commandsNow = useRef(commands)
  commandsNow.current = commands
  const actions = useRef<LiveActions>({
    link: (at) => {
      const v = editor.current
      if (v) openLinkAt.current(v, at, false)
    },
    math: (at) => {
      const v = editor.current
      if (v) openMathAt.current(v, at)
    },
    table: (at) => {
      const v = editor.current
      if (v) openTableAt.current(v, at)
    },
  })
  /** Adds photos to the text; null where the text takes none. */
  const addPhotosNow = useRef<((files: File[]) => void) | null>(null)
  const openLinkAt = useRef(openLink)
  openLinkAt.current = openLink
  const openMathAt = useRef(openMath)
  openMathAt.current = openMath
  const openTableAt = useRef(openTable)
  openTableAt.current = openTable

  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const undoManager = new Y.UndoManager(text)
    const run = (f: Format) => (v: EditorView) => !sourceNow.current && commandsNow.current[f](v)
    // An AI writing into the text (see `writer` below), declared before the view that reports its edits.
    let writing: {
      start: number
      written: string
      pending: string | null
      timer: ReturnType<typeof setTimeout> | undefined
      last: number
      timeout: number
    } | null = null

    /**
     * What is pasted goes in at once as plain text, then reads as it was meant to (`pastedHtml`, `pastedText`): its
     * words and emphasis, without links, colours or a PDF's line breaks. Two steps, so one undo gives the plain text
     * back; and without the converter (offline, not loaded yet) the text is there all the same.
     */
    const paste = (e: ClipboardEvent, ed: EditorView): boolean => {
      const data = e.clipboardData
      if (!data || ed.state.readOnly) return false
      const { main } = ed.state.selection
      const put = (insert: string) => {
        e.preventDefault()
        ed.dispatch(ed.state.replaceSelection(insert), { scrollIntoView: true, userEvent: 'input.paste' })
      }
      const plain = data.getData('text/plain').replace(/\r\n?/g, '\n')
      // A picture alone (a screenshot of a course) goes into the text; the page has no other use for it here.
      const pictures = [...data.files].filter((f) => f.type.startsWith('image/'))
      if (pictures.length > 0 && plain.trim() === '' && addPhotosNow.current !== null) {
        e.preventDefault()
        e.stopPropagation()
        addPhotosNow.current(pictures)
        return true
      }
      if (inCode(ed.state, main.head) || ed.state.selection.ranges.length > 1) return false
      const own = data.getData(MARKDOWN_TYPE)
      if (own !== '') {
        put(own)
        return true
      }
      const html = data.getData(HTML_TYPE) || data.getData('text/html')
      const rich = RICH.test(html)
      if (!rich && plain === '') return false
      const from = main.from
      undoManager.stopCapturing()
      put(plain)
      undoManager.stopCapturing()
      void import('../../core/content/paste').then(
        ({ pastedHtml, pastedText, setApart }) => {
          const to = from + plain.length
          const { doc } = ed.state
          const text = rich ? pastedHtml(html) : pastedText(plain)
          const read = setApart(
            text,
            doc.sliceString(doc.lineAt(from).from, from),
            to < doc.length ? doc.sliceString(to, doc.lineAt(Math.min(to, doc.length)).to) : '',
          )
          // Still there as pasted, or it is the student's by now.
          if (gone || read === '' || read === plain || ed.state.sliceDoc(from, from + plain.length) !== plain) return
          const changes = ed.state.changes({ from, to, insert: read })
          const { head } = ed.state.selection.main
          ed.dispatch({
            changes,
            selection: EditorSelection.cursor(
              head >= from && head <= to ? from + read.length : changes.mapPos(head, 1),
            ),
            scrollIntoView: true,
            userEvent: 'input.paste',
          })
          undoManager.stopCapturing()
        },
        (error: unknown) => noteError('editor.paste', error),
      )
      return true
    }
    /** Other apps get the text as it reads; pasted back in an editor of the app, it keeps its formatting. */
    const copy = (e: ClipboardEvent, ed: EditorView): boolean => {
      const { main, ranges } = ed.state.selection
      if (sourceNow.current || !e.clipboardData || ranges.length > 1) return false
      // With nothing selected, the line of the caret is taken, as the editor does by itself.
      const line = ed.state.doc.lineAt(main.head)
      const { from, to } = main.empty ? line : main
      if (from === to) return false
      e.preventDefault()
      e.clipboardData.clearData()
      e.clipboardData.setData('text/plain', visibleText(ed.state, from, to, clozeNow.current))
      e.clipboardData.setData(MARKDOWN_TYPE, ed.state.sliceDoc(from, to))
      if (e.type === 'cut' && !ed.state.readOnly) {
        const end = main.empty ? Math.min(ed.state.doc.length, to + 1) : to
        ed.dispatch({ changes: { from, to: end }, scrollIntoView: true, userEvent: 'delete.cut' })
      }
      return true
    }

    let gone = false
    let shown = ''
    const v = new EditorView({
      parent,
      state: EditorState.create({
        doc: text.toString(),
        extensions: [
          keymap.of([
            { key: 'Mod-b', run: run('bold') },
            { key: 'Mod-i', run: run('italic') },
            { key: 'Mod-k', run: run('link') },
            { key: 'Mod-Shift-7', run: run('numbered') },
            { key: 'Mod-Shift-8', run: run('bullet') },
            { key: 'Mod-Shift-9', run: run('task') },
            { key: 'Alt-Enter', run: (ed) => apply(ed, toggleTask(ed.state)) },
            ...yUndoManagerKeymap,
            // An iPad counts as a Mac (Mod is Cmd), but a PC-layout keyboard still sends Ctrl-Home/End.
            { key: 'Ctrl-Home', run: cursorDocStart, shift: selectDocStart, preventDefault: true },
            { key: 'Ctrl-End', run: cursorDocEnd, shift: selectDocEnd, preventDefault: true },
            ...defaultKeymap,
            indentWithTab,
          ]),
          liveMarkdown(),
          EditorView.lineWrapping,
          keepCaretInSight,
          EditorView.contentAttributes.of({
            'aria-label': label,
            'aria-multiline': 'true',
            enterkeyhint: 'enter',
            autocapitalize: 'sentences',
            spellcheck: 'true',
          }),
          placeholder ? placeholderExt(placeholder) : [],
          lock.current.of(editable),
          theme,
          photoUrls,
          mode.current.of(view(sourceNow.current, labels.current, { cloze: clozeNow.current }, actions.current)),
          yCollab(text, null, { undoManager }),
          // Another device's edit before the text being written moves where it is written.
          EditorView.updateListener.of((u) => {
            if (writing && u.docChanged && !u.transactions.some((tr) => tr.isUserEvent('input.ai'))) {
              writing.start = u.changes.mapPos(writing.start, 1)
            }
          }),
          // The toolbar shows the formats in effect where the caret is.
          EditorView.updateListener.of((u) => {
            const waiting = u.state.field(pendingFormat, false) !== u.startState.field(pendingFormat, false)
            if (!u.selectionSet && !u.docChanged && !waiting) return
            // A link's card shown by a tap goes once the caret leaves the link.
            const at = linkAt(u.state, u.state.selection.main.head)?.from
            setEditing((e) => (e?.kind === 'link' && !e.focus && at !== e.from ? null : e))
            const now = activeFormats(u.state)
            const key = [...now].sort().join()
            if (key === shown) return
            shown = key
            setActive(now)
          }),
          EditorView.domEventHandlers({
            paste: (e, ed) => paste(e, ed),
            copy: (e, ed) => copy(e, ed),
            cut: (e, ed) => copy(e, ed),
          }),
        ],
      }),
    })
    editor.current = v
    configured.current = { taskLabel: labels.current.task, cloze: clozeNow.current }
    // Focused when asked, unless something else took the focus while the editor was on its way: the page, or the
    // area around the editor (where WebKit leaves the focus after a click on a button), is nothing taken.
    const focused = document.activeElement
    if (autoFocusNow.current && (focused === null || focused.contains(parent) || parent.contains(focused))) v.focus()
    setUndo(undoManager)

    // An AI writing into the text: at its end, a line at a time, the text locked meanwhile; every write merged
    // into one undo step (the capture never closes while it writes).
    const applyWrite = (next: string, final: boolean) => {
      const w = writing
      if (!w) return
      // What was written is still there, as written: an edit from elsewhere inside it ends the writing.
      if (v.state.doc.sliceString(w.start, w.start + w.written.length) !== w.written) {
        stopWriting()
        return
      }
      const step = planWrite(w.written, next, final)
      if (step === null) return
      v.dispatch({
        changes: { from: w.start + step.from, to: w.start + step.to, insert: step.insert },
        userEvent: 'input.ai',
      })
      w.written = applyStep(w.written, step)
      w.last = Date.now()
    }
    const stopWriting = () => {
      const w = writing
      if (!w) return
      clearTimeout(w.timer)
      writing = null
      undoManager.stopCapturing()
      undoManager.captureTimeout = w.timeout
      v.dispatch({ effects: lock.current.reconfigure(editable) })
    }
    if (writer) {
      writer({
        begin() {
          if (writing) return false
          const doc = v.state.doc.toString()
          const gap = doc === '' || doc.endsWith('\n\n') ? '' : doc.endsWith('\n') ? '\n' : '\n\n'
          undoManager.stopCapturing()
          const timeout = undoManager.captureTimeout
          undoManager.captureTimeout = Number.POSITIVE_INFINITY
          v.dispatch({ effects: lock.current.reconfigure(locked) })
          if (gap !== '') v.dispatch({ changes: { from: doc.length, insert: gap }, userEvent: 'input.ai' })
          writing = { start: doc.length + gap.length, written: '', pending: null, timer: undefined, last: 0, timeout }
          return true
        },
        write(next, final = false) {
          const w = writing
          if (!w) return
          if (final) {
            clearTimeout(w.timer)
            w.timer = undefined
            w.pending = null
            applyWrite(next, true)
            return
          }
          w.pending = next
          if (w.timer !== undefined) return
          w.timer = setTimeout(
            () => {
              const now = writing
              if (!now) return
              now.timer = undefined
              const pending = now.pending
              now.pending = null
              if (pending !== null) applyWrite(pending, false)
            },
            Math.max(0, WRITE_EVERY_MS - (Date.now() - w.last)),
          )
        },
        end() {
          const w = writing
          if (!w) return
          // Stopped midway: the lines written so far stay.
          if (w.pending !== null) applyWrite(w.pending, false)
          stopWriting()
        },
      })
    }
    return () => {
      gone = true
      stopWriting()
      writer?.(null)
      v.destroy()
      undoManager.destroy()
      editor.current = null
      setUndo(null)
    }
  }, [text, label, placeholder, writer])

  // A change of language (task names) or of card kind (cloze read or not) redraws the text, not the editor.
  useEffect(() => {
    const last = configured.current
    if (last.taskLabel === taskLabel && last.cloze === cloze) return
    configured.current = { taskLabel, cloze }
    editor.current?.dispatch({
      effects: mode.current.reconfigure(view(sourceNow.current, { task: taskLabel }, { cloze }, actions.current)),
    })
  }, [taskLabel, cloze])

  // The editor is created once per text: the photos' URLs reach it as an effect whenever they load.
  useEffect(() => {
    const v = editor.current
    if (!v) return
    const urls = new Map<string, string>()
    for (const id of blobIdsIn(current)) {
      const url = resolveBlob?.(id)
      if (url) urls.set(id, url)
    }
    // Most keystrokes leave the photos as they were: the text is then redrawn once, not twice.
    const shown = v.state.field(photoUrls)
    if (shown.size === urls.size && [...urls].every(([id, url]) => shown.get(id) === url)) return
    v.dispatch({ effects: setPhotoUrls.of(urls) })
  }, [current, resolveBlob])

  const showSource = (next: boolean) => {
    setSource(next)
    writeShowMarkdown(next)
    setEditing(null)
    editor.current?.dispatch({
      effects: mode.current.reconfigure(view(next, labels.current, { cloze }, actions.current)),
    })
  }

  const format = (f: Format) => {
    const v = editor.current
    if (v) commands[f](v)
  }

  /** Replaces `from`–`to` with `insert`, the caret after it, and gives the text the focus back. */
  const write = (from: number, to: number, insert: string) => {
    const v = editor.current
    setEditing(null)
    if (!v) return
    v.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      scrollIntoView: true,
      userEvent: 'input.format',
    })
    v.focus()
  }

  const close = () => {
    setEditing(null)
    editor.current?.focus()
  }

  const addPhotos = (files: File[]) => {
    const where = photos
    const v = editor.current
    if (!where || !v || files.length === 0) return
    setPhotoFailed(false)
    capturePhotos(rt, where, files, untitled).then(
      (r) => {
        setPhotoFailed(r.failed.length > 0)
        const refs = r.ids.flatMap((id, i) => {
          const blobId = r.blobIds[i]
          const photo = getPhoto(rt.ws, id)
          return blobId === undefined ? [] : [photoMarkdown(blobId, photo ? photoLabel(photo) : '')]
        })
        const ed = editor.current
        if (!ed || refs.length === 0) return
        // Each photo on a line of its own, under the caret's line.
        const line = ed.state.doc.lineAt(ed.state.selection.main.head)
        const empty = line.text.trim() === ''
        const insert = `${empty ? '' : '\n\n'}${refs.join('\n\n')}`
        write(empty ? line.from : line.to, line.to, insert)
      },
      (e: unknown) => {
        noteError('photos.capture', e)
        setPhotoFailed(true)
      },
    )
  }

  addPhotosNow.current = photos === undefined ? null : addPhotos

  return (
    <div className={styles.frame}>
      <Toolbar
        source={source}
        photo={photos !== undefined}
        cloze={cloze}
        live={{
          onSource: showSource,
          onFormat: format,
          onPhoto: () => picker.current?.click(),
          active,
          history: <UndoButtons undo={undo} />,
        }}
      />
      {photos !== undefined && (
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            addPhotos([...(e.target.files ?? [])])
            e.target.value = ''
          }}
        />
      )}
      {photoFailed && (
        <p className={styles.failed} role="alert">
          {t('common.edPhotoFailed')}
        </p>
      )}
      <div ref={host} className={styles.host} />
      {editing?.kind === 'link' && (
        <LinkPopover
          anchor={editing.anchor}
          url={editing.url}
          text={editing.text}
          focus={editing.focus}
          onClose={close}
          onRemove={
            editing.existing
              ? () => {
                  const v = editor.current
                  const link = v ? linkAt(v.state, editing.from) : null
                  if (v && link) write(link.from, link.to, v.state.doc.sliceString(link.textFrom, link.textTo))
                }
              : null
          }
          onApply={(url, label) => {
            const v = editor.current
            if (!v) return
            if (editing.existing) {
              const link = linkAt(v.state, editing.from)
              if (link) write(link.textTo, link.to, `](${linkAddress(url)})`)
            } else if (editing.text === null) {
              const selected = v.state.doc.sliceString(editing.from, editing.to)
              write(editing.from, editing.to, `[${selected}](${linkAddress(url)})`)
            } else write(editing.from, editing.to, linkMarkdown(label, url))
          }}
        />
      )}
      {editing?.kind === 'math' && (
        <MathPopover
          anchor={editing.anchor}
          latex={editing.latex}
          block={editing.block}
          onClose={close}
          onApply={(latex) => write(editing.from, editing.to, mathMarkdown(latex, editing.block))}
        />
      )}
      {editing?.kind === 'table' && (
        <TablePopover
          anchor={editing.anchor}
          rows={editing.rows}
          onClose={close}
          onApply={(rows) => {
            const v = editor.current
            if (!v) return
            const md = tableMarkdown(rows)
            if (editing.existing) {
              write(editing.from, editing.to, md)
              return
            }
            // Blank lines set it apart: text right above or below would be read into the table.
            const { doc } = v.state
            const line = doc.lineAt(editing.to)
            const next = line.number < doc.lines ? doc.line(line.number + 1) : null
            const before = editing.from === editing.to && line.text.trim() !== '' ? '\n\n' : ''
            const after = next && next.text.trim() !== '' ? '\n' : ''
            write(editing.from, editing.to, `${before}${md}${after}`)
          }}
        />
      )}
    </div>
  )
}

function UndoButtons({ undo }: { undo: Y.UndoManager | null }) {
  const t = useT()
  const subscribe = useCallback(
    (fn: () => void) => {
      if (!undo) return () => {}
      undo.on('stack-item-added', fn)
      undo.on('stack-item-popped', fn)
      undo.on('stack-cleared', fn)
      return () => {
        undo.off('stack-item-added', fn)
        undo.off('stack-item-popped', fn)
        undo.off('stack-cleared', fn)
      }
    },
    [undo],
  )
  const canUndo = useSyncExternalStore(subscribe, () => undo?.canUndo() ?? false)
  const canRedo = useSyncExternalStore(subscribe, () => undo?.canRedo() ?? false)
  return (
    <div className={styles.group}>
      <IconButton icon={Undo2} label={t('common.undo')} disabled={!canUndo} onClick={() => undo?.undo()} />
      <IconButton icon={Redo2} label={t('common.redo')} disabled={!canRedo} onClick={() => undo?.redo()} />
    </div>
  )
}
