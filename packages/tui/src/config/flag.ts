// Mini loads the config module, and must not bundle Core, so the flag hooks live here rather than in "./index".
import { useTuiApp } from "../context/runtime"
import { useConfig } from "."
import { flagEnabled } from "./flag-state"

/** Reactive accessor for the `rich_media` feature flag. */
export function useRichMedia() {
  const config = useConfig()
  const app = useTuiApp()
  return () => flagEnabled("rich_media", config.data.experimental, app.channel)
}

/**
 * Whether the transcript shows the files tools return: with rich media unless `session.image_preview` is false, and
 * otherwise only when it is true.
 */
export function useTranscriptMedia() {
  const config = useConfig()
  const richMedia = useRichMedia()
  return () =>
    richMedia() ? config.data.session?.image_preview !== false : config.data.session?.image_preview === true
}
