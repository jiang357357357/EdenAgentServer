import { DEFAULT_APPEARANCE, DEFAULT_PANEL_OPACITY, panelOpacitySchema, replyLengthSchema } from "@eden/api"
import { messageStyleSchema, type MessageStyle, baseThemeSchema, type BaseTheme, accentThemeSchema, type AccentTheme } from "@eden/api"
import { currentAccount } from "../accounts/index.ts"
import type { EdenDatabase } from "@eden/store"

/** UI preferences belong to this local runtime realm, independently of chat sessions. */
export class UiPreferenceRepository {
  constructor(private readonly database: EdenDatabase) {}
  replyLength(characterId: string) {
    const row = this.database.connection.prepare("SELECT value_json FROM runtime_settings WHERE key=?")
      .get(this.replyKey(characterId))
    try { return { length: replyLengthSchema.catch("medium").parse(row ? JSON.parse(String(row.value_json)) : undefined) } }
    catch { return { length: "medium" as const } }
  }
  updateReplyLength(characterId: string, length: unknown) {
    const value = replyLengthSchema.parse(length)
    this.database.connection.prepare("INSERT INTO runtime_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at")
      .run(this.replyKey(characterId), JSON.stringify(value), Date.now())
    return { length: value }
  }
  private replyKey(characterId: string) {
    return `ui.reply-length:${JSON.stringify([currentAccount()?.key ?? "local", characterId])}`
  }
  appearance() {
    const key = `ui.appearance:${currentAccount()?.key ?? "local"}`
    const row = this.database.connection.prepare("SELECT value_json FROM runtime_settings WHERE key=?").get(key)
    if (!row) return { ...DEFAULT_APPEARANCE }
    try {
      const value = JSON.parse(String(row.value_json)) as Record<string, unknown>
      const legacyScale = validFontScale(value.fontScale) ? value.fontScale : 100
      const chatFontScale = validFontScale(value.chatFontScale) ? value.chatFontScale : legacyScale
      const componentFontScale = validFontScale(value.componentFontScale) ? value.componentFontScale : legacyScale
      const panelOpacity = panelOpacitySchema.catch(DEFAULT_PANEL_OPACITY).parse(value.panelOpacity)
      if (validFontScale(chatFontScale) && validFontScale(componentFontScale)) {
        const messageStyle = messageStyleSchema.catch(DEFAULT_APPEARANCE.messageStyle).parse(value.messageStyle)
        const keywordHighlight = typeof value.keywordHighlight === "boolean" ? value.keywordHighlight : DEFAULT_APPEARANCE.keywordHighlight
        return { keywordHighlight, messageStyle, chatFontScale, componentFontScale, panelOpacity, baseTheme: baseThemeSchema.catch(DEFAULT_APPEARANCE.baseTheme).parse(value.baseTheme), backgroundMode: value.backgroundMode === "theme" ? "theme" as const : "wallpaper" as const, accentTheme: accentThemeSchema.catch(DEFAULT_APPEARANCE.accentTheme).parse(value.accentTheme) }
      }
    } catch {
      /* A corrupt preference falls back to the standard interface size. */
    }
    return { ...DEFAULT_APPEARANCE }
  }
  updateAppearance(input: { keywordHighlight?: boolean; messageStyle?: MessageStyle; chatFontScale: number; componentFontScale: number; panelOpacity?: number; accentTheme?: AccentTheme; baseTheme?: BaseTheme; backgroundMode?: "theme" | "wallpaper" }) {
    const key = `ui.appearance:${currentAccount()?.key ?? "local"}`
    this.database.connection.prepare(
      "INSERT INTO runtime_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
    ).run(key, JSON.stringify(input), Date.now())
    return this.appearance()
  }
  background() {
    const key = `ui.background:${currentAccount()?.key ?? "local"}`
    const row = this.database.connection.prepare("SELECT value_json FROM runtime_settings WHERE key=?").get(key)
    if (!row) return { opacity: 100, blur: 0, imageBlobId: null }
    try {
      const value = JSON.parse(String(row.value_json)) as Record<string, unknown>
      if (
        typeof value.opacity === "number" &&
        value.opacity >= 0 &&
        value.opacity <= 100 &&
        typeof value.blur === "number" &&
        value.blur >= 0 &&
        value.blur <= 30 &&
        (value.imageBlobId === null ||
          value.imageBlobId === undefined ||
          (typeof value.imageBlobId === "string" &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.imageBlobId)))
      ) {
        return { opacity: value.opacity, blur: value.blur, imageBlobId: value.imageBlobId ?? null }
      }
    } catch {
      /* A corrupt preference falls back to the visible default. */
    }
    return { opacity: 100, blur: 0, imageBlobId: null }
  }
  updateBackground(input: { opacity: number; blur: number; imageBlobId: string | null }) {
    if (input.imageBlobId) {
      const blob = this.database.connection.prepare("SELECT mime FROM blobs WHERE id=?").get(input.imageBlobId)
      if (!blob || !String(blob.mime).startsWith("image/")) throw new Error("Background image is unavailable")
    }
    const key = `ui.background:${currentAccount()?.key ?? "local"}`
    this.database.connection
      .prepare(
        "INSERT INTO runtime_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
      )
      .run(key, JSON.stringify(input), Date.now())
    return this.background()
  }
  get() {
    const account = currentAccount()
    if (account) {
      const row = this.database.connection
        .prepare("SELECT auto_scroll_enabled FROM account_ui_preferences WHERE account_key=?")
        .get(account.key)
      return { autoScrollEnabled: row ? row.auto_scroll_enabled === 1 : true }
    }
    const row = this.database.connection.prepare("SELECT auto_scroll_enabled FROM ui_preferences WHERE id=1").get()
    return { autoScrollEnabled: row ? row.auto_scroll_enabled === 1 : true }
  }
  update(input: { autoScrollEnabled: boolean }) {
    const account = currentAccount()
    if (account) {
      this.database.connection
        .prepare(
          `INSERT INTO account_ui_preferences VALUES(?,?) ON CONFLICT(account_key) DO UPDATE SET auto_scroll_enabled=excluded.auto_scroll_enabled`,
        )
        .run(account.key, Number(input.autoScrollEnabled))
      return this.get()
    }
    this.database.connection
      .prepare(
        `INSERT INTO ui_preferences(id,auto_scroll_enabled) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET auto_scroll_enabled=excluded.auto_scroll_enabled`,
      )
      .run(Number(input.autoScrollEnabled))
    return this.get()
  }
}

function validFontScale(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 80 && value <= 140
}
