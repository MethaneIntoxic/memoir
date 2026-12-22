import { expect, libraryOf, liveRecord, seedLibrary, test, waitForMigration, type KillPoint, type Stored } from './harness.ts'

// The browser is killed (SIGKILL, every process of the profile) while Release B is migrating, at four places. `left` is
// what is on disk then: it shows the kill landed in the middle and not before or after.
const POINTS: Array<{ name: string; point: KillPoint; left: (stored: Stored) => void }> = [
  {
    name: 'while the first batch is being copied',
    point: { database: 'memoir.library', store: 'assets', nth: 10 },
    left: (stored) => {
      expect(stored.library?.counts.memoirs).toBe(0)
      expect(stored.library?.meta?.authoritative).toBe(false)
    },
  },
  {
    name: 'after the first batch, in the second',
    point: { database: 'memoir.library', store: 'memoirs', nth: 28 },
    left: (stored) => {
      expect(stored.library?.counts.memoirs).toBe(25)
      expect(stored.library?.meta?.authoritative).toBe(false)
    },
  },
  {
    name: 'in the commit',
    point: { database: 'memoir.library', store: 'meta', nth: 1, authoritative: true },
    left: (stored) => {
      expect(stored.library?.counts.memoirs).toBe(30)
      expect(stored.library?.meta?.authoritative).toBe(false)
      expect(liveRecord(stored)?.memoirs).toHaveLength(30)
    },
  },
  {
    name: 'after the commit, before the sentinel is written',
    point: { database: 'memoir.client', store: 'archive', nth: 1, key: 'memoir.archive' },
    left: (stored) => {
      expect(stored.library?.meta?.authoritative).toBe(true)
      expect(liveRecord(stored)?.v4).toBeUndefined()
      expect(liveRecord(stored)?.memoirs).toHaveLength(30)
    },
  },
]

for (const { name, point, left } of POINTS) {
  test(`B killed ${name} loses nothing`, async ({ rig }) => {
    await seedLibrary(rig)
    const a = await rig.open('a')
    const before = await libraryOf(a)
    expect(before).toHaveLength(30)
    await a.close()

    await rig.killDuring('b', point)
    left(await rig.inspect())

    const b = await rig.open('b')
    const migrated = await waitForMigration(rig)
    expect(migrated.library?.counts.memoirs).toBe(30)
    expect(migrated.library?.counts.assets).toBe(60)
    await b.reload()
    await expect(b.locator('.diary-open')).toHaveCount(30)
    expect(await libraryOf(b)).toEqual(before)
  })
}
