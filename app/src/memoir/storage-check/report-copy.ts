// Copying the report off the page. Pure of React, so it can be tested where the clipboard is missing.

export type CopyOutcome = 'copied' | 'selected'

/**
 * Tries the Clipboard API, then a selection copy, and otherwise leaves the text selected for the person to copy
 * by hand. `navigator.clipboard` is missing on plain http and in some old WebViews, and writeText can throw or
 * reject: none of that may crash the page.
 * `selectAndCopy` selects the report text and returns true only if the browser says it copied it.
 */
export async function copyReport(
  text: string,
  nav: { clipboard?: { writeText?: (text: string) => Promise<void> } | null } | null | undefined,
  selectAndCopy: () => boolean,
): Promise<CopyOutcome> {
  try {
    const clipboard = nav?.clipboard
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text)
      return 'copied'
    }
  } catch {
    // Fall through to the selection.
  }
  try {
    if (selectAndCopy()) return 'copied'
  } catch {
    // The text may still be selected.
  }
  return 'selected'
}

export const COPIED_MESSAGE = 'Copied.'
export const SELECTED_MESSAGE = 'Could not copy automatically. The text is selected: copy it by hand (touch and hold, then Copy).'
