/**
 * The parley round panel for pi, and the only module that touches the host's terminal UI: a pi-tui
 * component that `ctx.ui.custom()` shows as a bottom overlay over the editor and widgets. The adapter sees it only through
 * `PanelSurface` and `loadPanelSurface`, so a host with another UI replaces this one module. pi-tui
 * is imported at run time (types only here), so a host without it still loads parley and answers
 * `unavailable`. Card state, keys and answer values come from the shared card state machine
 * (`shared/tui-state.ts`), so every kind behaves as in the OpenCode panel. pi has no side panel,
 * clipboard paste or copy, so `f`, `y` and `ctrl+v` are not bound.
 */

import type { Component, Editor, EditorTheme, Focusable, TUI } from "@earendil-works/pi-tui"
import type { FileValue, SubmittedAnswer } from "../shared/answers.ts"
import { visibleQuestions } from "../shared/conditions.ts"
import { optionLabel, type Question, sliderBounds, sliderText } from "../shared/questions.ts"
import type { RoundView } from "../shared/rounds.ts"
import { isStructured, structuredSummary } from "../shared/structured.ts"
import { calendarText, structuredRows, structuredRowText, structuredSetText, structuredStep } from "../shared/structured-ui.ts"
import {
  type Arrow,
  accept,
  acceptsPath,
  applyCompletion,
  arrowAction,
  badge,
  choose,
  completionQuery,
  countdown,
  type Draft,
  draftFromAnswer,
  editable,
  editText,
  enterIsNewline,
  initialDraft,
  kindKeys,
  moveCursor,
  parseSlider,
  rankMove,
  rankPaths,
  rows,
  setFiles,
  setNote,
  setText,
  sliderBar,
  step,
  submissions,
  toggleDefer,
} from "../shared/tui-state.ts"

/** The theme colours the panel uses; pi's `Theme` provides them. */
export type Tone = "accent" | "muted" | "dim" | "text" | "success" | "warning" | "error" | "border" | "toolDiffAdded" | "toolDiffRemoved"

export interface PanelTheme {
  fg(color: Tone, text: string): string
  bold(text: string): string
}

/** Edits that outlive the panel: minimising and reopening a round keeps them. */
export interface PanelState {
  readonly drafts: Map<string, Draft>
  focus: number
}

export const newPanelState = (): PanelState => ({ drafts: new Map(), focus: 0 })

export interface PanelHost {
  /** The round as it is now, or undefined once it closed. */
  readonly round: () => RoundView | undefined
  /** Submits the round. Returns the problems that kept it open; none means it closed. */
  readonly submit: (answers: SubmittedAnswer[]) => readonly string[]
  readonly dismiss: () => void
  /** Hides the panel; the round stays open. */
  readonly minimise: () => void
  /** Reads the files a path field names. Throws with a message for the user. */
  readonly readFiles: (text: string) => FileValue[]
  /** Completion candidates for the path being typed. */
  readonly findPaths: (text: string) => string[]
  readonly now: () => number
}

type Field = "note" | "text"

/** The terminal the panel lays out for: pi's TUI, or a stand-in in tests. */
export type PanelTui = Pick<TUI, "requestRender"> & { readonly terminal: { readonly rows: number } }

const PI_FILE_KEYS: Partial<Record<Question["kind"], string>> = {
  ask_image: "e type a path (tab completes)",
  ask_file: "e type paths (tab completes)",
}

const COMPLETING = new Set(["ask_image", "ask_file", "path", "tags"])

/** The pi-tui members the panel uses. `loadPanelSurface` imports them at run time, so a host without them still loads parley. */
export type TuiKit = Pick<typeof import("@earendil-works/pi-tui"), "Editor" | "parseKey" | "truncateToWidth" | "wrapTextWithAnsi">

/** pi-tui's `CURSOR_MARKER`: where a focused editor puts the hardware cursor. Copied, as pi-tui is imported at run time. */
const CURSOR_MARKER = "\x1b_pi:c\x07"

/** Kinds whose answer rows mark the recommendation with ★, so a compact card can leave out the “Recommended” line. */
const STARRED_KINDS: ReadonlySet<string> = new Set(["pick_one", "show_options", "pick_many", "confirm", "thumbs", "review", "show_diff", "emoji_react"])

/**
 * How many of `total` lines a window of `room` rows shows from line `top`: with `markers`, a “more above” row when
 * `top` is past the start, and a “more below” row when lines are left after the window.
 */
export function windowRows(total: number, room: number, top: number, markers: boolean): number {
  if (!markers) return Math.min(room, total - top)
  const above = top > 0 ? 1 : 0
  const rest = room - above
  return top + rest >= total ? total - top : Math.max(1, rest - 1)
}

/**
 * The first line a window of `room` rows over `total` lines starts at. It keeps the focused card [start, end) whole
 * when the card fits, moving as little as possible from `current`; otherwise it starts at the card, then moves just
 * far enough to show the `span` rows from `anchor` (the editor cursor, the active answer or the material page), or
 * at least the anchor row itself.
 */
export function windowTop(
  total: number,
  room: number,
  current: number,
  start: number,
  end: number,
  anchor = -1,
  span = 1,
  markers = true,
): number {
  const last = Math.max(0, total - 1)
  const shows = (top: number, from: number, to: number) => from >= top && to <= top + windowRows(total, room, top, markers)
  const nearest = (from: number, to: number) => {
    let best: number | undefined
    for (let top = 0; top <= Math.min(from, last); top++)
      if (shows(top, from, to) && (best === undefined || Math.abs(top - current) < Math.abs(best - current))) best = top
    return best
  }
  const whole = nearest(start, end)
  if (whole !== undefined) return whole
  if (anchor < 0 || shows(start, anchor, anchor + span)) return Math.min(start, last)
  for (let top = start; top <= Math.min(anchor, last); top++) if (shows(top, anchor, anchor + span)) return top
  for (let top = start; top <= Math.min(anchor, last); top++) if (shows(top, anchor, anchor + 1)) return top
  return Math.min(anchor, last)
}

/** The rows around the cards: the top border, the title, errors, key hints and the bottom border. */
export interface Chrome {
  readonly border: string
  readonly title: readonly string[]
  readonly errors: readonly string[]
  /** The last error on one line from its start, where its reason is, for a terminal too short for `errors`. */
  readonly shortErrors?: readonly string[]
  readonly hints: readonly string[]
  /** The hints in one short form, for a terminal too short for `hints`. */
  readonly shortHints: readonly string[]
}

/**
 * The header and footer rows for a terminal of `rows` rows, leaving at least `minBody` rows for the cards. A short
 * terminal gives up, in turn: the blank rows; all but the first title line, the last error line and the short hints;
 * then both borders. When even that does not fit, the most compact form is returned.
 */
export function fitChrome(rows: number, chrome: Chrome, minBody = 3): { head: string[]; tail: string[] } {
  const { border, title, errors, hints, shortHints } = chrome
  const firstTitle = title.slice(0, 1)
  const lastError = chrome.shortErrors ?? errors.slice(-1)
  const levels = [
    { head: [border, ...title, ""], tail: [...errors, "", ...hints, border] },
    { head: [border, ...title], tail: [...errors, ...hints, border] },
    { head: [border, ...firstTitle], tail: [...errors, ...shortHints, border] },
    { head: [...firstTitle], tail: [...errors, ...shortHints] },
    { head: [border, ...firstTitle], tail: [...lastError, ...shortHints, border] },
    { head: [...firstTitle], tail: [...lastError, ...shortHints] },
  ]
  const fits = levels.find((level) => rows - level.head.length - level.tail.length >= minBody)
  return fits ?? (levels.at(-1) as { head: string[]; tail: string[] })
}

/** `parseKey` names shift+letter by the capital letter; the panel's bindings use `shift+<letter>`. */
export function keyName(parse: TuiKit["parseKey"], data: string): string | undefined {
  const key = parse(data)
  return key !== undefined && /^[A-Z]$/.test(key) ? `shift+${key.toLowerCase()}` : key
}

/** The hint line under the round: the focused card's own keys, then the shared ones. */
export function panelHints(question: Question | undefined, single: boolean, editing?: { field: Field; enterSaves: boolean; suggestions: boolean }) {
  if (editing) {
    const enter = editing.enterSaves ? "enter save · shift+enter newline" : "enter newline"
    const paths = editing.field === "text" && question && COMPLETING.has(question.kind) ? (editing.suggestions ? " · ↑/↓ suggestion · tab complete" : " · tab complete") : ""
    return `${enter}${paths} · esc done · ctrl+s submit`
  }
  const own = question ? (PI_FILE_KEYS[question.kind] ?? kindKeys(question)) : ""
  const shared = single
    ? "enter submit · a accept · n note · d defer · esc minimise · D dismiss"
    : "tab/j/k question · a accept · n note · d defer · ctrl+s submit · esc minimise · D dismiss"
  return own === "" ? shared : `${own} · ${shared}`
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

/** The keys the panel reads itself while an answer or note editor is open. */
const EDIT_KEYS = new Set(["escape", "ctrl+s", "ctrl+enter", "enter", "shift+enter", "tab", "up", "down"])

const codeLines = (code: string) => code.split("\n").map((line) => `  ${line}`)

export class ParleyPanel implements Component, Focusable {
  /** pi's fullscreen renderer gives pgup/pgdn to the transcript unless the focused component captures them. */
  readonly capturesViewportInput = true
  #focused = false
  /**
   * Whether pi has focused the panel since it opened. A panel that had focus and lost it to a newer dialog draws
   * nothing, so its full-width overlay does not cover that dialog; pi gives the focus back when the dialog closes.
   */
  #everFocused = false
  /** While rendering: the focused card is taller than its window, so it drops its optional lines. */
  #compact = false
  #editing: { readonly id: string; readonly field: Field } | undefined
  #editor: Editor | undefined
  #errors: readonly string[] = []
  #confirming = false
  #suggestions: string[] = []
  #selected = 0
  #scroll = 0
  /** The first body line shown when the stacked cards are taller than the panel. */
  #top = 0
  /** While rendering: the body line of the focused card's active answer row, and how to read the body's length. */
  #activeRow = -1
  /** While rendering: the body line where the focused card's material page starts, the anchor while paging. */
  #materialRow = -1
  /** The rows of the card window in the last layout; the focused card's material page fits inside it. */
  #cardRows = 8
  /** Whether the last key paged the card's material: the window then follows the material, not the answer row. */
  #paging = false
  /** Whether the last key was pgup at the material's start: the window then shows the card from its heading. */
  #headTop = false
  #bodyLength: () => number = () => 0
  #cache: { width: number; rows: number; lines: string[] } | undefined
  readonly #timer: ReturnType<typeof setInterval>

  constructor(
    readonly kit: TuiKit,
    readonly tui: PanelTui,
    readonly theme: PanelTheme,
    readonly host: PanelHost,
    readonly state: PanelState = newPanelState(),
  ) {
    // The countdown ticks in the last ten minutes before the round closes.
    this.#timer = setInterval(() => {
      if (countdown(this.#remaining()) !== undefined) this.refresh()
    }, 1000)
    this.#timer.unref?.()
  }

  /** Whether an answer or note editor is open. */
  get editing() {
    return this.#editing !== undefined
  }
  get focused() {
    return this.#focused
  }

  set focused(value: boolean) {
    if (value) this.#everFocused = true
    if (value !== this.#focused) this.#cache = undefined
    this.#focused = value
    if (this.#editor) this.#editor.focused = value
  }

  /** Redraws with the round's current state (questions joined, deadline moved). */
  refresh() {
    this.#cache = undefined
    this.tui.requestRender()
  }

  invalidate() {
    this.#cache = undefined
    this.#editor?.invalidate()
  }

  dispose() {
    clearInterval(this.#timer)
  }

  // State

  #remaining() {
    const deadline = this.host.round()?.deadline
    return deadline === undefined ? undefined : Math.max(0, Math.ceil((deadline - this.host.now()) / 1000))
  }

  #draft(question: Question): Draft {
    let draft = this.state.drafts.get(question.id)
    if (!draft) {
      const answer = this.host.round()?.answers.find((candidate) => candidate.id === question.id)
      draft = answer ? draftFromAnswer(question, answer) : initialDraft(question)
      this.state.drafts.set(question.id, draft)
    }
    return draft
  }

  /** The questions the user sees: conditional ones only once the answer they wait on matches. */
  #questions(): Question[] {
    const all = this.host.round()?.questions ?? []
    for (const question of all) this.#draft(question)
    const visible = visibleQuestions(all, (id) => {
      const draft = this.state.drafts.get(id)
      return draft?.status === "answered" || draft?.status === "accepted" ? draft.value : undefined
    })
    if (this.state.focus >= visible.length) this.state.focus = Math.max(0, visible.length - 1)
    return visible
  }

  #current(): Question | undefined {
    return this.#questions()[this.state.focus]
  }

  #update(fn: (question: Question, draft: Draft) => Draft) {
    const question = this.#current()
    if (!question) return
    this.state.drafts.set(question.id, fn(question, this.#draft(question)))
    this.#errors = []
  }

  #moveCard(delta: number) {
    const count = this.#questions().length
    if (count === 0) return
    this.state.focus = (this.state.focus + delta + count) % count
    this.#scroll = 0
  }

  #arrow(key: Arrow, single: boolean) {
    const question = this.#current()
    const action = question ? arrowAction(question, key) : undefined
    if (!action) return
    if (action.kind === "question") {
      if (!single) this.#moveCard(action.delta)
    } else if (action.kind === "cursor") this.#update((q, d) => moveCursor(q, d, action.delta))
    else this.#update((q, d) => step(q, d, action.delta))
  }

  #startEdit(field: Field) {
    const question = this.#current()
    if (!question || (field === "text" && !editable(question))) return
    const draft = this.#draft(question)
    const editor = new this.kit.Editor(this.tui as TUI, this.#editorTheme())
    editor.setText(field === "note" ? draft.note : editText(question, draft))
    editor.focused = this.#focused
    editor.onSubmit = (text) => this.#finishEdit(text)
    this.#editor = editor
    this.#editing = { id: question.id, field }
    this.#suggestions = []
  }

  #editorTheme(): EditorTheme {
    const fg = (tone: Tone) => (text: string) => this.theme.fg(tone, text)
    return {
      borderColor: fg("accent"),
      selectList: { selectedPrefix: fg("accent"), selectedText: fg("accent"), description: fg("muted"), scrollInfo: fg("dim"), noMatch: fg("warning") },
    }
  }

  /** Saves the open field into its card. A value the card rejects is reported and the field closes. */
  #finishEdit(text = this.#editor?.getExpandedText() ?? "") {
    const edit = this.#editing
    this.#editing = undefined
    this.#editor = undefined
    this.#suggestions = []
    const question = this.host.round()?.questions.find((candidate) => candidate.id === edit?.id)
    if (!edit || !question) return
    const draft = this.#draft(question)
    const save = (next: Draft) => {
      this.state.drafts.set(question.id, next)
      this.#errors = []
    }
    if (edit.field === "note") return save(setNote(draft, text))
    if (isStructured(question)) {
      const result = structuredSetText(question, draft, text)
      if ("error" in result) this.#errors = [result.error]
      else save(result.draft)
      return
    }
    if (question.kind === "ask_image" || question.kind === "ask_file") {
      try {
        save(setFiles(question, draft, text.trim() === "" ? [] : this.host.readFiles(text), "typed"))
      } catch (error) {
        this.#errors = [error instanceof Error ? error.message : String(error)]
      }
      return
    }
    if (question.kind === "slider") {
      const parsed = parseSlider(question, text)
      if (parsed !== undefined && "error" in parsed) {
        this.#errors = [parsed.error]
        return
      }
    }
    save(setText(question, draft, text))
  }

  #submit() {
    if (this.#editing) this.#finishEdit()
    const questions = this.#questions()
    const drafts = Object.fromEntries(questions.map((question) => [question.id, this.#draft(question)]))
    this.#errors = this.host.submit(submissions(questions, drafts))
  }

  /** Enter on a one-question round: with nothing picked yet it takes the row under the cursor, like a question dialog. */
  #send() {
    const question = this.#current()
    const draft = question ? this.#draft(question) : undefined
    if (question && draft?.status === "unset" && draft.note.trim() === "" && rows(question).length > 0 && question.kind !== "pick_many")
      this.#update((q, d) => choose(q, d))
    this.#submit()
  }

  #lookup() {
    const question = this.host.round()?.questions.find((candidate) => candidate.id === this.#editing?.id)
    const text = this.#editor?.getText() ?? ""
    if (!question || this.#editing?.field !== "text" || !COMPLETING.has(question.kind) || completionQuery(text).query === "") {
      this.#suggestions = []
      return
    }
    const candidates = question.kind === "tags" ? [...(question.config?.suggestions ?? [])] : this.host.findPaths(text)
    this.#suggestions = rankPaths(
      completionQuery(text).query,
      candidates.filter((candidate) => question.kind === "tags" || acceptsPath(question, candidate)),
    )
    this.#selected = 0
  }

  // Input

  /**
   * Whether an open answer or note editor uses `data`: typed text, the editor's own bindings (`tui.editor.*` and
   * `tui.input.*` in `keybindings`) and the panel's editing keys. False when no editor is open.
   */
  editorUses(data: string, keybindings: unknown): boolean {
    if (!this.#editing) return false
    const key = keyName(this.kit.parseKey, data)
    if (key !== undefined && EDIT_KEYS.has(key)) return true
    // Typed or pasted text, which holds no control characters.
    if (![...data].some((char) => (char.codePointAt(0) ?? 0) < 32 || char === "\u007f")) return true
    const manager = keybindings as Partial<Keybindings & { getResolvedBindings(): Record<string, unknown> }> | undefined
    if (typeof manager?.matches !== "function" || typeof manager.getResolvedBindings !== "function") return true
    return Object.keys(manager.getResolvedBindings()).some(
      (id) => (id.startsWith("tui.editor.") || id.startsWith("tui.input.")) && manager.matches?.(data, id) === true,
    )
  }

  /** Handles a key; false when the panel has no use for it, so the surface may pass it on. */
  handleInput(data: string): boolean {
    const key = keyName(this.kit.parseKey, data)
    // pgup/pgdn (or [ and ], for keyboards without page keys) read the card's material; any other key goes back to
    // following the answer row.
    this.#paging = key === "pageUp" || key === "pageDown" || key === "[" || key === "]"
    this.#headTop = false
    if (this.#confirming) {
      this.#confirming = false
      if (key === "y" || key === "enter") {
        this.host.dismiss()
        return true
      }
    } else if (this.#editing) this.#editInput(data, key)
    else {
      const used = this.#cardInput(key)
      if (used !== true) return used === "closed"
    }
    this.refresh()
    return true
  }

  #editInput(data: string, key: string | undefined) {
    const editor = this.#editor
    const edit = this.#editing
    if (!editor || !edit) return
    if (key === "escape") return this.#finishEdit()
    if (key === "ctrl+s" || key === "ctrl+enter") return this.#submit()
    if (this.#suggestions.length > 0 && (key === "up" || key === "down")) {
      const count = this.#suggestions.length
      this.#selected = (this.#selected + (key === "up" ? -1 : 1) + count) % count
      return
    }
    if (key === "tab") {
      const choice = this.#suggestions[this.#selected]
      if (choice !== undefined) {
        editor.setText(applyCompletion(editor.getText(), choice))
        this.#lookup()
      }
      return
    }
    const question = this.host.round()?.questions.find((candidate) => candidate.id === edit.id)
    // Code answers take enter as a new line; ctrl+s or esc saves them.
    if (key === "enter" && question && enterIsNewline(question, edit.field)) editor.handleInput("\x1b\r")
    else editor.handleInput(data)
    if (this.#editing) this.#lookup()
  }

  /** Handles a key on the focused card; false when the panel does not use it, "closed" when it minimised the panel. */
  #cardInput(key: string | undefined): boolean | "closed" {
    const single = (this.host.round()?.questions.length ?? 0) === 1
    switch (key) {
      case "tab":
      case "j":
        if (single) this.#update((q, d) => moveCursor(q, d, 1))
        else this.#moveCard(1)
        return true
      case "shift+tab":
      case "k":
        if (single) this.#update((q, d) => moveCursor(q, d, -1))
        else this.#moveCard(-1)
        return true
      case "up":
      case "down":
      case "left":
      case "right":
        this.#arrow(key, single)
        return true
      case "space":
        this.#update((q, d) => choose(q, d))
        return true
      case "enter":
        if (single) this.#send()
        else this.#update((q, d) => choose(q, d))
        return true
      case "shift+up":
      case "shift+k":
        this.#update((q, d) => rankMove(q, d, -1))
        return true
      case "shift+down":
      case "shift+j":
        this.#update((q, d) => rankMove(q, d, 1))
        return true
      case "shift+left":
      case "shift+right": {
        const question = this.#current()
        if (question?.kind === "date" || question?.kind === "datetime") this.#update((q, d) => structuredStep(q, d, key === "shift+left" ? -1 : 1, true))
        return true
      }
      case "a":
        this.#update(accept)
        return true
      case "d":
        this.#update((q, d) => toggleDefer(d, q))
        return true
      case "n":
        this.#startEdit("note")
        return true
      case "e":
        this.#startEdit("text")
        return true
      case "ctrl+s":
      case "ctrl+enter":
        this.#submit()
        return true
      case "escape":
        this.host.minimise()
        return "closed"
      case "shift+d":
        this.#confirming = true
        return true
      // [ and ] page too: a MacBook keyboard has no page keys, only fn+↑ and fn+↓.
      case "pageUp":
      case "[":
        // Already at the material's start: pgup scrolls the card window up to the card's heading.
        if (this.#scroll === 0) this.#headTop = true
        this.#scroll = Math.max(0, this.#scroll - this.#bodyRows())
        return true
      case "pageDown":
      case "]":
        this.#scroll += this.#bodyRows()
        return true
      default:
        if (key !== undefined && /^[1-9]$/.test(key)) {
          this.#update((q, d) => choose(q, d, Number(key) - 1))
          return true
        }
        return false
    }
  }

  // Rendering

  /** How many lines of the focused card's material show at once, and how far pgup/pgdn move: they fit the card window. */
  #bodyRows() {
    const wanted = Math.max(6, Math.floor(this.tui.terminal.rows * 0.4))
    // Leave the card window room for the heading, both material markers and an answer row.
    return Math.max(1, Math.min(wanted, this.#cardRows - 4))
  }

  /** The terminal rows the panel may fill: it shows as a bottom overlay, so pi's widgets and footer do not take any. */
  #screenRows() {
    return Math.max(1, this.tui.terminal.rows)
  }

  /**
   * The window of `lines` that fits `room` rows and keeps the focused card's range [start, end) in view. When the
   * card is taller than the window, the `span` rows from `cursor` win: the open editor's cursor row and its border,
   * or the active answer row.
   */
  #window(lines: string[], start: number, end: number, room: number, cursor = -1, span = 1): string[] {
    if (lines.length <= room) {
      this.#top = 0
      return lines
    }
    if (room < 3) {
      this.#top = windowTop(lines.length, room, this.#top, start, end, cursor, span, false)
      return lines.slice(this.#top, this.#top + room)
    }
    this.#top = windowTop(lines.length, room, this.#top, start, end, cursor, span, true)
    const rows = windowRows(lines.length, room, this.#top, true)
    const below = lines.length - this.#top - rows
    const dim = (text: string) => this.theme.fg("dim", text)
    return [
      ...(this.#top > 0 ? [dim(`↑ ${plural(this.#top, "more line")} above`)] : []),
      ...lines.slice(this.#top, this.#top + rows),
      ...(below > 0 ? [dim(`↓ ${plural(below, "more line")} below`)] : []),
    ]
  }

  render(width: number): string[] {
    if (this.#cache?.width === width && this.#cache.rows === this.#screenRows()) return this.#cache.lines
    if (this.#everFocused && !this.#focused) return this.#store(Math.max(1, width), [])
    const w = Math.max(1, width)
    const out: string[] = []
    const wrapInto = (into: string[]) => (text: string, indent = "") => {
      for (const line of this.kit.wrapTextWithAnsi(text, Math.max(1, w - indent.length))) into.push(`${indent}${line}`)
    }
    const push = wrapInto(out)
    const t = this.theme
    const view = this.host.round()
    if (!view) {
      push(t.fg("dim", "This parley round has closed."))
      return this.#store(w, out)
    }
    const questions = this.#questions()
    const single = view.questions.length === 1
    const ready = questions.filter((q) => {
      const draft = this.#draft(q)
      return draft.status !== "unset" || draft.note.trim() !== ""
    }).length
    const title = `Parley round ${view.number}${view.title ? ` · ${view.title}` : ""}`
    const status = [countdown(this.#remaining()), `${ready}/${plural(questions.length, "question")} ready`].filter(Boolean).join(" · ")
    const border = t.fg("border", "─".repeat(w))
    const titleLines: string[] = []
    wrapInto(titleLines)(`${t.fg("accent", t.bold(title))}  ${t.fg("muted", status)}`)
    // The header, errors, hints and borders stay on screen; the cards get the rows left over. The chrome compacts
    // until the cards get eight rows, or the focused card's full height up to three quarters of the terminal.
    const chrome = { border, title: titleLines, ...this.#chrome(wrapInto, single) }
    const rows = this.#screenRows()
    const roomFor = ({ head, tail }: { head: string[]; tail: string[] }) => Math.max(1, rows - head.length - tail.length)
    const lay = (room: number) => {
      this.#cardRows = room >= 3 ? room - 2 : room
      return this.#cards(questions, wrapInto, w)
    }
    const scroll = this.#scroll
    this.#compact = false
    let fit = fitChrome(rows, chrome, 8)
    let cards = lay(roomFor(fit))
    const focusedRows = cards.end - cards.start + (cards.body.length > cards.end - cards.start ? 2 : 0)
    const roomier = fitChrome(rows, chrome, Math.max(3, Math.min(focusedRows, Math.floor(rows * 0.75))))
    if (roomFor(roomier) !== roomFor(fit)) {
      fit = roomier
      this.#scroll = scroll
      cards = lay(roomFor(fit))
    }
    // Still too tall: the focused card drops its optional lines so its heading and prompt stay with the answers.
    if (cards.end - cards.start > this.#cardRows) {
      this.#compact = true
      this.#scroll = scroll
      cards = lay(roomFor(fit))
    }
    const { head, tail } = fit
    const { body, start, end } = cards
    out.push(...head)
    // The open editor's cursor and the row under it (the editor's border), else while paging the material page, else
    // the row the arrow keys are on, must stay on screen.
    const cursorLine = body.findIndex((line) => line.includes(CURSOR_MARKER))
    const [anchor, span] =
      cursorLine >= 0
        ? [cursorLine, 2]
        : this.#headTop
          ? [start, 1]
          : this.#paging && this.#materialRow >= 0
            ? [this.#materialRow, this.#bodyRows()]
            : [this.#activeRow, 1]
    out.push(...this.#window(body, start, end, roomFor(fit), anchor, span), ...tail)
    return this.#store(w, out)
  }

  /** Every visible card, stacked like the OpenCode panel, so the user sees the whole round before submitting. */
  #cards(questions: readonly Question[], wrapInto: (into: string[]) => (text: string, indent?: string) => void, w: number) {
    const body: string[] = []
    this.#activeRow = -1
    this.#materialRow = -1
    this.#bodyLength = () => body.length
    const bodyPush = wrapInto(body)
    let start = 0
    let end = 0
    questions.forEach((question, index) => {
      if (index > 0) body.push("")
      const focused = index === this.state.focus
      if (focused) start = body.length
      this.#card(question, index, focused, bodyPush, body, w)
      if (focused) end = body.length
    })
    return { body, start, end }
  }

  /** The wrapped error lines, the hint (or dismiss-confirmation) lines, and a one-line form of them for short terminals. */
  #chrome(wrapInto: (into: string[]) => (text: string) => void, single: boolean) {
    const t = this.theme
    const errors: string[] = []
    for (const error of this.#errors) wrapInto(errors)(t.fg("error", `! ${error}`))
    const last = this.#errors.at(-1)
    const shortErrors = last === undefined ? [] : [t.fg("error", `! ${last.replace(/\s+/g, " ")}`)]
    const hints: string[] = []
    const shortHints: string[] = []
    if (this.#confirming) {
      wrapInto(hints)(t.fg("warning", "Dismiss this round? The agent gets a cancelled result for every question. y dismiss · any other key keeps it"))
      wrapInto(shortHints)(t.fg("warning", "Dismiss? y dismiss · other key keeps"))
      return { errors, shortErrors, hints, shortHints }
    }
    const editing = this.#editing
    const question = this.#current()
    const text = panelHints(
      question,
      single,
      editing && question
        ? { field: editing.field, enterSaves: !enterIsNewline(question, editing.field), suggestions: this.#suggestions.length > 0 }
        : undefined,
    )
    wrapInto(hints)(t.fg("dim", text))
    // The one-line form leads with the submit key, so a cut line still says how to finish the round.
    const parts = text.split(" · ")
    const submit = parts.filter((part) => part.includes("submit"))
    const short = [...submit, ...parts.filter((part) => !part.includes("submit"))].join(" · ")
    return { errors, shortErrors, hints, shortHints: [t.fg("dim", short)] }
  }

  #store(width: number, lines: string[]) {
    const fitted = lines.map((line) => this.kit.truncateToWidth(line, width))
    this.#cache = { width, rows: this.#screenRows(), lines: fitted }
    return fitted
  }

  /** The material a card shows above its answer rows, scrolled with pgup/pgdn when it is long. */
  #material(q: Question, width: number): string[] {
    const t = this.theme
    const lines: string[] = []
    const add = (text: string, tone: Tone = "text") => {
      for (const line of text.split("\n")) for (const wrapped of this.kit.wrapTextWithAnsi(t.fg(tone, line), Math.max(1, width - 1))) lines.push(` ${wrapped}`)
    }
    if (q.body) add(q.body)
    if (q.kind === "review") {
      if (q.markdown) add(q.markdown)
      for (const section of q.sections ?? []) {
        add(t.bold(section.title), "accent")
        add(section.content)
      }
    }
    if (q.kind === "show_diff")
      for (const line of (q.diff ?? "").split("\n"))
        add(line, line.startsWith("+") && !line.startsWith("+++") ? "toolDiffAdded" : line.startsWith("-") && !line.startsWith("---") ? "toolDiffRemoved" : "muted")
    return lines
  }

  #card(q: Question, index: number, focused: boolean, push: (text: string, indent?: string) => void, out: string[], width: number) {
    const t = this.theme
    const draft = this.#draft(q)
    const heading = `Q${index + 1} ${q.title}`
    push(
      `${focused ? t.fg("accent", t.bold(`▶ ${heading}`)) : t.fg("muted", `  ${heading}`)}  ${t.fg(draft.status === "deferred" ? "warning" : "muted", badge(draft, q))}`,
    )
    if ((q.depends_on?.length ?? 0) > 0) push(t.fg("dim", `after: ${q.depends_on?.join(", ")}`))
    const compact = focused && this.#compact
    const material = this.#material(q, width)
    // A compact card pages its rationale with its material, so the answer rows stay close to the heading.
    if (compact && q.rationale)
      for (const line of this.kit.wrapTextWithAnsi(t.fg("muted", `Why: ${q.rationale}`), Math.max(1, width))) material.push(line)
    // Only the focused card scrolls its material; the others show its start.
    const room = focused ? this.#bodyRows() : 3
    if (material.length > room) {
      const scroll = focused ? Math.min(this.#scroll, material.length - room) : 0
      if (focused) this.#scroll = scroll
      if (scroll > 0) push(t.fg("dim", `↑ ${plural(scroll, "more line")} (pgup or [)`))
      if (focused) this.#materialRow = this.#bodyLength()
      out.push(...material.slice(scroll, scroll + room))
      const below = material.length - scroll - room
      if (below > 0) push(t.fg("dim", focused ? `↓ ${plural(below, "more line")} (pgdn or ])` : `… ${plural(below, "more line")} (tab to read)`))
    } else {
      if (focused) this.#scroll = 0
      out.push(...material)
    }
    const recommended = this.#recommended(q)
    // A compact card leaves out what its answer rows already show (★).
    if (recommended !== undefined && !(compact && STARRED_KINDS.has(q.kind))) push(t.fg("success", `★ Recommended: ${recommended}`))
    if (q.kind === "ask_code" && typeof q.recommended === "string" && editText(q, draft) !== q.recommended) {
      push(t.fg("success", "★ Recommended:"))
      for (const line of codeLines(q.recommended)) push(t.fg("muted", line))
    }
    if (q.rationale && !compact) push(t.fg("muted", `Why: ${q.rationale}`))
    if (!compact) out.push("")
    this.#body(q, draft, focused, push, out, width)
    if (this.#editing?.id === q.id && this.#editing.field === "note") {
      push(t.fg("muted", "Note:"))
      this.#editorLines(out, width)
    } else if (draft.note.trim() !== "") push(t.fg("muted", `Note: ${draft.note}`))
  }

  #recommended(q: Question): string | undefined {
    const rec = q.recommended
    if (rec === undefined || q.kind === "ask_code") return undefined
    if (q.kind === "slider" && typeof rec === "number") return sliderText(q, rec)
    if (Array.isArray(rec)) return rec.map((id) => optionLabel(q, String(id))).join(", ")
    if (typeof rec === "object") return isStructured(q) ? structuredSummary(q, rec) : JSON.stringify(rec)
    if (typeof rec === "string" && (q.options?.length ?? 0) > 0) return optionLabel(q, rec)
    return String(rec)
  }

  #editorLines(out: string[], width: number) {
    for (const line of this.#editor?.render(Math.max(1, width - 2)) ?? []) out.push(` ${line}`)
  }

  #row(push: (text: string) => void, cursor: boolean, marker: string, label: string, extra?: { description?: string | undefined; recommended?: boolean }) {
    const t = this.theme
    const head = `${cursor ? t.fg("accent", "›") : " "} ${marker}${marker === "" ? "" : " "}${cursor ? t.bold(label) : label}`
    const star = extra?.recommended ? ` ${t.fg("success", "★")}` : ""
    const description = extra?.description ? `  ${t.fg("dim", extra.description)}` : ""
    if (cursor) this.#activeRow = this.#bodyLength()
    push(`${head}${star}${description}`)
  }

  /** The editable value line: the open editor, or the saved text after its label. */
  #field(q: Question, draft: Draft, label: string, placeholder: string, out: string[], push: (text: string, indent?: string) => void, width: number) {
    const t = this.theme
    if (this.#editing?.id === q.id && this.#editing.field === "text") {
      push(t.fg("dim", `${label}:`))
      this.#editorLines(out, width)
      for (const [index, candidate] of this.#suggestions.entries())
        push(index === this.#selected ? t.fg("accent", `› ${candidate}`) : t.fg("muted", `  ${candidate}`), "  ")
      return
    }
    const shown = q.kind === "slider" ? ((draft.value as { other?: string } | undefined)?.other ?? "") : editText(q, draft)
    if (shown === "") push(`${t.fg("dim", `${label}:`)} ${t.fg("dim", placeholder)}`)
    else if (q.kind === "ask_code") {
      push(t.fg("dim", `${label}:`))
      for (const line of codeLines(shown)) push(line)
    } else push(`${t.fg("dim", `${label}:`)} ${q.kind === "slider" ? `other: ${shown}` : shown}`)
  }

  #body(q: Question, draft: Draft, focused: boolean, push: (text: string, indent?: string) => void, out: string[], width: number) {
    const t = this.theme
    const value = draft.value as Record<string, unknown> | undefined
    const cursorAt = (index: number) => focused && draft.cursor === index
    const isRec = (id: string) => (Array.isArray(q.recommended) ? q.recommended.includes(id) : q.recommended === id)
    if (isStructured(q)) {
      if (q.kind === "date" || q.kind === "datetime") for (const line of calendarText(String(value?.value ?? "")).split("\n")) push(t.fg("muted", line), " ")
      structuredRows(q).forEach((row, index) => {
        this.#row(push, cursorAt(index), "", `${row.label}: ${structuredRowText(q, draft, row.id)}`)
      })
      if (q.kind === "allocate") {
        const total = Object.values((value?.allocations as Record<string, number> | undefined) ?? {}).reduce((sum, n) => sum + n, 0)
        push(t.fg("dim", `Total: ${total} / ${q.config?.total ?? 100} ${q.unit ?? "points"}`))
      }
      if (q.kind === "tags" || q.kind === "colour") push(structuredSummary(q, value))
      if (editable(q)) this.#field(q, draft, "value (e)", q.placeholder ?? "type the selected value", out, push, width)
      return
    }
    switch (q.kind) {
      case "pick_one":
      case "pick_many":
        ;(q.options ?? []).forEach((option, index) => {
          const selected = value?.selected
          const picked = Array.isArray(selected) ? selected.includes(option.id) : selected === option.id
          const marker = q.kind === "pick_many" ? (picked ? "[x]" : "[ ]") : picked ? "(•)" : "( )"
          this.#row(push, cursorAt(index), marker, `${index + 1}. ${option.label}`, { description: option.description, recommended: isRec(option.id) })
        })
        if (editable(q)) this.#field(q, draft, "other (e)", "type your own answer", out, push, width)
        return
      case "show_options":
        ;(q.options ?? []).forEach((option, index) => {
          const picked = value?.selected === option.id
          this.#row(push, cursorAt(index), picked ? "(•)" : "( )", `${index + 1}. ${option.label}`, { recommended: isRec(option.id) })
          if (option.description) push(t.fg("muted", option.description), "      ")
          for (const pro of option.pros ?? []) push(t.fg("success", `+ ${pro}`), "      ")
          for (const con of option.cons ?? []) push(t.fg("error", `− ${con}`), "      ")
        })
        return
      case "emoji_react": {
        const emojis = rows(q)
        const strip = emojis
          .map((emoji, index) => {
            const picked = value?.emoji === emoji
            const cell = `${picked ? "(•)" : "( )"} ${emoji}${q.recommended === emoji ? "★" : ""}`
            return cursorAt(index) ? t.fg("accent", `›${cell}`) : ` ${cell}`
          })
          .join("  ")
        // Wrapped here, so the window can follow the wrapped line that holds the arrow keys' emoji.
        const wrapped = this.kit.wrapTextWithAnsi(strip, Math.max(1, width))
        const selected = wrapped.findIndex((line) => line.includes("›"))
        if (focused) this.#activeRow = this.#bodyLength() + Math.max(0, selected)
        out.push(...wrapped)
        return
      }
      case "confirm":
      case "thumbs":
      case "review":
      case "show_diff":
        rows(q).forEach((id, index) => {
          const picked = value?.choice === id || value?.decision === id
          const label =
            q.kind === "confirm" ? (id === "yes" ? (q.yes_label ?? "Yes") : (q.no_label ?? "No")) : q.kind === "thumbs" ? (id === "up" ? "👍 up" : "👎 down") : id === "approve" ? "Approve" : "Request changes"
          this.#row(push, cursorAt(index), picked ? "(•)" : "( )", label, { recommended: q.recommended === id })
        })
        if (q.kind === "review" || q.kind === "show_diff") this.#field(q, draft, "feedback (e)", "what should change?", out, push, width)
        return
      case "rank": {
        const order = (value?.order as string[] | undefined) ?? rows(q)
        order.forEach((id, index) => {
          this.#row(push, cursorAt(index), `${index + 1}.`, optionLabel(q, id), { description: q.options?.find((option) => option.id === id)?.description })
        })
        return
      }
      case "slider": {
        const bounds = sliderBounds(q)
        const current = (value?.value as number | undefined) ?? bounds.min
        push(`${sliderBar(q, current)} ${sliderText(q, current)}`, " ")
        push(t.fg("dim", `${q.labels?.min ?? bounds.min} … ${q.labels?.mid ? `${q.labels.mid} … ` : ""}${q.labels?.max ?? bounds.max}`), " ")
        this.#field(q, draft, q.allow_other === true ? "value or other (e)" : "value (e)", `${bounds.min}–${bounds.max}`, out, push, width)
        return
      }
      case "rate": {
        const bounds = sliderBounds(q)
        ;(q.options ?? []).forEach((option, index) => {
          const rating = (value?.ratings as Record<string, number> | undefined)?.[option.id]
          const count = bounds.max - bounds.min + 1
          const filled = rating === undefined ? 0 : rating - bounds.min + 1
          const stars = count <= 10 ? `${"★".repeat(filled)}${"☆".repeat(count - filled)}` : String(rating ?? "–")
          this.#row(push, cursorAt(index), stars, option.label, { description: option.description })
        })
        return
      }
      case "ask_text":
        this.#field(q, draft, "answer (e)", q.placeholder ?? "type your answer", out, push, width)
        return
      case "ask_code":
        this.#field(q, draft, `code${q.language ? ` (${q.language})` : ""} (e)`, q.placeholder ?? "write the code", out, push, width)
        return
      case "ask_image":
      case "ask_file":
        for (const file of ((value?.files as FileValue[] | undefined) ?? []) as FileValue[]) push(`📎 ${file.name} (${file.mime}, ${file.size} B)`, " ")
        this.#field(q, draft, q.multiple ? "paths, comma or line separated (e)" : "path (e)", q.kind === "ask_image" ? "screenshot.png" : "./path/to/file", out, push, width)
        return
    }
  }
}

// The host surface: the one place parley calls `ctx.ui.custom()`. A host whose UI differs replaces this
// module with its own `loadPanelSurface`; the adapter depends only on `PanelSurface`.

/** What the adapter hands a surface to show one round. */
export interface PanelRequest {
  /** The round and what the user's keys do to it; the surface adds minimising. */
  readonly host: Omit<PanelHost, "minimise">
  readonly state: PanelState
  /** Why pi is blocked while the panel shows, for terminals that report program status. */
  readonly label: string
  /** Runs once when the panel goes away: `shown` is false when the host never showed it. */
  readonly onGone: (shown: boolean) => void
}

/** A shown panel, as the adapter drives it. */
export interface OpenPanel {
  /** Redraws with the round's current state. */
  refresh(): void
  /** Takes the panel down; `onGone` follows. */
  close(): void
}

export interface PanelSurface {
  /** Shows a round through the host UI `ui`, or returns undefined when that UI cannot show one. */
  open(ui: unknown, request: PanelRequest): OpenPanel | undefined
}

type Custom = (
  factory: (tui: PanelTui & OverlayHost & Viewport, theme: PanelTheme, keybindings: unknown, done: (result: undefined) => void) => Component,
  options: { blocked: { kind: "question"; message: string } },
) => unknown

/** The part of pi-tui's overlay API the surface uses. */
type OverlayHandle = { hide(): void; setHidden?(hidden: boolean): void }
type OverlayHost = { showOverlay(component: Component, options: typeof OVERLAY & { nonCapturing: true }): OverlayHandle }

/** The fullscreen renderer's transcript scrolling, which a component that captures viewport input must do itself. */
export type Viewport = { scrollBy?(lines: number): void; scrollToTop?(): void; scrollToBottom?(): void }

/** pi's keybindings, as far as the placeholder reads them. */
export type Keybindings = { matches(data: string, id: string): boolean }

/**
 * The transcript scroll a key asks for in pi's fullscreen renderer, for the viewport keys the panel does not use
 * itself (pgup/pgdn page the card), or undefined.
 */
export function viewportAction(keybindings: unknown, data: string): "top" | "bottom" | "lineUp" | "lineDown" | undefined {
  const matches = (keybindings as Partial<Keybindings> | undefined)?.matches
  if (typeof matches !== "function") return undefined
  const is = (id: string) => matches.call(keybindings, data, id) === true
  if (is("tui.altScreen.top")) return "top"
  if (is("tui.altScreen.bottom")) return "bottom"
  if (is("tui.altScreen.lineUp")) return "lineUp"
  if (is("tui.altScreen.lineDown")) return "lineDown"
  return undefined
}

/**
 * The panel shows as a full-width overlay at the bottom of the screen. Inline, it would share pi's input dock with
 * widgets and the footer, and pi's layout cuts a component that is too tall from the bottom: the focused question
 * and the key hints disappeared behind the widgets.
 */
export const OVERLAY = { anchor: "bottom-center", width: "100%", maxHeight: "100%" } as const

/**
 * The component pi stacks with its other dialogs while the round is open. It draws nothing, shows the panel as a
 * non-capturing overlay, and keeps the keyboard focus itself: pi's dialog stack orders it against other dialogs
 * exactly as when the panel itself was inline. Its focus and keys go to the panel; a panel that lost the focus to a
 * newer dialog draws nothing, so that dialog shows.
 */
export class PanelPlaceholder implements Component, Focusable {
  /**
   * The placeholder holds the focus, so it claims the viewport keys in pi's fullscreen renderer: pgup/pgdn page the
   * panel's card, and the transcript keys the panel does not use are passed on to the transcript.
   */
  readonly capturesViewportInput = true
  #disposed = false
  constructor(
    readonly panel: ParleyPanel,
    readonly overlay: OverlayHandle,
    readonly viewport: Viewport = {},
    readonly keybindings: unknown = undefined,
  ) {}
  get focused() {
    return this.panel.focused
  }
  /** A newer dialog takes the focus: the overlay hides, so pi no longer counts it as covering the screen. */
  set focused(value: boolean) {
    this.panel.focused = value
    if (!this.#disposed) this.overlay.setHidden?.(!value)
    this.panel.refresh()
  }
  render(): string[] {
    return []
  }
  handleInput(data: string) {
    const action = viewportAction(this.keybindings, data)
    // An open editor keeps every key it uses; a transcript key it ignores scrolls the transcript.
    const editing = this.panel.editorUses(data, this.keybindings) || (this.panel.editing && action === undefined)
    if (editing || (!this.panel.editing && this.panel.handleInput(data))) {
      if (editing) this.panel.handleInput(data)
      return
    }
    const viewport = this.viewport
    switch (action) {
      case "top":
        return viewport.scrollToTop?.()
      case "bottom":
        return viewport.scrollToBottom?.()
      case "lineUp":
        return viewport.scrollBy?.(-1)
      case "lineDown":
        return viewport.scrollBy?.(1)
    }
  }
  invalidate() {}
  /** Takes the overlay down and stops the panel; safe to call again. */
  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.overlay.hide()
    this.panel.dispose()
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> => typeof (value as { then?: unknown } | null)?.then === "function"

/** The panel surface over pi's `ctx.ui.custom()` and a pi-tui kit. */
export function piSurface(kit: TuiKit): PanelSurface {
  return {
    open(ui, request) {
      const custom = (ui as { custom?: unknown } | undefined)?.custom
      if (typeof custom !== "function") return undefined
      let panel: ParleyPanel | undefined
      let finish: (() => void) | undefined
      let closing = false
      let gone = false
      const leave = () => {
        if (gone) return
        gone = true
        request.onGone(panel !== undefined)
      }
      let shown: unknown
      try {
        shown = (custom as Custom).call(
          ui,
          (tui, theme, keybindings, done) => {
            let placeholder: PanelPlaceholder | undefined
            // Every close takes the overlay down itself: pi disposes only a placeholder it already mounted.
            const end = () => {
              placeholder?.dispose()
              done(undefined)
            }
            finish = end
            panel = new ParleyPanel(kit, tui, theme, { ...request.host, minimise: end }, request.state)
            placeholder = new PanelPlaceholder(panel, tui.showOverlay(panel, { ...OVERLAY, nonCapturing: true }), tui, keybindings)
            // Closed before the host built the panel: finish as soon as it shows.
            if (closing) queueMicrotask(end)
            return placeholder
          },
          { blocked: { kind: "question", message: request.label } },
        )
      } catch {
        return undefined
      }
      // pi's RPC mode answers `custom()` without showing anything; a promise that settles unbuilt reports it through `onGone`.
      if (!isThenable(shown)) return undefined
      shown.then(leave, leave)
      return {
        refresh: () => panel?.refresh(),
        close: () => {
          closing = true
          finish?.()
        },
      }
    },
  }
}

/** The pi panel surface over a pi-tui module, or undefined when the module lacks a member the panel needs. */
export function surfaceFrom(module: unknown): PanelSurface | undefined {
  const { Editor, parseKey, truncateToWidth, wrapTextWithAnsi } = (module ?? {}) as Partial<TuiKit>
  if (typeof Editor !== "function" || typeof parseKey !== "function" || typeof truncateToWidth !== "function" || typeof wrapTextWithAnsi !== "function")
    return undefined
  return piSurface({ Editor, parseKey, truncateToWidth, wrapTextWithAnsi })
}

/** The pi panel surface, or undefined when the host has no pi-tui it can lend. Imported at run time, so parley loads without it. */
export async function loadPanelSurface(): Promise<PanelSurface | undefined> {
  try {
    return surfaceFrom(await import("@earendil-works/pi-tui"))
  } catch {
    return undefined
  }
}
