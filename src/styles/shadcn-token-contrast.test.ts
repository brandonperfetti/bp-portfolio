// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * WCAG floors and palette identity for the shadcn token layer (`:root` /
 * `.dark` in `tailwind.css`), recomputed from source.
 *
 * @remarks Sibling of `corvus-accent-contrast.test.ts` and deliberately the
 * same shape: parse the real declarations out of the real stylesheet, run the
 * real WCAG arithmetic, report the ratio that failed. That file guards the
 * `.corvus-surface` block, which is hex; this one guards the shadcn block,
 * which is `oklch()` — the two colour vocabularies in this stylesheet, each
 * pinned in its own vocabulary rather than through a lossy conversion of one
 * into the other.
 *
 * Why it exists (#190): these variables shipped as the shadcn generator's zinc
 * scaffold. Their NEUTRAL half happened to be the site's own zinc ramp step for
 * step, so nothing looked wrong for a long time — but `--primary` was zinc-900
 * (inverting to zinc-200 in dark) and `--ring` was a zinc step, so every
 * primitive that reaches for the brand reached for near-black instead of teal,
 * and the focus halo had no relationship to the teal outline the base layer
 * draws. First live sighting: the /work feature cards stored
 * `appearance: "default"`, `CMSLink` rendered the shadcn `Button`
 * (`bg-primary text-primary-foreground`), and the cards grew near-black
 * buttons matching nothing on the site `[measured 2026-09-06]`.
 *
 * Two things are asserted, because a contrast test alone would let the tokens
 * drift back to a perfectly-accessible zinc:
 *
 * 1. **Identity** — each variable is the literal Tailwind v4.3.3 ramp step it
 *    claims to be, so "themed to the site palette" is a fact and not a comment.
 * 2. **Contrast** — every pair, in BOTH themes, against the floor its ROLE
 *    carries: 4.5:1 (WCAG 1.4.3) where the token renders text, 3:1
 *    (WCAG 1.4.11) where it is a fill edge or a ring.
 */

const css = readFileSync(path.resolve(__dirname, 'tailwind.css'), 'utf8')

/**
 * The same stylesheet with comment text removed.
 *
 * @remarks Same reason as the corvus file: prose about a token is not a use of
 * it, and this block's comments quote ramp steps and ratios by name.
 */
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, ' ')

/** An `oklch(L C H)` triple, L in 0..1. */
type Oklch = readonly [number, number, number]

/**
 * Parse one `oklch(...)` function into its three components.
 *
 * @param value - e.g. `oklch(0.511 0.096 186.391)` or `oklch(98.5% 0 none)`.
 * @returns Lightness (0..1), chroma, hue in degrees.
 */
function parseOklch(value: string): Oklch {
  const inner = /oklch\(([^)]*)\)/.exec(value)?.[1]
  expect(inner, `${value} must be an oklch() colour`).toBeDefined()
  const parts = (inner as string).trim().split(/\s+/)
  expect(parts.length, `${value} must have three components`).toBe(3)
  const num = (raw: string) => {
    // `none` is a real CSS Color 4 keyword and Tailwind's own ramp uses it for
    // an achromatic hue (`--color-zinc-50: oklch(98.5% 0 none)`); it means
    // "missing", which behaves as 0 here.
    if (raw === 'none') return 0
    const scaled = raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : NaN
    return raw.endsWith('%') ? scaled : Number(raw)
  }
  const [l, c, h] = parts.map(num)
  return [l, c, h]
}

/**
 * Oklab/Oklch → linear sRGB, per the CSS Color 4 matrices.
 *
 * @remarks Deliberately unclamped before the caller clamps: a colour outside
 * the sRGB gamut would otherwise be silently rounded toward a ratio it does
 * not have. Every value here is an in-gamut Tailwind ramp step, and the clamp
 * in {@link luminance} is what keeps a future out-of-gamut token honest rather
 * than merely quiet.
 */
function oklchToLinearSrgb([L, C, hDeg]: Oklch): [number, number, number] {
  const h = (hDeg * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
}

/** WCAG 2.x relative luminance of an oklch colour. */
function luminance(colour: Oklch): number {
  const [r, g, b] = oklchToLinearSrgb(colour).map((v) =>
    Math.min(1, Math.max(0, v)),
  )
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio between two opaque oklch colours. */
function contrast(a: Oklch, b: Oklch): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/**
 * Read one custom property out of a named rule block.
 *
 * @remarks Newline-anchored for the same reason the corvus file anchors: the
 * shadcn block's selectors are short and one is a substring of several others
 * in this stylesheet. Read from `cssCode` so a value quoted in prose — and
 * this block quotes several — cannot win over the declaration.
 *
 * @param selector - The rule's selector, matched literally.
 * @param name - Property name without the leading dashes.
 * @returns The declared colour.
 */
function token(selector: string, name: string): Oklch {
  return parseOklch(declaration(selector, name))
}

/**
 * The raw `oklch(...)` text of one custom property in a named rule block.
 *
 * @remarks Shared by {@link token} and {@link tint}; split out so the one
 * alpha-bearing declaration in the block is read by the same anchored lookup
 * as every opaque one, rather than by a second regex that could drift.
 */
function declaration(selector: string, name: string): string {
  const start = cssCode.indexOf(`\n${selector} {`)
  expect(start, `${selector} block must exist in tailwind.css`).toBeGreaterThan(
    -1,
  )
  const block = cssCode.slice(start + 1, cssCode.indexOf('\n}', start))
  const found = new RegExp(`--${name}:\\s*(oklch\\([^)]*\\))`).exec(block)?.[1]
  expect(
    found,
    `${selector} must declare --${name} as an oklch() colour`,
  ).toBeDefined()
  return found as string
}

/**
 * Read a colour that may carry an alpha: `oklch(L C H)` or `oklch(L C H / A)`.
 *
 * @remarks Only the badge tint uses this (#230): its dark value is teal-900 at
 * 40%, exactly what the `bg-teal-900/40` it replaced resolved to, so the tint
 * cannot be measured until it is composited over what it sits on. An opaque
 * declaration reads as alpha 1.
 *
 * @returns The opaque colour and its alpha (0..1).
 */
function tint(
  selector: string,
  name: string,
): { colour: Oklch; alpha: number } {
  const raw = declaration(selector, name)
  const [colourPart, alphaPart] = raw.replace(/^oklch\(|\)$/g, '').split('/')
  const colour = parseOklch(`oklch(${colourPart.trim()})`)
  if (alphaPart === undefined) return { colour, alpha: 1 }
  const a = alphaPart.trim()
  const alpha = a.endsWith('%') ? Number(a.slice(0, -1)) / 100 : Number(a)
  expect(Number.isFinite(alpha), `${raw} must have a numeric alpha`).toBe(true)
  return { colour, alpha }
}

/** sRGB transfer: linear to gamma-encoded, per IEC 61966-2-1. */
const encode = (v: number) =>
  v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055
/** sRGB transfer: gamma-encoded to linear. */
const decode = (v: number) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4

/**
 * WCAG luminance of a translucent colour composited over an opaque backdrop.
 *
 * @remarks Blended in gamma-encoded sRGB, which is what browsers do when they
 * paint a translucent background over its parent — not in linear light and
 * not in oklab (`color-mix(in oklab, …)` only builds the translucent colour;
 * the compositing onto the page is still sRGB).
 */
function compositeLuminance(fg: Oklch, alpha: number, bg: Oklch): number {
  const f = oklchToLinearSrgb(fg).map((v) =>
    encode(Math.min(1, Math.max(0, v))),
  )
  const b = oklchToLinearSrgb(bg).map((v) =>
    encode(Math.min(1, Math.max(0, v))),
  )
  const [r, g, bl] = f.map((v, i) => decode(alpha * v + (1 - alpha) * b[i]))
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl
}

/**
 * The Tailwind v4.3.3 ramp steps this stylesheet is allowed to use.
 *
 * @remarks Copied from `node_modules/tailwindcss/theme.css`. They are
 * duplicated here on purpose rather than parsed out of the package: this file's
 * job is to state what the site's palette IS, and reading the same numbers the
 * subject reads would make the identity assertions tautological under a
 * Tailwind upgrade that moved a step. A future upgrade that shifts a ramp
 * should fail here and be looked at, not pass silently.
 */
const RAMP = {
  white: [1, 0, 0],
  'teal-50': [0.984, 0.014, 180.72],
  'teal-200': [0.91, 0.096, 180.426],
  'teal-300': [0.855, 0.138, 181.071],
  'teal-400': [0.777, 0.152, 181.912],
  'teal-500': [0.704, 0.14, 182.503],
  'teal-600': [0.6, 0.118, 184.704],
  'teal-700': [0.511, 0.096, 186.391],
  'teal-800': [0.437, 0.078, 188.216],
  'teal-900': [0.386, 0.063, 188.416],
  'zinc-50': [0.985, 0, 0],
  'zinc-100': [0.967, 0.001, 286.375],
  'zinc-200': [0.92, 0.004, 286.32],
  'zinc-600': [0.442, 0.017, 285.786],
  'zinc-400': [0.705, 0.015, 286.067],
  'zinc-800': [0.274, 0.006, 286.033],
  'zinc-900': [0.21, 0.006, 285.885],
  'zinc-950': [0.141, 0.005, 285.823],
} as const satisfies Record<string, Oklch>

const LIGHT = ':root'
const DARK = '.dark'

const TEXT_AA = 4.5
const NON_TEXT_AA = 3

/** Assert with the measured ratio in the failure message, not just a boolean. */
function expectRatio(fg: Oklch, bg: Oklch, floor: number, what: string) {
  const ratio = contrast(fg, bg)
  expect(
    ratio,
    `${what}: measured ${ratio.toFixed(2)}:1, floor ${floor}:1`,
  ).toBeGreaterThanOrEqual(floor)
}

/** Assert a declared token IS a named ramp step, to three decimals. */
function expectStep(
  selector: string,
  name: string,
  step: keyof typeof RAMP,
): Oklch {
  const actual = token(selector, name)
  const want = RAMP[step] as unknown as Oklch
  expect(
    actual.map((n) => Number(n.toFixed(3))),
    `${selector} --${name} must be ${step}`,
  ).toEqual(want.map((n) => Number(n.toFixed(3))))
  return actual
}

describe('shadcn token layer — palette identity (#190)', () => {
  it('paints --primary with the site CTA teal in BOTH themes, not a zinc step', () => {
    // The regression this file exists for. The brand fill is teal-700 with
    // white text and it does NOT invert: `src/components/Button.tsx`
    // (`bg-teal-700 … dark:bg-teal-700`) and `--corvus-accent-solid` both hold
    // one value across themes, so a shadcn `default` Button reads as their
    // sibling rather than as a near-black (light) / near-white (dark) slab.
    expectStep(LIGHT, 'primary', 'teal-700')
    expectStep(DARK, 'primary', 'teal-700')
    expectStep(LIGHT, 'primary-foreground', 'white')
    expectStep(DARK, 'primary-foreground', 'white')
  })

  it('keeps the brand hover on the site doctrine: teal-800, BOTH themes', () => {
    // `hover:bg-primary-hover` on `ui/button.tsx`'s `default` variant. The
    // stock shadcn hover is `bg-primary/90`, which composites the fill over
    // the page and LIGHTENS in light mode; the site's written rule is that
    // hover DARKENS, and `Button.tsx` / `--corvus-accent-solid` have shipped
    // teal-700 -> teal-800 since #113.
    expectStep(LIGHT, 'primary-hover', 'teal-800')
    expectStep(DARK, 'primary-hover', 'teal-800')
  })

  it('paints --link-accent with the site link teal, and INVERTS it (#202)', () => {
    // The ink counterpart to --primary's fill, and the one role in this block
    // that must invert. Identity is also the colour-unchanged receipt for
    // #202: these two steps are exactly what the literal
    // `text-teal-700 dark:text-teal-400` the 13 call sites carried before
    // resolved to, because `text-teal-700` reads Tailwind's own
    // `--color-teal-700` and RAMP below is a transcription of that file. If a
    // future edit moves the token off the step, the utility it replaced and
    // the token stop agreeing and this fails.
    expectStep(LIGHT, 'link-accent', 'teal-700')
    expectStep(DARK, 'link-accent', 'teal-400')
    // Not --primary: that pair is IDENTICAL across themes on purpose, which is
    // legal for a fill edge (3.69:1 dark, over 1.4.11's 3:1) and illegal for
    // 14px ink (under 1.4.3's 4.5:1). Asserting the inversion is what stops a
    // future "harmonize the teals" sweep from collapsing the two roles back
    // together — the #190 confusion this token exists to end.
    expect(
      token(LIGHT, 'link-accent'),
      '--link-accent must not be the same value in both themes',
    ).not.toEqual(token(DARK, 'link-accent'))
    // And it reaches `text-link-accent` by the SAME route every other role in
    // this block takes — a `--color-*` entry in `@theme inline` — rather than
    // a second mechanism invented for it. Without this line the token could be
    // correct and unreachable, and every call site would silently inherit.
    expect(
      /--color-link-accent:\s*var\(--link-accent\)/.test(cssCode),
      '--link-accent must be exposed as a utility via @theme inline',
    ).toBe(true)
  })

  it('gives the link ink a hover step that DARKENS in light (#231)', () => {
    // Brandon, 2026-11-25: link hover darkens in light mode. The six links
    // that hovered carried the literal `hover:text-teal-600
    // dark:hover:text-teal-300`, and teal-600 both LIGHTENED the teal-700 rest
    // and fell to 3.66:1 on white. Light moves to teal-800; dark keeps the
    // teal-300 it already rendered.
    expectStep(LIGHT, 'link-accent-hover', 'teal-800')
    expectStep(DARK, 'link-accent-hover', 'teal-300')
    expect(
      /--color-link-accent-hover:\s*var\(--link-accent-hover\)/.test(cssCode),
      '--link-accent-hover must be exposed as a utility via @theme inline',
    ).toBe(true)
  })

  it('gives the teal chip its own ink-on-tint pair (#230)', () => {
    // Light is exactly the literal `bg-teal-50 text-teal-700` the three chips
    // carried. Dark unifies two spellings (teal-200 on teal-900/40 in
    // `ArticleMeta` and `ArticlesExplorer`, teal-300 on teal-950/50 in
    // `TechCard`) on the majority pair — a deliberate change for `TechCard`.
    expectStep(LIGHT, 'badge-accent', 'teal-700')
    expectStep(DARK, 'badge-accent', 'teal-200')
    expectStep(LIGHT, 'badge-accent-surface', 'teal-50')
    const darkTint = tint(DARK, 'badge-accent-surface')
    const want = RAMP['teal-900'] as unknown as Oklch
    expect(
      darkTint.colour.map((n) => Number(n.toFixed(3))),
      '.dark --badge-accent-surface must be teal-900',
    ).toEqual(want.map((n) => Number(n.toFixed(3))))
    expect(darkTint.alpha, '.dark --badge-accent-surface must be at 40%').toBe(
      0.4,
    )
    for (const name of ['badge-accent', 'badge-accent-surface']) {
      expect(
        new RegExp(`--color-${name}:\\s*var\\(--${name}\\)`).test(cssCode),
        `--${name} must be exposed as a utility via @theme inline`,
      ).toBe(true)
    }
  })

  it('leaves --corvus-accent as the single alias of that pair, not a copy', () => {
    // #202's reconciliation. `.corvus-surface` used to declare the same pair
    // in Tailwind v3 hexes (#2dd4bf / #0f766e) — a second definition of one
    // role, and one that had drifted off the v4 ramp its own comment named.
    // It is now `var(--link-accent)`, and the light `.corvus-surface`
    // override no longer redefines it. Both halves are asserted: the alias is
    // present, and no hex declaration of it survives anywhere.
    expect(
      /--corvus-accent:\s*var\(--link-accent\)/.test(cssCode),
      '--corvus-accent must alias --link-accent',
    ).toBe(true)
    expect(
      /--corvus-accent:\s*#/.test(cssCode),
      '--corvus-accent must have no hex declaration left',
    ).toBe(false)
  })

  it('keeps the secondary hover on the same doctrine: one notch DOWN the zinc ramp', () => {
    // `hover:bg-secondary-hover` on `ui/button.tsx`'s `secondary` variant.
    // The stock shadcn hover is `bg-secondary/80`, which composites zinc-100
    // at 80% over the page and LIGHTENS in light mode — the last such alpha
    // hover on a fill in the file, and the thing `docs/STYLING.md` says not
    // to reintroduce. Named steps, so identity is assertable here exactly as
    // it is for `--primary-hover`.
    expectStep(LIGHT, 'secondary-hover', 'zinc-200')
    expectStep(DARK, 'secondary-hover', 'zinc-900')
  })

  it('names the surface roles as ramp steps in both themes', () => {
    // These carried no ramp-step name and no assertion before, while the
    // block's own header claimed every value was a named, pinned step. They
    // are named now, and `--foreground` on `--background` — the most-rendered
    // pair on the site — is pinned below.
    expectStep(LIGHT, 'background', 'white')
    expectStep(LIGHT, 'foreground', 'zinc-950')
    expectStep(LIGHT, 'card', 'white')
    expectStep(LIGHT, 'card-foreground', 'zinc-950')
    expectStep(LIGHT, 'popover', 'white')
    expectStep(LIGHT, 'popover-foreground', 'zinc-950')
    expectStep(DARK, 'background', 'zinc-950')
    expectStep(DARK, 'foreground', 'zinc-50')
    expectStep(DARK, 'card', 'zinc-900')
    expectStep(DARK, 'card-foreground', 'zinc-50')
    expectStep(DARK, 'popover', 'zinc-900')
    expectStep(DARK, 'popover-foreground', 'zinc-50')
  })

  it('paints --ring with the focus teal, matching the base-layer outline', () => {
    // `docs/STYLING.md`: "visible focus-visible rings (teal) on every
    // interactive element". The ring token had no relationship to that.
    // Light is teal-600 rather than the teal-500 the base layer carried before
    // #190, because teal-500 measures 2.42:1 on the light `--background` —
    // under 1.4.11. The base-layer rule was moved to teal-600 in the same
    // change and is asserted below, so the two agree.
    expectStep(LIGHT, 'ring', 'teal-600')
    expectStep(DARK, 'ring', 'teal-400')
  })

  it('keeps the neutral roles on the site zinc ramp, step for step', () => {
    // NOT a no-op assertion despite these values being unchanged by #190: the
    // scaffold's neutrals already WERE the site's zinc steps, and this is what
    // records that as a deliberate finding rather than a coincidence nobody
    // may rely on. `--accent` is shadcn's HOVER SURFACE, not the brand accent
    // (that is `--primary`) — which is why it stays neutral.
    expectStep(LIGHT, 'secondary', 'zinc-100')
    expectStep(LIGHT, 'secondary-foreground', 'zinc-900')
    expectStep(LIGHT, 'muted', 'zinc-100')
    expectStep(LIGHT, 'accent', 'zinc-100')
    expectStep(LIGHT, 'accent-foreground', 'zinc-900')
    expectStep(DARK, 'secondary', 'zinc-800')
    expectStep(DARK, 'secondary-foreground', 'zinc-50')
    expectStep(DARK, 'muted', 'zinc-800')
    expectStep(DARK, 'accent', 'zinc-800')
    expectStep(DARK, 'accent-foreground', 'zinc-50')
  })

  it('lifts the light --muted-foreground to a step that clears AA on --muted', () => {
    // zinc-500 measures 4.39:1 on zinc-100 — a near miss, and the one place
    // the scaffold's neutrals were not already right. Dark was always fine
    // (zinc-400 on zinc-800 is 5.66:1), so only light moves.
    expectStep(LIGHT, 'muted-foreground', 'zinc-600')
    expectStep(DARK, 'muted-foreground', 'zinc-400')
  })
})

/**
 * Every themed pair, in both themes, against the floor its role carries.
 *
 * @remarks The roles come from the primitives that consume them, read at
 * `src/components/ui/button.tsx`. The `default` variant paints the primary
 * fill and its foreground label; `secondary` does the same with the secondary
 * pair; `outline` and `ghost` hover to the accent pair; and
 * `focus-visible:border-ring` paints the ring at full opacity. A fill's own
 * edge against the page is non-text UI (1.4.11); the label on it is text
 * (1.4.3).
 */
describe('shadcn token layer — WCAG floors in both themes (#190)', () => {
  const bg = {
    light: token(LIGHT, 'background'),
    dark: token(DARK, 'background'),
  }

  for (const theme of ['light', 'dark'] as const) {
    const sel = theme === 'light' ? LIGHT : DARK
    const page = bg[theme]

    describe(`[${theme}]`, () => {
      it('primary: label on the fill, and the fill against the page', () => {
        expectRatio(
          token(sel, 'primary-foreground'),
          token(sel, 'primary'),
          TEXT_AA,
          `[${theme}] --primary-foreground on --primary`,
        )
        expectRatio(
          token(sel, 'primary'),
          page,
          NON_TEXT_AA,
          `[${theme}] --primary fill edge on --background`,
        )
      })

      it('surfaces: body text on the page, on a card and in a popover', () => {
        // The most-rendered pair in the layer, and previously unasserted.
        expectRatio(
          token(sel, 'foreground'),
          page,
          TEXT_AA,
          `[${theme}] --foreground on --background`,
        )
        expectRatio(
          token(sel, 'card-foreground'),
          token(sel, 'card'),
          TEXT_AA,
          `[${theme}] --card-foreground on --card`,
        )
        expectRatio(
          token(sel, 'popover-foreground'),
          token(sel, 'popover'),
          TEXT_AA,
          `[${theme}] --popover-foreground on --popover`,
        )
      })

      it('primary hover: the label holds, and the step DARKENS', () => {
        // Two assertions, because the doctrine has two halves. The label floor
        // is absolute; the direction is what distinguishes this hover from
        // shadcn's stock `bg-primary/90`, which lightens in light mode.
        //
        // Deliberately NOT asserted: the hovered fill's own edge against the
        // page. It is 7.53:1 in light but 2.64:1 in dark, under 1.4.11. That
        // is pre-existing for `ui/button.tsx`'s `teal` variant, which has
        // shipped teal-700 -> teal-800 since #113; for `default` it is a
        // deliberate regression, since shadcn's stock `bg-primary/90`
        // composited to 3.18:1 in dark. The REST fill carries the boundary
        // (pinned above) and the label never drops. Recorded in the
        // `--primary-hover` comment in `tailwind.css` and left to the
        // `default`/`teal` retirement-and-hover-step ticket rather than pinned
        // to a floor it misses.
        expectRatio(
          token(sel, 'primary-foreground'),
          token(sel, 'primary-hover'),
          TEXT_AA,
          `[${theme}] --primary-foreground on --primary-hover`,
        )
        const rest = luminance(token(sel, 'primary'))
        const hover = luminance(token(sel, 'primary-hover'))
        expect(
          hover,
          `[${theme}] --primary-hover must be DARKER than --primary: ` +
            `luminance ${hover.toFixed(4)} vs ${rest.toFixed(4)}`,
        ).toBeLessThan(rest)
      })

      it('link accent: ink on the page, on a card and in a popover (#202)', () => {
        // A TEXT role in every one of its call sites — nav links, `CMSLink`,
        // the `link` Button variant, `Card`'s "Read more", the consent links,
        // Corvus's markdown links — so 1.4.3's 4.5:1, never 1.4.11's 3:1.
        // Asserted on all three surfaces because the token renders on all
        // three: `Card` is a card, `CMSLink` lands inside popovers and on the
        // page. Light is 5.39:1 on white, dark is 10.66:1 on zinc-950.
        for (const [surface, label] of [
          ['background', 'the page'],
          ['card', 'a card'],
          ['popover', 'a popover'],
        ] as const) {
          expectRatio(
            token(sel, 'link-accent'),
            token(sel, surface),
            TEXT_AA,
            `[${theme}] --link-accent on --${surface} (${label})`,
          )
        }
      })

      it('link accent hover: ink on every surface, and moves AWAY from the page (#231)', () => {
        // Same three surfaces as the resting ink, same 1.4.3 floor: a hovered
        // link is still text. Light teal-800 is 7.53:1 on white; dark teal-300
        // is 13.52:1 on zinc-950 and 12.05:1 on the zinc-900 card/popover.
        for (const surface of ['background', 'card', 'popover'] as const) {
          expectRatio(
            token(sel, 'link-accent-hover'),
            token(sel, surface),
            TEXT_AA,
            `[${theme}] --link-accent-hover on --${surface}`,
          )
        }
        // The direction, stated so it holds in BOTH themes: the hovered ink
        // contrasts with the page MORE than the resting ink does. In light
        // that is "darker" (Brandon's 2026-11-25 call); in dark it is
        // "lighter". The pre-#231 teal-600 fails this in light (3.66:1 vs
        // 5.39:1) — the regression the assertion exists for.
        const rest = contrast(token(sel, 'link-accent'), page)
        const hover = contrast(token(sel, 'link-accent-hover'), page)
        expect(
          hover,
          `[${theme}] --link-accent-hover must contrast with the page more ` +
            `than --link-accent: ${hover.toFixed(2)}:1 vs ${rest.toFixed(2)}:1`,
        ).toBeGreaterThan(rest)
      })

      it('link accent hover as the hover of neutral ink: on the hover surfaces (#464)', () => {
        // Nine chrome sites rest on zinc ink and turn teal on hover: the
        // header nav, the footer links and its agent row, "Manage Cookies",
        // the article byline, the social links, Corvus's send button,
        // TechCard's details toggle and the chat's "scroll to latest" pill.
        // They carried literal teal-500 and teal-600 hovers (2.42:1 and
        // 3.66:1 on white, under 1.4.3) and now take the link's hover ink,
        // `hover:text-link-accent-hover` (teal-800 light, teal-300 dark).
        // Its page/card/popover floors are pinned above; these are the extra
        // surfaces those sites paint under the hovered ink: the header pill
        // (white/90 light, zinc-800/90 dark, read as the opaque step, which
        // is the worse case in dark), Corvus's send-button hover fill
        // (zinc-100 light, zinc-800 dark) and the chat pill (white light,
        // zinc-900 dark).
        const surfaces =
          theme === 'light'
            ? (['white', 'zinc-100'] as const)
            : (['zinc-800', 'zinc-900'] as const)
        for (const step of surfaces) {
          expectRatio(
            token(sel, 'link-accent-hover'),
            RAMP[step] as unknown as Oklch,
            TEXT_AA,
            `[${theme}] --link-accent-hover on ${step}`,
          )
        }
        // The header's hovered nav link stays distinct from the active one,
        // which rests on --link-accent: hover is never the active ink.
        expect(token(sel, 'link-accent-hover')).not.toEqual(
          token(sel, 'link-accent'),
        )
      })

      it('badge accent: chip ink on its own tint, over the page and a card (#230)', () => {
        // Measured against the TINT, not the page — the chip's ink never sits
        // on the page directly. The tint is translucent in dark, so it is
        // composited over each surface a chip renders on first: the page
        // (`ArticleMeta`, `ArticlesExplorer`) and a card (`TechCard`).
        // Light 5.17:1; dark 12.82:1 over zinc-950 and 11.47:1 over zinc-900.
        const ink = luminance(token(sel, 'badge-accent'))
        const { colour, alpha } = tint(sel, 'badge-accent-surface')
        for (const surface of ['background', 'card'] as const) {
          const under = compositeLuminance(colour, alpha, token(sel, surface))
          const [hi, lo] = [ink, under].sort((x, y) => y - x)
          const ratio = (hi + 0.05) / (lo + 0.05)
          expect(
            ratio,
            `[${theme}] --badge-accent on --badge-accent-surface over ` +
              `--${surface}: measured ${ratio.toFixed(2)}:1, floor ${TEXT_AA}:1`,
          ).toBeGreaterThanOrEqual(TEXT_AA)
        }
      })

      it('destructive: error ink on the page and on a card (#377)', () => {
        // `--destructive` became a rendered TEXT role with the sign-up form:
        // its field and form errors are `text-destructive` on a card, and an
        // `aria-invalid` Input takes it as its border. So 1.4.3's 4.5:1 for
        // the ink, which also clears 1.4.11's 3:1 for the border. Light is
        // 4.76:1 on white; dark is 6.13:1 on the zinc-900 card. The FILL pair
        // (`--destructive-foreground` on `--destructive`, the `destructive`
        // Button variant) is still rendered by nothing and still unpinned.
        for (const surface of ['background', 'card'] as const) {
          expectRatio(
            token(sel, 'destructive'),
            token(sel, surface),
            TEXT_AA,
            `[${theme}] --destructive ink on --${surface}`,
          )
        }
      })

      it('secondary and accent: label on the surface', () => {
        expectRatio(
          token(sel, 'secondary-foreground'),
          token(sel, 'secondary'),
          TEXT_AA,
          `[${theme}] --secondary-foreground on --secondary`,
        )
        expectRatio(
          token(sel, 'accent-foreground'),
          token(sel, 'accent'),
          TEXT_AA,
          `[${theme}] --accent-foreground on --accent`,
        )
      })

      it('secondary hover: the label holds, and the step DARKENS', () => {
        // The same two halves as the primary-hover case above, and pinned at
        // the same threshold for the same reason: `--secondary-hover` is the
        // fill sitting behind `--secondary-foreground` text, so the label
        // floor is 1.4.3's 4.5:1 (13.98:1 light, 16.98:1 dark).
        //
        // Deliberately NOT asserted — again as for `--primary-hover`, and for
        // a reason that applies to `--secondary` itself: this pair is a
        // low-emphasis SURFACE, not a fill edge. zinc-100 on white is 1.27:1
        // by construction, and the rest step is not pinned against the page
        // either (see 'secondary and accent: label on the surface'), so
        // pinning the hover step there would hold the hover to a floor the
        // role it hovers has never been held to.
        expectRatio(
          token(sel, 'secondary-foreground'),
          token(sel, 'secondary-hover'),
          TEXT_AA,
          `[${theme}] --secondary-foreground on --secondary-hover`,
        )
        const rest = luminance(token(sel, 'secondary'))
        const hover = luminance(token(sel, 'secondary-hover'))
        expect(
          hover,
          `[${theme}] --secondary-hover must be DARKER than --secondary: ` +
            `luminance ${hover.toFixed(4)} vs ${rest.toFixed(4)}`,
        ).toBeLessThan(rest)
      })

      it('muted-foreground: text on the page AND on the muted surface', () => {
        // Both, because `text-muted-foreground` is used over each — a token
        // that only cleared the page would fail the moment it landed in a
        // `bg-muted` panel.
        expectRatio(
          token(sel, 'muted-foreground'),
          page,
          TEXT_AA,
          `[${theme}] --muted-foreground on --background`,
        )
        expectRatio(
          token(sel, 'muted-foreground'),
          token(sel, 'muted'),
          TEXT_AA,
          `[${theme}] --muted-foreground on --muted`,
        )
      })

      it('ring: a non-text indicator against the page', () => {
        expectRatio(
          token(sel, 'ring'),
          page,
          NON_TEXT_AA,
          `[${theme}] --ring on --background`,
        )
      })
    })
  }
})

/**
 * The base-layer `focus-visible` outline, which is a different mechanism from
 * `--ring` and was the one focus indicator nothing asserted.
 *
 * @remarks `@layer base` draws `outline: 2px solid var(--color-teal-N)` in a
 * zero-specificity `:where()` rule, with an `outline-color` override under
 * `.dark`. What this pins is that base rule's step; how far the rule reaches
 * is a separate question (components that set their own `focus-visible:`
 * utility override it). Those are Tailwind ramp variables rather than declarations in the shadcn
 * block, so {@link token} cannot read them; the step NAME is parsed out of the
 * rule instead and its ratio re-derived from {@link RAMP}. That keeps the
 * assertion honest in both directions — changing the rule to a step that does
 * not clear the floor fails here, and so does changing it to a step this file
 * does not know.
 */
describe('base-layer focus-visible outline (#190)', () => {
  /** The ramp step named by a `var(--color-<step>)` in the matched rule. */
  function outlineStep(pattern: RegExp): keyof typeof RAMP {
    // Exactly one rule, not merely a first one: `exec` would take the earliest
    // match and leave a second outline rule added later silently unchecked.
    const matches = [...cssCode.matchAll(new RegExp(pattern, 'g'))]
    expect(
      matches.length,
      `expected exactly one focus-visible outline matching ${pattern}`,
    ).toBe(1)
    const step = matches[0]?.[1]
    expect(step, `no focus-visible outline matched ${pattern}`).toBeDefined()
    expect(
      Object.keys(RAMP),
      `outline step ${step} is not in this file's RAMP table`,
    ).toContain(step)
    return step as keyof typeof RAMP
  }

  it('light: the sitewide outline clears 1.4.11 on the page', () => {
    // teal-500 measured 2.42:1 here — under the 3:1 non-text floor. teal-600
    // is 3.66:1, and is the step `--ring` already uses.
    const step = outlineStep(/outline:\s*2px solid var\(--color-(teal-\d+)\)/)
    expectRatio(
      RAMP[step] as unknown as Oklch,
      token(LIGHT, 'background'),
      NON_TEXT_AA,
      `[light] base-layer outline (${step}) on --background`,
    )
  })

  it('dark: the outline override clears 1.4.11 on the page', () => {
    const step = outlineStep(/outline-color:\s*var\(--color-(teal-\d+)\)/)
    expectRatio(
      RAMP[step] as unknown as Oklch,
      token(DARK, 'background'),
      NON_TEXT_AA,
      `[dark] base-layer outline (${step}) on --background`,
    )
  })
})

/**
 * No call site writes a literal teal hover on text (#231, #464).
 *
 * @remarks The hover ink is a token, `hover:text-link-accent-hover`, whether
 * the text rests on `text-link-accent` or on zinc. A
 * literal `hover:text-teal-*` is how both regressions shipped: teal-500 and
 * teal-600 are under 4.5:1 on white, and a light-only literal overrode the
 * dark ink. Tests and stories are skipped because they quote the class to
 * assert its absence; comments are skipped because prose naming the old
 * class is not a use of it.
 */
describe('no literal teal hover on text (#464)', () => {
  const root = path.resolve(__dirname, '..')

  /** Every `.ts`/`.tsx` source file under `src/`, tests and stories excluded. */
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return sourceFiles(full)
      if (!/\.tsx?$/.test(entry.name)) return []
      if (/\.(test|stories)\.tsx?$/.test(entry.name)) return []
      return [full]
    })
  }

  /**
   * Every literal teal text hover in a file's code, comments excluded.
   *
   * @remarks Reads the parsed AST, not the raw text, so a comment is never
   * a match (comments are not nodes) and a string that merely looks like one
   * is still read: a regex that strips `//…` as a line comment also eats
   * `href="//example.com" className="hover:text-teal-500"` (CodeRabbit on
   * #522). Class names reach the DOM through string literals, template
   * literal parts and JSX text, so those are the nodes searched.
   */
  function tealHovers(fileName: string, code: string): string[] {
    const source = ts.createSourceFile(
      fileName,
      code,
      ts.ScriptTarget.Latest,
      false,
      fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const found: string[] = []
    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node) ||
        ts.isJsxText(node)
      ) {
        found.push(...(node.text.match(/hover:text-teal-\d+/g) ?? []))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found
  }

  it('reads strings, not comments', () => {
    // A protocol-relative URL before the class must not hide it.
    expect(
      tealHovers(
        'x.tsx',
        'const a = <a href="//example.com" className="hover:text-teal-500" />',
      ),
    ).toEqual(['hover:text-teal-500'])
    expect(
      tealHovers('x.ts', 'const b = `x ${y} hover:text-teal-600`'),
    ).toEqual(['hover:text-teal-600'])
    // Prose about the old class is not a use of it.
    expect(
      tealHovers(
        'x.ts',
        '// was hover:text-teal-600\n/* hover:text-teal-500 */ const c = 1',
      ),
    ).toEqual([])
  })

  it('finds none outside tests and stories', () => {
    const offenders = sourceFiles(root).flatMap((file) =>
      tealHovers(file, readFileSync(file, 'utf8')).map(
        (match) => `${path.relative(root, file)}: ${match}`,
      ),
    )
    expect(offenders, 'use hover:text-link-accent-hover instead').toEqual([])
  })
})
