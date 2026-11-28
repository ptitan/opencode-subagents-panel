// Panel settings: built-in defaults, overridden by the plugin options in
// cli.json, overridden by the settings menu (/subpanel-settings, saved with
// context.storage.store, never in cli.json). Pure: no OpenCode imports.

export interface Settings {
  /** Agent ID → role label (shown in capitals). */
  readonly labels: Readonly<Record<string, string>>
  readonly showProvider: boolean
  readonly maxModel: number
  /** Sub-agents (blocks) shown in the panel. */
  readonly maxRows: number
  readonly startExpanded: boolean
  readonly showCost: boolean
  /** Ask before Stop (stop-all always asks). */
  readonly confirmStop: boolean
  /** Show only running or waiting sub-agents and their parents in the panel. */
  readonly hideFinished: boolean
  /** Place in the sidebar: before (top) or after (bottom) the built-in content. */
  readonly position: Position
}

export type Position = "top" | "bottom"
export const POSITIONS: readonly Position[] = ["top", "bottom"]

export type Overrides = Partial<Settings>

export const DEFAULTS: Settings = {
  labels: {},
  showProvider: false,
  maxModel: 15,
  maxRows: 6,
  startExpanded: false,
  showCost: true,
  confirmStop: true,
  hideFinished: false,
  position: "top",
}

/** Accepted ranges of the numeric settings. */
export const LIMITS = { maxModel: [6, 80], maxRows: [1, 50] } as const

type NumberKey = keyof typeof LIMITS
type BooleanKey = "showProvider" | "startExpanded" | "showCost" | "confirmStop" | "hideFinished"
export const BOOLEAN_KEYS: readonly BooleanKey[] = ["showProvider", "startExpanded", "showCost", "confirmStop", "hideFinished"]

/** An integer within the range, else undefined. */
export function validNumber(value: unknown, [min, max]: readonly [number, number]): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined
}

/** Parses typed text (`12`) into an integer within the range, else undefined. */
export function parseNumber(text: string, range: readonly [number, number]): number | undefined {
  const t = text.trim()
  return /^\d+$/.test(t) ? validNumber(Number(t), range) : undefined
}

// Characters that do not take exactly one terminal column: control and
// format characters, combining marks, characters outside the Basic
// Multilingual Plane (emoji…), and the East Asian wide and fullwidth ranges.
const NOT_ONE_COLUMN = /[\p{Cc}\p{Cf}\p{M}\p{Cs}\p{Co}\p{Cn}\u{10000}-\u{10FFFF}ᄀ-ᅟ⺀-꓏가-힣豈-﫿︐-︙︰-﹯＀-｠￠-￦]/u

/**
 * A label the layout can measure: one column per character, so that the
 * line widths stay exact. Spaces are normalized and trimmed.
 */
export function cleanLabel(value: string): string | undefined {
  const label = value.replace(/\s+/g, " ").trim()
  if (!label || NOT_ONE_COLUMN.test(label) || EMOJI.test(label)) return undefined
  // Where the runtime measures text (Bun, which runs OpenCode), the displayed
  // width must equal the length the layout counts.
  const width = (globalThis as { Bun?: { stringWidth?: (s: string) => number } }).Bun?.stringWidth
  return width && width(label) !== label.length ? undefined : label
}

// Characters shown as wide emoji by default (✅, ⌛…).
const EMOJI = /\p{Emoji_Presentation}/u

/**
 * Agent ID → label entries whose label is a non-empty, one-column-per-
 * character string, trimmed. Anything else is ignored.
 */
export function parseLabels(value: unknown): Readonly<Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") continue
    const key = k.trim()
    const label = cleanLabel(v)
    if (key && label) out[key] = label
  }
  return out
}

/** The valid settings in an object (cli.json options or the saved menu values); the rest is ignored. */
export function sanitize(value: unknown): Overrides {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const v = value as Record<string, unknown>
  const out: { -readonly [K in keyof Settings]?: Settings[K] } = {}
  if (v.labels !== undefined) out.labels = parseLabels(v.labels)
  for (const key of BOOLEAN_KEYS) if (typeof v[key] === "boolean") out[key] = v[key] as boolean
  if ((POSITIONS as readonly unknown[]).includes(v.position)) out.position = v.position as Position
  for (const key of Object.keys(LIMITS) as NumberKey[]) {
    const n = validNumber(v[key], LIMITS[key])
    if (n !== undefined) out[key] = n
  }
  return out
}

/**
 * Effective settings: the menu over cli.json over the defaults. Labels merge
 * per agent, so clearing a menu label falls back to the cli.json one.
 */
export function resolve(menu: Overrides, cli: Overrides): Settings {
  return {
    ...DEFAULTS,
    ...cli,
    ...menu,
    labels: { ...DEFAULTS.labels, ...cli.labels, ...menu.labels },
  }
}

/** Where a setting's effective value comes from, for the menu. */
export function source(key: keyof Settings, menu: Overrides, cli: Overrides): "menu" | "cli.json" | "default" {
  return menu[key] !== undefined ? "menu" : cli[key] !== undefined ? "cli.json" : "default"
}
