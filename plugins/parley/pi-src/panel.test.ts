import { describe, expect, test } from "bun:test"
import * as piTui from "@earendil-works/pi-tui"
import type { Question } from "../shared/questions.ts"
import { type Round, view } from "../shared/rounds.ts"
import { fitChrome, keyName, newPanelState, type PanelState, ParleyPanel, panelHints, surfaceFrom, type TuiKit, viewportAction, windowRows, windowTop } from "./panel.ts"
import { PiParley } from "./session.ts"

/** Raw terminal input, as pi hands it to `handleInput`. */
const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  escape: "\x1b",
  tab: "\t",
  shiftTab: "\x1b[Z",
  ctrlS: "\x13",
  space: " ",
} as const

const plain = { fg: (_tone: string, text: string) => text, bold: (text: string) => text }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const kit: TuiKit = piTui

const db: Question = {
  id: "db",
  title: "Database",
  kind: "pick_one",
  options: [
    { id: "sqlite", label: "SQLite", description: "embedded" },
    { id: "pg", label: "Postgres" },
  ],
  recommended: "sqlite",
  rationale: "No server to run",
}
const checks: Question = { id: "checks", title: "CI checks", kind: "pick_many", options: [{ id: "lint", label: "Lint" }, { id: "test", label: "Test" }, { id: "e2e", label: "E2E" }] }
const name: Question = { id: "name", title: "Service name", kind: "ask_text" }
const replicas: Question = { id: "replicas", title: "Replicas", kind: "slider", min: 1, max: 5, recommended: 2 }

/** A round opened through `PiParley`, its panel, and a key driver: no pi, no model. */
async function open(questions: Question[], state: PanelState = newPanelState(), rows = 40, title?: string, readFiles: (raw: string) => never[] = () => []) {
  const rounds: Round[] = []
  const events: string[] = []
  const parley = new PiParley({
    sessionID: "s",
    directory: "/repo",
    persist: () => {},
    deliver: () => {},
    present: (round) => rounds.push(round),
    closed: ({ round }) => events.push(`closed:${round.status}`),
  })
  const asked = parley.ask(title === undefined ? { questions } : { questions, title }, { ui: true })
  await tick()
  const round = rounds[0] as Round
  let renders = 0
  const terminal = { rows }
  const panel = new ParleyPanel(
    kit,
    { requestRender: () => renders++, terminal },
    plain,
    {
      round: () => {
        const live = parley.rounds.get(round.id)
        return live?.status === "open" ? view(live) : undefined
      },
      submit: (answers) => parley.submit(round.id, answers),
      dismiss: () => parley.dismiss(round.id),
      minimise: () => events.push("minimise"),
      readFiles,
      findPaths: () => [],
      now: Date.now,
    },
    state,
  )
  const press = (...keys: string[]) => {
    for (const key of keys) panel.handleInput(key)
  }
  const type = (text: string) => press(...text)
  const screen = (width = 80) => panel.render(width).join("\n")
  return { parley, panel, asked, press, type, screen, events, terminal, round, renders: () => renders }
}

describe("ParleyPanel keyboard", () => {
  test("answers a mixed round: recommendation, toggles, note, free text and a number", async () => {
    const { asked, press, type, screen } = await open([db, checks, name, replicas])
    expect(screen()).toContain("Parley round 1")
    expect(screen()).toContain("★ Recommended: SQLite")
    expect(screen()).toContain("Why: No server to run")
    expect(screen()).toContain("› (•) 1. SQLite ★  embedded")

    press(KEY.tab, "1", "2", "n")
    type("why not e2e?")
    press(KEY.enter)
    expect(screen()).toContain("[x] 1. Lint")
    expect(screen()).toContain("Note: why not e2e?")

    press(KEY.tab, "e")
    type("reports")
    press(KEY.enter, KEY.tab, KEY.right, KEY.right)
    expect(screen()).toContain("4")

    press(KEY.ctrlS)
    const { result } = await asked
    expect(result.status).toBe("submitted")
    expect(result.answers).toEqual([
      { id: "db", status: "accepted", value: { selected: "sqlite" }, accepted_recommendation: true },
      { id: "checks", status: "answered", value: { selected: ["lint", "test"] }, accepted_recommendation: false, note: "why not e2e?" },
      { id: "name", status: "answered", value: { text: "reports" }, accepted_recommendation: false },
      { id: "replicas", status: "answered", value: { value: 4 }, accepted_recommendation: false },
    ])
  })

  test("moves the choice, defers and leaves untouched questions pending", async () => {
    const { asked, press, screen } = await open([db, name])
    press(KEY.down, KEY.space)
    expect(screen()).toContain("› (•) 2. Postgres")
    press("j", "d")
    expect(screen()).toContain("⏸ deferred")
    press(KEY.shiftTab, KEY.ctrlS)
    const { result } = await asked
    expect(result.answers.map((answer) => [answer.id, answer.status, answer.value])).toEqual([
      ["db", "answered", { selected: "pg" }],
      ["name", "deferred", undefined],
    ])
  })

  test("enter on a one-question round with nothing picked takes the row under the cursor", async () => {
    const ship: Question = { id: "ship", title: "Ship it?", kind: "confirm" }
    const { asked, press } = await open([ship])
    press(KEY.down, KEY.enter)
    expect((await asked).result.answers[0]).toMatchObject({ id: "ship", status: "answered", value: { choice: "no" } })
  })

  test("a one-question round submits on enter and takes free text with e", async () => {
    const { asked, press, type } = await open([db])
    press("e")
    type("DuckDB")
    press(KEY.enter, KEY.enter)
    expect((await asked).result.answers[0]).toMatchObject({ status: "answered", value: { other: "DuckDB" } })
  })

  test("shows the round's problems and stays open when a value is rejected", async () => {
    const { press, type, screen, parley } = await open([replicas, name])
    press("e")
    type("9")
    press(KEY.enter)
    expect(screen()).toContain("! Enter a number from 1 to 5")
    expect(parley.current()).toBeDefined()
  })

  test("D asks before it dismisses; another key keeps the round", async () => {
    const { asked, press, screen, parley } = await open([db, name])
    press("D")
    expect(screen()).toContain("Dismiss this round?")
    press("n")
    expect(parley.current()).toBeDefined()
    press("D", "y")
    expect((await asked).result).toMatchObject({ status: "cancelled", reason: "user_closed" })
  })

  test("esc minimises and the edits survive in the panel state", async () => {
    const state = newPanelState()
    const first = await open([db, checks], state)
    first.press(KEY.tab, "3", KEY.escape)
    expect(first.events).toContain("minimise")
    expect(state.focus).toBe(1)
    expect(state.drafts.get("checks")?.value).toEqual({ selected: ["e2e"] })
  })

  test("hides a conditional question until the answer it waits on matches", async () => {
    const gate: Question = { id: "cache", title: "Add a cache?", kind: "confirm" }
    const ttl: Question = { id: "ttl", title: "Cache TTL", kind: "slider", min: 0, max: 60, show_if: { id: "cache", equals: { choice: "yes" } } }
    const { press, screen } = await open([gate, ttl])
    expect(screen()).not.toContain("Cache TTL")
    press(KEY.space)
    expect(screen()).toContain("Q2 Cache TTL")
  })

  test("shows every card of the round at once, the focused one marked", async () => {
    const { press, screen } = await open([db, checks, name, replicas])
    for (const title of ["▶ Q1 Database", "  Q2 CI checks", "  Q3 Service name", "  Q4 Replicas"]) expect(screen()).toContain(title)
    // The cursor shows only on the focused card.
    expect(screen()).not.toContain("› [ ] 1. Lint")
    press(KEY.tab)
    expect(screen()).toContain("▶ Q2 CI checks")
    expect(screen()).toContain("› [ ] 1. Lint")
    expect(screen()).not.toContain("› (•) 1. SQLite")
  })

  test("a round taller than the panel keeps the focused card in view", async () => {
    const many = Array.from({ length: 6 }, (_, i): Question => ({ ...db, id: `q${i}`, title: `Pick ${i}` }))
    const { press, screen } = await open(many, newPanelState(), 20)
    expect(screen()).toContain("▶ Q1 Pick 0")
    expect(screen()).toMatch(/↓ \d+ more lines below/)
    press(KEY.tab, KEY.tab, KEY.tab, KEY.tab, KEY.tab)
    expect(screen()).toContain("▶ Q6 Pick 5")
    expect(screen()).toMatch(/↑ \d+ more lines above/)
    expect(screen()).not.toContain("Q1 Pick 0")
    expect(screen().split("\n").length).toBeLessThanOrEqual(20)
  })

  test("the focused bottom card, its hints and the border fit a short terminal", async () => {
    const many = Array.from({ length: 5 }, (_, i): Question => ({ ...db, id: `q${i}`, title: `Pick ${i}` }))
    const { panel, press, screen } = await open(many, newPanelState(), 16)
    press(KEY.tab, KEY.tab, KEY.tab, KEY.tab)
    const lines = screen().split("\n")
    expect(lines.length).toBeLessThanOrEqual(16)
    expect(screen()).toContain("▶ Q5 Pick 4")
    expect(screen()).toContain("2. Postgres")
    expect(lines.at(-1)).toMatch(/^─+$/)
    for (const width of [30, 80]) expect(panel.render(width).length).toBeLessThanOrEqual(16)
  })

  test("a terminal that only gets shorter lays the panel out again", async () => {
    const many = Array.from({ length: 5 }, (_, i): Question => ({ ...db, id: `q${i}`, title: `Pick ${i}` }))
    const { panel, terminal } = await open(many, newPanelState(), 40)
    expect(panel.render(80).length).toBeGreaterThan(16)
    terminal.rows = 16
    expect(panel.render(80).length).toBeLessThanOrEqual(16)
  })

  test("a very short, narrow terminal still fits every line and keeps the key hints", async () => {
    const many = Array.from({ length: 3 }, (_, i): Question => ({ ...db, id: `q${i}`, title: `Pick ${i}` }))
    const { panel } = await open(many, newPanelState(), 10)
    const lines = panel.render(30)
    expect(lines.length).toBeLessThanOrEqual(10)
    expect(lines.at(-1)).toContain("choice")
  })

  test("an open editor keeps its cursor row in view on a short terminal", async () => {
    const essay: Question = { ...name, body: "Say what the service does." }
    const { panel, press, screen } = await open([essay, db], newPanelState(), 16)
    panel.focused = true
    press("e")
    expect(screen(30)).toContain("\x1b_pi:c\x07")
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(16)
  })

  test("on a 30×10 terminal the cursor row of an open editor stays on screen", async () => {
    const essay: Question = { ...name, body: "Say what the service does." }
    const { panel, press, type, screen } = await open([essay, db], newPanelState(), 10)
    panel.focused = true
    press("e")
    type("x")
    expect(screen(30)).toContain("\x1b_pi:c\x07")
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(10)
  })

  test("on a short terminal the arrow keys' row stays on screen", async () => {
    const { press, screen } = await open([db, name], newPanelState(), 12)
    expect(screen()).toContain("SQLite")
    press(KEY.down)
    expect(screen()).toContain("› ( ) 2. Postgres")
    expect(screen().split("\n").length).toBeLessThanOrEqual(12)
  })

  test("pgdn on a short terminal shows the card's material, not just its buttons", async () => {
    const body = Array.from({ length: 14 }, (_, i) => `Plan line ${i + 1}`).join("\n")
    const review: Question = { id: "plan", title: "Plan", kind: "review", body }
    const { press, screen } = await open([review, name], newPanelState(), 12)
    press("\x1b[6~")
    expect(screen()).toMatch(/Plan line \d+/)
    expect(screen().split("\n").length).toBeLessThanOrEqual(12)
  })

  test("an emoji strip stays on screen on a short terminal", async () => {
    const react: Question = { id: "mood", title: "Mood", kind: "emoji_react", body: "One\nTwo\nThree" }
    const { press, screen } = await open([react, name], newPanelState(), 12)
    press(KEY.right)
    expect(screen(30)).toContain("›( )")
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(12)
  })

  test("on a 12-row terminal a confirm card shows its title, prompt and both answers", async () => {
    const ship: Question = { id: "ship", title: "Ship now", kind: "confirm", body: "Release today?" }
    const { screen } = await open([ship, name], newPanelState(), 12)
    for (const text of ["Q1 Ship now", "Release today?", "Yes", "No"]) expect(screen()).toContain(text)
    expect(screen().split("\n").length).toBeLessThanOrEqual(12)
  })

  test("pgdn on a 12-row terminal reaches every line of a long review", async () => {
    const body = Array.from({ length: 24 }, (_, i) => `Plan line ${i + 1}.`).join("\n")
    const review: Question = { id: "plan", title: "Plan", kind: "review", body }
    const { press, screen } = await open([review, name], newPanelState(), 12)
    const seen = new Set<string>()
    for (let page = 0; page < 30; page++) {
      for (const match of screen().matchAll(/Plan line (\d+)\./g)) seen.add(match[1] as string)
      press("\x1b[6~")
    }
    expect(seen.size).toBe(24)
  })

  test("the selected emoji's wrapped row stays on a 30×12 terminal", async () => {
    const react: Question = { id: "mood", title: "Mood", kind: "emoji_react", body: "How was it?\nBe honest." }
    const { press, screen } = await open([react, name], newPanelState(), 12)
    press(KEY.right, KEY.right, KEY.right, KEY.right, KEY.right)
    expect(screen(30)).toContain("›( ) 🚀")
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(12)
  })

  test("on a 12-row terminal a recommended confirm keeps its title and prompt next to the answers", async () => {
    const ship: Question = { id: "ship", title: "Ship now?", kind: "confirm", body: "Release today?", recommended: "no", rationale: "CI is red." }
    const { screen } = await open([ship, name], newPanelState(), 12)
    for (const text of ["Ship now?", "Release today?", "Yes", "No"]) expect(screen()).toContain(text)
    expect(screen().split("\n").length).toBeLessThanOrEqual(12)
  })

  test("pgdn reaches every line of a long review even when its heading wraps on a narrow terminal", async () => {
    const body = Array.from({ length: 24 }, (_, i) => `L${i + 1}.`).join("\n")
    const review: Question = { id: "plan", title: "A rather long review title that wraps over several rows", kind: "review", body }
    const { press, screen } = await open([review, name], newPanelState(), 12)
    const seen = new Set<string>()
    for (let page = 0; page < 40; page++) {
      for (const match of screen(30).matchAll(/L(\d+)\./g)) seen.add(match[1] as string)
      press("\x1b[6~")
    }
    expect(seen.size).toBe(24)
  })

  test("on a 30×12 terminal a confirm with a long rationale still shows its title and prompt", async () => {
    const ship: Question = {
      id: "ship",
      title: "Ship?",
      kind: "confirm",
      body: "Release today?",
      recommended: "no",
      rationale: "CI is red on main and two reviewers asked for one more day of soak time first.",
    }
    const { screen } = await open([ship, name], newPanelState(), 12)
    for (const text of ["Ship?", "Release today?", "Yes", "No", "Why:"]) expect(screen(30)).toContain(text)
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(12)
  })

  test("on a 30×12 terminal a confirm with a four-line prompt keeps its title", async () => {
    for (const title of ["Ship?", "Ship the release today?"]) {
      const ship: Question = { id: "ship", title, kind: "confirm", body: "One.\nTwo.\nThree.\nFour.", recommended: "no", rationale: "Wait." }
      const { screen } = await open([ship, name], newPanelState(), 12)
      for (const text of ["Q1 Ship", "One.", "No"]) expect(screen(30)).toContain(text)
      expect(screen(30).split("\n").length).toBeLessThanOrEqual(12)
    }
  })

  test("[ and ] page a card like pgup and pgdn, for keyboards without page keys", async () => {
    const body = Array.from({ length: 24 }, (_, i) => `Plan line ${i + 1}.`).join("\n")
    const review: Question = { id: "plan", title: "Plan", kind: "review", body }
    const { press, screen } = await open([review, name], newPanelState(), 12)
    expect(screen()).toContain("pgdn or ]")
    const seen = new Set<string>()
    for (let page = 0; page < 30; page++) {
      for (const match of screen().matchAll(/Plan line (\d+)\./g)) seen.add(match[1] as string)
      press("]")
    }
    expect(seen.size).toBe(24)
    press("[")
    expect(screen()).toContain("pgup or [")
  })

  test("pgup at the material's start scrolls the card up to its clipped heading", async () => {
    const del: Question = {
      id: "del",
      title: "Delete the archived user data held at the old endpoint after migration?",
      kind: "confirm",
      body: "One.\nTwo.\nThree.\nFour.",
      recommended: "no",
      rationale: "Wait.",
    }
    const { press, screen } = await open([del, name], newPanelState(), 12)
    expect(screen(30)).not.toContain("Q1 Delete")
    press("\x1b[5~")
    expect(screen(30)).toContain("Q1 Delete")
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(12)
  })

  test("at 80×24 every word of a long rationale on a tall options card can be paged to", async () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i + 1}`)
    const options = Array.from({ length: 6 }, (_, i) => ({ id: `o${i}`, label: `Option ${i + 1}`, description: `What option ${i + 1} means in a sentence.` }))
    const pick: Question = { id: "pick", title: "Pick one", kind: "show_options", options, recommended: "o1", rationale: words.join(" ") }
    const { press, screen } = await open([pick, name], newPanelState(), 24)
    const seen = new Set<string>()
    const collect = () => {
      for (const match of screen().matchAll(/\bw(\d+)\b/g)) seen.add(match[1] as string)
    }
    collect()
    for (let page = 0; page < 20; page++) {
      press("\x1b[6~")
      collect()
    }
    expect(seen.size).toBe(60)
  })

  test("at 60×12 a multi-question round still shows how to submit", async () => {
    const { screen } = await open([db, checks, name], newPanelState(), 12)
    expect(screen(60)).toContain("ctrl+s submit")
    expect(screen(60).split("\n").length).toBeLessThanOrEqual(12)
  })

  test("a panel that lost focus to a newer dialog draws nothing until it gets the focus back", async () => {
    const { panel, screen } = await open([db, name])
    panel.focused = true
    expect(screen()).toContain("Q1 Database")
    panel.focused = false
    expect(panel.render(80)).toEqual([])
    panel.focused = true
    expect(screen()).toContain("Q1 Database")
  })

  test("a long round title cannot push the panel past a short terminal", async () => {
    const { panel } = await open([db, name], newPanelState(), 10, "T".repeat(150))
    const lines = panel.render(30)
    expect(lines.length).toBeLessThanOrEqual(10)
    expect(lines.join("\n")).toContain("› (•) 1. SQLite")
  })

  test("the dismiss prompt keeps both keys on a short terminal", async () => {
    const { press, screen } = await open([db, name], newPanelState(), 10)
    press("D")
    expect(screen(30)).toContain("y dismiss")
    expect(screen(30)).toContain("keeps")
    expect(screen(30).split("\n").length).toBeLessThanOrEqual(10)
  })

  test("every rendered line fits the width", async () => {
    const long: Question = { ...db, body: "A ".repeat(200), options: [{ id: "a", label: "x".repeat(120) }, { id: "b", label: "B" }], recommended: "a" }
    const { panel } = await open([long, name])
    for (const width of [20, 50, 120]) for (const line of panel.render(width)) expect(piTui.visibleWidth(line)).toBeLessThanOrEqual(width)
  })
})

describe("windowTop", () => {
  test("keeps a card that fits whole, moving as little as possible", () => {
    // 20 lines, 6 rows: a card at 8..11 fits with both markers (4 rows).
    expect(windowTop(20, 6, 0, 8, 12)).toBe(8)
    expect(windowTop(20, 6, 9, 8, 12)).toBe(8)
  })
  test("counts only the markers a position needs", () => {
    // From the top, 6 rows show 5 lines and one “more below” marker: a card at 0..5 fits.
    expect(windowTop(20, 6, 3, 0, 5)).toBe(0)
  })
  test("a card too tall starts at its heading unless the anchor needs it to move", () => {
    expect(windowTop(40, 6, 0, 10, 30)).toBe(10)
    expect(windowTop(40, 6, 0, 10, 30, 20)).toBeGreaterThan(10)
    const top = windowTop(40, 6, 0, 10, 30, 20, 2)
    expect(top).toBeLessThanOrEqual(20)
    expect(top + windowRows(40, 6, top, true)).toBeGreaterThanOrEqual(22)
  })
})

describe("fitChrome", () => {
  const chrome = {
    border: "──",
    title: ["Parley round 1"],
    errors: ["! No such file: /a/very/long/", "path/that/wraps/over/", "three/rows.txt"],
    shortErrors: ["! No such file: /a/very/long/path/that/wraps/over/three/rows.txt"],
    hints: ["hint one", "hint two"],
    shortHints: ["hints"],
  }
  test("keeps every error row while they fit", () => {
    expect(fitChrome(12, chrome, 3).tail.slice(0, 3)).toEqual(chrome.errors)
  })
  test("a short terminal keeps the error's start, where its reason is", () => {
    const { tail } = fitChrome(9, chrome, 5)
    expect(tail[0]).toStartWith("! No such file")
    expect(tail).not.toContain("three/rows.txt")
  })
  test("drops the borders before cutting an error", () => {
    const { tail } = fitChrome(12, chrome, 7)
    expect(tail.slice(0, 3)).toEqual(chrome.errors)
  })
})

test("at 60×12 a failed file answer shows the whole error", async () => {
  const upload: Question = { id: "up", title: "Upload", kind: "ask_file" }
  const path = "some/deeply/nested/directory/that/does/not/exist/anywhere/report.csv"
  const { press, type, screen } = await open([upload], newPanelState(), 12, undefined, (raw) => {
    throw new Error(`No such file: ${raw}`)
  })
  press("e")
  type(path)
  press("\r")
  const shown = screen(60)
  expect(shown).toContain("No such file")
  expect(shown.replace(/\n/g, "")).toContain("report.csv")
  expect(shown.split("\n").length).toBeLessThanOrEqual(12)
})

test("keyName names shifted letters like the panel's bindings", () => {
  expect(keyName(kit.parseKey, "D")).toBe("shift+d")
  expect(keyName(kit.parseKey, "\x13")).toBe("ctrl+s")
  expect(keyName(kit.parseKey, "j")).toBe("j")
})

describe("panel surface", () => {
  const request = (gone: boolean[]) => ({
    host: { round: () => undefined, submit: () => [], dismiss: () => {}, readFiles: () => [], findPaths: () => [], now: Date.now },
    state: newPanelState(),
    label: "Parley round 1",
    onGone: (shown: boolean) => gone.push(shown),
  })

  test("needs every pi-tui member the panel uses", () => {
    expect(surfaceFrom(undefined)).toBeUndefined()
    expect(surfaceFrom({ Editor: piTui.Editor, parseKey: piTui.parseKey })).toBeUndefined()
    expect(surfaceFrom(piTui)).toBeDefined()
  })

  test("cannot open without ctx.ui.custom, or when custom shows nothing", async () => {
    const surface = surfaceFrom(piTui)
    const gone: boolean[] = []
    expect(surface?.open({}, request(gone))).toBeUndefined()
    expect(surface?.open({ custom: () => undefined }, request(gone))).toBeUndefined()
    expect(surface?.open({ custom: () => Promise.resolve(undefined) }, request(gone))).toBeDefined()
    await tick()
    expect(gone).toEqual([false])
  })

  /** A real pi-tui screen over a terminal that writes nothing, and `custom()` as pi's inline dialog stack calls it. */
  const piScreen = () => {
    const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false } as Record<string, unknown>, {
      get: (target, key: string) => (key in target ? target[key] : () => {}),
    })
    const tui = new piTui.TuiMainScreen(terminal as never)
    const editor = { focused: false, render: () => ["editor"], invalidate() {}, handleInput() {} }
    tui.setFocus(editor)
    let placeholder: (piTui.Component & { focused: boolean; dispose?(): void }) | undefined
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => typeof placeholder) =>
        new Promise((resolve) => {
          placeholder = factory(tui, plain, {}, (value) => {
            placeholder?.dispose?.()
            tui.setFocus(editor)
            resolve(value)
          })
          // pi pushes the component on its dialog stack and focuses it.
          queueMicrotask(() => placeholder && tui.setFocus(placeholder))
        }),
    }
    return { tui, editor, ui, placeholder: () => placeholder }
  }

  test("stacks with pi's dialogs and shows the panel as a bottom overlay that takes the focus", async () => {
    const { tui, ui, placeholder } = piScreen()
    const { parley, round: asked } = await open([db, name])
    const round = () => {
      const live = parley.rounds.get(asked.id)
      return live ? view(live) : undefined
    }
    surfaceFrom(piTui)?.open(ui, { ...request([]), host: { ...request([]).host, round } })
    await tick()
    expect(tui.hasOverlayEntries).toBe(true)
    const shown = placeholder() as unknown as { focused: boolean; panel: { render(width: number): string[] } }
    expect(shown.focused).toBe(true)
    const lines = shown.panel.render(80)
    expect(lines.join("\n")).toContain("Q1 Database")
    expect(lines.at(-2)).toContain("D dismiss")
    expect(lines.at(-1)).toMatch(/^─+$/)
  })

  test("a newer dialog hides the panel, and closing it gives the panel the focus back", async () => {
    const { tui, ui, placeholder } = piScreen()
    let panelFocused = () => false
    const open = surfaceFrom(piTui)?.open(ui, request([]))
    await tick()
    const shown = placeholder() as unknown as { panel: { focused: boolean; render(width: number): string[] } }
    panelFocused = () => shown.panel.focused
    expect(panelFocused()).toBe(true)
    const dialog = { focused: false, render: () => ["dialog"], invalidate() {} }
    const overlay = (placeholder() as unknown as { overlay: piTui.OverlayHandle }).overlay
    expect(overlay.isHidden()).toBe(false)
    tui.setFocus(dialog)
    expect(panelFocused()).toBe(false)
    expect(shown.panel.render(80)).toEqual([])
    // Hidden, so pi's fullscreen renderer no longer counts it as covering the transcript.
    expect(overlay.isHidden()).toBe(true)
    expect(dialog.focused).toBe(true)
    // pi shows the next dialog down its stack: the placeholder.
    tui.setFocus(placeholder() as piTui.Component)
    expect(panelFocused()).toBe(true)
    expect(overlay.isHidden()).toBe(false)
    open?.close()
    await tick()
    expect(tui.hasOverlayEntries).toBe(false)
  })

  test("two newer dialogs opened one after the other each keep the keys", async () => {
    const { tui, ui, placeholder } = piScreen()
    surfaceFrom(piTui)?.open(ui, request([]))
    await tick()
    const keys: string[] = []
    const dialog = (name: string) => ({ focused: false, render: () => [name], invalidate() {}, handleInput: (data: string) => keys.push(`${name}:${data}`) })
    const first = dialog("a")
    const second = dialog("b")
    tui.setFocus(first)
    // pi unmounts the first dialog before it focuses the second.
    tui.setFocus(null)
    tui.setFocus(second)
    expect(second.focused).toBe(true)
    expect(keys).toEqual([])
    expect((placeholder() as unknown as { panel: { focused: boolean; render(width: number): string[] } }).panel.focused).toBe(false)
    expect((placeholder() as unknown as { panel: { render(width: number): string[] } }).panel.render(80)).toEqual([])
  })

  test("closing before pi mounts the placeholder still takes the overlay down", async () => {
    const hidden: string[] = []
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => unknown) =>
        new Promise((resolve) => {
          // pi builds the component, but it is closed before pi mounts it, so pi never disposes it.
          factory({ requestRender: () => {}, terminal: { rows: 40 }, showOverlay: () => ({ hide: () => hidden.push("overlay") }) }, plain, {}, resolve)
        }),
    }
    const open = surfaceFrom(piTui)?.open(ui, request([]))
    open?.close()
    await tick()
    expect(hidden).toEqual(["overlay"])
  })

  test("in pi's fullscreen renderer pgup and pgdn go to the panel, not the transcript", async () => {
    const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false } as Record<string, unknown>, {
      get: (target, key: string) => (key in target ? target[key] : () => {}),
    })
    const tui = new piTui.TuiAltScreen(terminal as never)
    let placeholder: piTui.Component | undefined
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => piTui.Component) =>
        new Promise(() => {
          placeholder = factory(tui, plain, {}, () => {})
          tui.setFocus(placeholder)
        }),
    }
    surfaceFrom(piTui)?.open(ui, request([]))
    await tick()
    expect((tui as unknown as { shouldDeferViewportInput(): boolean }).shouldDeferViewportInput()).toBe(true)
  })

  test("in pi's fullscreen renderer ctrl+home and ctrl+end still scroll the transcript", async () => {
    const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false } as Record<string, unknown>, {
      get: (target, key: string) => (key in target ? target[key] : () => {}),
    })
    const tui = new piTui.TuiAltScreen(terminal as never)
    const scrolls: string[] = []
    tui.scrollToTop = () => scrolls.push("top")
    tui.scrollToBottom = () => scrolls.push("bottom")
    let placeholder: piTui.Component | undefined
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => piTui.Component) =>
        new Promise(() => {
          placeholder = factory(tui, plain, piTui.getKeybindings(), () => {})
          tui.setFocus(placeholder)
        }),
    }
    surfaceFrom(piTui)?.open(ui, request([]))
    await tick()
    placeholder?.handleInput?.("\x1b[1;5H")
    placeholder?.handleInput?.("\x1b[1;5F")
    placeholder?.handleInput?.("\x1b[6~")
    expect(scrolls).toEqual(["top", "bottom"])
  })

  test("the panel's own keys win over a transcript binding on the same key", async () => {
    const scrolls: string[] = []
    const tui = {
      requestRender: () => {},
      terminal: { rows: 40 },
      showOverlay: () => ({ hide() {}, setHidden() {} }),
      scrollBy: (lines: number) => scrolls.push(`by ${lines}`),
      scrollToTop: () => scrolls.push("top"),
    }
    // Down and ] are panel keys; ctrl+home is not.
    const bound: Record<string, string[]> = { "tui.altScreen.lineDown": ["\x1b[B"], "tui.altScreen.top": ["]", "\x1b[1;5H"] }
    const keybindings = { matches: (data: string, id: string) => bound[id]?.includes(data) ?? false }
    const { parley, round: asked } = await open([db, name])
    let placeholder: piTui.Component | undefined
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => piTui.Component) =>
        new Promise(() => {
          placeholder = factory(tui, plain, keybindings, () => {})
        }),
    }
    const round = () => {
      const live = parley.rounds.get(asked.id)
      return live ? view(live) : undefined
    }
    surfaceFrom(piTui)?.open(ui, { ...request([]), host: { ...request([]).host, round } })
    await tick()
    placeholder?.handleInput?.("\x1b[B")
    placeholder?.handleInput?.("]")
    expect(scrolls).toEqual([])
    expect((placeholder as unknown as { panel: { render(width: number): string[] } }).panel.render(80).join("\n")).toContain("› ( ) 2. Postgres")
    placeholder?.handleInput?.("\x1b[1;5H")
    expect(scrolls).toEqual(["top"])
  })

  test("with an answer editor open, ctrl+home scrolls the transcript and typed text stays in the editor", async () => {
    const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false } as Record<string, unknown>, {
      get: (target, key: string) => (key in target ? target[key] : () => {}),
    })
    const tui = new piTui.TuiAltScreen(terminal as never)
    const scrolls: string[] = []
    tui.scrollToTop = () => scrolls.push("top")
    const { parley, round: asked } = await open([name])
    let placeholder: piTui.Component | undefined
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => piTui.Component) =>
        new Promise(() => {
          placeholder = factory(tui, plain, piTui.getKeybindings(), () => {})
          tui.setFocus(placeholder)
        }),
    }
    const round = () => {
      const live = parley.rounds.get(asked.id)
      return live ? view(live) : undefined
    }
    surfaceFrom(piTui)?.open(ui, { ...request([]), host: { ...request([]).host, round } })
    await tick()
    const panel = (placeholder as unknown as { panel: { editing: boolean; render(width: number): string[] } }).panel
    placeholder?.handleInput?.("e")
    expect(panel.editing).toBe(true)
    for (const char of "svc") placeholder?.handleInput?.(char)
    placeholder?.handleInput?.("\x1b[1;5H")
    expect(scrolls).toEqual(["top"])
    expect(panel.editing).toBe(true)
    expect(panel.render(80).join("\n")).toContain("svc")
  })

  test("editorUses keeps the editor's input bindings over a transcript binding on the same key", async () => {
    const { panel, press } = await open([name])
    press("e")
    const bound: Record<string, string[]> = { "tui.input.newLine": ["\n"], "tui.altScreen.lineDown": ["\n"] }
    const keybindings = { matches: (data: string, id: string) => bound[id]?.includes(data) ?? false, getResolvedBindings: () => bound }
    expect(panel.editorUses("\n", keybindings)).toBe(true)
    expect(panel.editorUses("\x1b[1;5H", keybindings)).toBe(false)
  })

  test("viewportAction reads only the transcript keys the panel leaves alone", () => {
    const keybindings = piTui.getKeybindings()
    expect(viewportAction(keybindings, "\x1b[1;5H")).toBe("top")
    expect(viewportAction(keybindings, "\x1b[1;5F")).toBe("bottom")
    expect(viewportAction(keybindings, "\x1b[6~")).toBeUndefined()
    expect(viewportAction(keybindings, "j")).toBeUndefined()
    expect(viewportAction(undefined, "\x1b[1;5H")).toBeUndefined()
  })

  test("reports a built panel gone once it closes", async () => {
    const gone: boolean[] = []
    const ui = {
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: undefined) => void) => unknown) =>
        new Promise((resolve) => factory({ requestRender: () => {}, terminal: { rows: 40 }, showOverlay: () => ({ hide() {}, focus() {} }) }, plain, {}, resolve)),
    }
    const open = surfaceFrom(piTui)?.open(ui, request(gone))
    await tick()
    expect(gone).toEqual([])
    open?.close()
    await tick()
    expect(gone).toEqual([true])
  })
})

test("panelHints lists only keys the pi panel binds", () => {
  const file: Question = { id: "f", title: "File", kind: "ask_file" }
  expect(panelHints(file, false)).toBe("e type paths (tab completes) · tab/j/k question · a accept · n note · d defer · ctrl+s submit · esc minimise · D dismiss")
  expect(panelHints(db, true)).toContain("enter submit")
  expect(panelHints(name, false, { field: "text", enterSaves: true, suggestions: false })).toBe("enter save · shift+enter newline · esc done · ctrl+s submit")
})
