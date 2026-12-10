import { expect, freshProfile, mockStorageEstimate, openApp, saveOpenMemoir, test, writeMemoir } from './support/app.ts'

test('first launch shows an empty library with a way to start', async ({ page }) => {
  await openApp(page)
  await expect(page).toHaveTitle(/Memoir/)
  await expect(page.getByRole('heading', { level: 1, name: 'Your days, written down.' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Choose photos' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'See an example' })).toBeVisible()

  // Nothing is saved yet, so there is nothing to back up or delete.
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByText('0 memoirs saved')).toBeVisible()
  await expect(page.getByText('Not backed up')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Back up library' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Delete all memoirs' })).toBeDisabled()
})

test('a memoir with a note, photos, people, a feeling and own words is saved, edited and survives a reload', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page, { notes: 'Rained in the afternoon.', ownWords: 'I want to remember the smell of the market.' })

  // The Reader shows what was written and what was typed. It is not saved until Save is pressed.
  await expect(page.getByRole('heading', { level: 2, name: 'Photo 1: the harbour' })).toBeVisible()
  await expect(page.getByText('I want to remember the smell of the market.')).toBeVisible()
  await expect(page.getByText('Rained in the afternoon.')).toBeVisible()
  await expect(page.getByText('3 photos · Romantic')).toBeVisible()

  // A feeling, from the Reader.
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Good', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await saveOpenMemoir(page)

  // People, from the Editor: Enter adds, and so does the Add button.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const people = page.getByLabel('People', { exact: true })
  await people.fill('Maya')
  await people.press('Enter')
  await people.fill('Jonas')
  await page.getByRole('button', { name: 'Add' }).first().click()
  const peopleList = page.getByRole('list', { name: 'People on this day' })
  await expect(peopleList).toContainText('Maya')
  await expect(peopleList).toContainText('Jonas')

  // The title and the own words are editable. Saving takes the edit.
  await page.getByLabel('Title').fill('A day by the sea')
  await page.getByLabel('In your own words').fill('The market smelled of oranges.')
  await expect(page.getByText('Unsaved changes')).toBeVisible()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()

  // A reload keeps the open memoir and everything that was added.
  await page.reload()
  await expect(page.getByLabel('Title')).toHaveValue('A day by the sea')
  await expect(page.getByRole('list', { name: 'People on this day' })).toContainText('Maya')
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'A day by the sea' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Good', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('With Maya, Jonas')).toBeVisible()
  await expect(page.getByText('The market smelled of oranges.')).toBeVisible()

  // And it is in the Library after a second reload from there.
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await page.reload()
  await expect(page.getByText('1 memoir', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Open A day by the sea/ })).toBeVisible()
})

test('a sealed memoir shows nothing of itself until its day, then opens', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page, { ownWords: 'A secret for later.' })
  await saveOpenMemoir(page)

  await page.getByRole('button', { name: 'Seal until a date' }).click()
  const dialog = page.getByRole('dialog', { name: 'Seal until a date' })
  await expect(dialog).toBeVisible()
  // The earliest day on offer is tomorrow: today is refused.
  const today = await page.evaluate(() => new Date().toISOString().slice(0, 10))
  await dialog.getByLabel('Open on').fill(today)
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Seal' })).toBeDisabled()
  const opens = await page.evaluate(() => new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10))
  await dialog.getByLabel('Open on').fill(opens)
  await dialog.getByRole('button', { name: 'Seal' }).click()

  // The Reader keeps only the day and the seal line.
  await expect(page.getByRole('heading', { level: 1, name: /^Sealed until/ })).toBeVisible()
  await expect(page.getByText('A secret for later.')).toHaveCount(0)
  await expect(page.getByText(/A day by the water/)).toHaveCount(0)

  // In the Library the row says "sealed" and does not name the memoir.
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect(page.getByRole('button', { name: /^Open sealed memoir/ })).toBeVisible()
  await expect(page.getByText('A day by the water')).toHaveCount(0)

  // Opening it early asks first. Saying no keeps it sealed.
  await page.getByRole('button', { name: /^Open sealed memoir/ }).click()
  page.once('dialog', (confirm) => void confirm.dismiss())
  await page.getByRole('button', { name: 'Open it now' }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Sealed until/ })).toBeVisible()

  // Four days on, the memoir opens by itself.
  await page.clock.setFixedTime(new Date(Date.now() + 4 * 86_400_000))
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'A day by the water' })).toBeVisible()
  await expect(page.getByText('A secret for later.')).toBeVisible()
})

test('one memoir can be deleted, then everything with Delete all', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await writeMemoir(page, { day: '2024-03-02' })
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect(page.getByText('2 memoirs', { exact: true })).toBeVisible()

  // Saying no to the question deletes nothing.
  page.once('dialog', (confirm) => {
    expect(confirm.message()).toContain('Delete "A day by the water" from this device?')
    void confirm.dismiss()
  })
  await page.getByRole('button', { name: /^Delete A day by the water/ }).first().click()
  await expect(page.getByText('2 memoirs', { exact: true })).toBeVisible()

  // Saying yes deletes that one only.
  page.once('dialog', (confirm) => void confirm.accept())
  await page.getByRole('button', { name: /^Delete A day by the water/ }).first().click()
  await expect(page.getByText('1 memoir', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('1 memoir', { exact: true })).toBeVisible()

  // Delete all asks, and Cancel leaves everything.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete all memoirs?' })
  await expect(dialog).toContainText('1 memoir')
  await dialog.locator('.dialog-footer').getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('1 memoir saved')).toBeVisible()

  // Confirming empties the library for good, also after a reload.
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete all', exact: true }).click()
  await expect(page.getByText('0 memoirs saved')).toBeVisible()
  await page.reload()
  await expect(page.getByText('0 memoirs saved')).toBeVisible()
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect(page.getByRole('heading', { level: 1, name: 'Your days, written down.' })).toBeVisible()
})

test('a backup to a file restores into a fresh browser profile', async ({ page, browser, baseURL }, testInfo) => {
  await openApp(page)
  await writeMemoir(page, { notes: 'Backed up note.', ownWords: 'Own words in the backup.' })
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('People', { exact: true }).fill('Maya')
  await page.getByLabel('People', { exact: true }).press('Enter')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()

  await page.getByRole('button', { name: 'Settings' }).click()
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const download = await downloading
  const file = testInfo.outputPath(download.suggestedFilename())
  await download.saveAs(file)
  await expect(page.locator('.settings-backup-notice')).toContainText('Backed up 1 memoir.')
  await expect(page.getByText('Last backed up just now')).toBeVisible()

  // A different profile has nothing, restores the file, and then has the memoir with its details.
  const other = await freshProfile(browser, baseURL)
  try {
    await openApp(other)
    await other.getByRole('button', { name: 'Settings' }).click()
    await expect(other.getByText('0 memoirs saved')).toBeVisible()
    await other.getByLabel('Restore backup').setInputFiles(file)
    await expect(other.getByText('1 memoir saved')).toBeVisible()
    await other.reload()
    await other.getByRole('button', { name: 'Library', exact: true }).first().click()
    await other.getByRole('button', { name: /^Open A day by the water/ }).click()
    await expect(other.getByText('Own words in the backup.')).toBeVisible()
    await expect(other.getByText('Backed up note.')).toBeVisible()
    await expect(other.getByText('With Maya')).toBeVisible()
    await expect(other.getByRole('button', { name: 'Good', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(other.getByRole('img', { name: 'Photo 1: the harbour' })).toBeVisible()
  } finally {
    await other.context().close()
  }
})

test('a password-protected backup asks for the password and refuses a wrong one', async ({ page, browser, baseURL }, testInfo) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByLabel('Protect backup with a password').check()
  await page.getByLabel('Password', { exact: true }).fill('correct horse')
  await page.getByLabel('Password again').fill('correct horse')
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const download = await downloading
  const file = testInfo.outputPath(download.suggestedFilename())
  await download.saveAs(file)

  const other = await freshProfile(browser, baseURL)
  try {
    await openApp(other)
    await other.getByRole('button', { name: 'Settings' }).click()
    await other.getByLabel('Restore backup').setInputFiles(file)
    const dialog = other.getByRole('dialog', { name: 'Open this backup' })
    await dialog.getByLabel('Password').fill('wrong')
    await dialog.getByRole('button', { name: 'Open backup' }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await dialog.getByLabel('Password').fill('correct horse')
    await dialog.getByRole('button', { name: 'Open backup' }).click()
    await expect(other.getByText('1 memoir saved')).toBeVisible()
  } finally {
    await other.context().close()
  }
})

test('Settings shows the library, the backup state and the storage lines', async ({ page }) => {
  // 41 MiB used of 2 GiB: plenty of room, so the line says how much is used and left and there is no warning.
  await mockStorageEstimate(page, 41 * 1024 * 1024, 2 * 1024 * 1024 * 1024)
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Settings' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'How stories are written' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'Library' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'Delete everything' })).toBeVisible()
  await expect(page.getByText('1 memoir saved')).toBeVisible()
  await expect(page.getByText('Not backed up')).toBeVisible()
  await expect(page.locator('.settings-storage')).toHaveText(/About \d+ MB used\. About 2 GB of space left\./)
  await expect(page.locator('.settings-space')).toHaveCount(0)

  // Writing a backup changes the line above it.
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  await downloading
  await expect(page.getByText('Last backed up just now')).toBeVisible()
})

test('Settings says when room is low, and the Library shows a low-storage bar that can be put off', async ({ page }) => {
  // 93% of the room is used: red.
  await mockStorageEstimate(page, 930 * 1024 * 1024, 1000 * 1024 * 1024)
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)

  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.locator('.settings-space')).toContainText('Storage is almost full.')
  await expect(page.locator('.settings-storage')).toContainText('used.')

  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  const bar = page.getByRole('region', { name: 'Low storage' })
  await expect(bar).toContainText('Storage is almost full.')
  await expect(bar.getByRole('button', { name: 'Back up' })).toBeVisible()

  // "Not now" puts it away, and it stays away after a reload (it is put off for a week).
  await bar.getByRole('button', { name: 'Not now' }).click()
  await expect(page.getByRole('region', { name: 'Low storage' })).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Library' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Low storage' })).toHaveCount(0)
  // Settings still says it: it is a status, not a prompt.
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.locator('.settings-space')).toContainText('Storage is almost full.')
})

test('the Library reminds about a backup after a month, and a backup clears the reminder', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect(page.getByRole('region', { name: 'Backup reminder' })).toHaveCount(0)

  // This device first saw the library 45 days ago.
  await page.evaluate(() => {
    localStorage.setItem('memoir.reminder-since.v1', new Date(Date.now() - 45 * 86_400_000).toISOString())
  })
  await page.reload()
  const bar = page.getByRole('region', { name: 'Backup reminder' })
  await expect(bar).toContainText("Your library hasn't been backed up yet.")

  // Back up from the bar: a file is saved and the bar goes.
  const downloading = page.waitForEvent('download')
  await bar.getByRole('button', { name: 'Back up' }).click()
  await downloading
  await expect(page.getByRole('region', { name: 'Backup reminder' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByText('Last backed up just now')).toBeVisible()
})
