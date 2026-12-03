import { describe, expect, test } from 'bun:test'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { InventoryStore } from '../../../src/stores/inventory-store'
import { installSkill } from '../../../src/services/install-service'
import { removeLocalSkill } from '../../../src/services/remove-service'
import { runDoctor } from '../../../src/services/doctor-service'

function makeTempHome() {
  return mkdtemp(join(tmpdir(), 'skillhub-store-test-'))
}

function makeTarget(slug: string) {
  return {
    agent: 'claude',
    rootDir: `/projects/${slug}`,
    installDir: `/projects/${slug}/.skillhub/skills/${slug}`,
    installedAt: new Date().toISOString(),
  }
}

describe('InventoryStore', () => {
  test('reads per-target versions without changing the original inventory and isolates new writes', async () => {
    const home = await makeTempHome()
    const store = new InventoryStore(home)
    const original = JSON.stringify({ schemaVersion: 2, records: [{
      registry: 'https://example.com', namespace: 'global', slug: 'example', targets: [
        { ...makeTarget('one'), version: '1.0.0', fingerprint: 'first', installedBy: ['direct'] },
        { ...makeTarget('two'), version: '2.0.0', fingerprint: 'second', installedBy: ['suite:example'] }
      ]
    }], suites: [{ untouched: true }] }, null, 2)
    await mkdir(dirname(store.legacyPath), { recursive: true })
    await writeFile(store.legacyPath, original)
    expect((await store.read()).items.map(item => item.version)).toEqual(['1.0.0', '2.0.0'])
    await store.upsertTarget('https://example.com', 'global', 'new', '3.0.0', makeTarget('new'))
    expect((await store.read()).items.map(item => item.version)).toEqual(['3.0.0', '1.0.0', '2.0.0'])
    expect(await readFile(store.legacyPath, 'utf-8')).toBe(original)
    expect(await store.removeTarget('https://example.com', 'global', 'new', makeTarget('new').installDir)).toBe(true)
    expect(await readFile(store.legacyPath, 'utf-8')).toBe(original)
  })

  test('blocks install and remove on an original CLI target before changing files', async () => {
    const home = await makeTempHome()
    const store = new InventoryStore(home)
    const root = join(home, 'skills')
    const target = { agent: 'custom', rootDir: root, installDir: join(root, 'example'), installedAt: '2026-01-01' }
    await mkdir(target.installDir, { recursive: true })
    await writeFile(join(target.installDir, 'SKILL.md'), 'original')
    const original = JSON.stringify({ items: [{ registry: 'https://example.com', namespace: 'global', slug: 'example', version: '1.0.0', targets: [target] }] })
    await mkdir(dirname(store.legacyPath), { recursive: true })
    await writeFile(store.legacyPath, original)
    const alias = join(home, 'alias')
    await symlink(root, alias)
    await expect(installSkill({ registry: 'https://example.com', namespace: 'global', slug: 'example', home, force: true,
      targets: [{ agent: 'custom', rootDir: alias, scope: 'user', source: 'explicit' }] })).rejects.toThrow('original CLI')
    await expect(store.assertIndependentTargets([join(alias, 'example', 'missing', 'nested')])).rejects.toThrow('original CLI')
    await expect(removeLocalSkill({ registry: 'https://example.com', slug: 'example', home })).rejects.toThrow('original CLI')
    expect(await readFile(join(target.installDir, 'SKILL.md'), 'utf-8')).toBe('original')
    expect(await readFile(store.legacyPath, 'utf-8')).toBe(original)
  })

  test('doctor leaves original targets and a malformed independent inventory untouched', async () => {
    const home = await makeTempHome()
    const project = join(home, 'project')
    const root = join(project, '.agents', 'skills')
    const target = { agent: 'generic', rootDir: root, installDir: join(root, 'example'), installedAt: '2026-01-01' }
    const metadata = { registry: 'https://example.com', namespace: 'global', slug: 'example', version: '1.0.0', agent: 'generic', installedAt: target.installedAt }
    await mkdir(join(target.installDir, '.skillhub'), { recursive: true })
    await writeFile(join(target.installDir, '.skillhub', 'metadata.json'), JSON.stringify(metadata))
    const store = new InventoryStore(home)
    await mkdir(dirname(store.legacyPath), { recursive: true })
    const original = JSON.stringify({ schemaVersion: 2, records: [{ ...metadata, targets: [{ ...target, version: metadata.version }] }] })
    await writeFile(store.legacyPath, original)
    const result = await runDoctor(project, home)
    expect(result.itemsScanned).toBe(0)
    expect(await store.readOwned()).toEqual({ items: [] })
    expect(await readFile(store.legacyPath, 'utf-8')).toBe(original)
    await writeFile(store.path, 'not json')
    await expect(runDoctor(project, home)).rejects.toThrow()
    expect(await readFile(store.path, 'utf-8')).toBe('not json')
    const newRoot = join(home, 'new-skills')
    await expect(installSkill({ registry: 'https://example.com', namespace: 'global', slug: 'new', home, force: true,
      targets: [{ agent: 'custom', rootDir: newRoot, scope: 'user', source: 'explicit' }] })).rejects.toThrow()
    expect(await readFile(store.path, 'utf-8')).toBe('not json')
  })

  test('5 sequential upsertTarget calls all persist', async () => {
    const home = await makeTempHome()
    const store = new InventoryStore(home)

    for (let i = 0; i < 5; i++) {
      await store.upsertTarget(
        'https://skill.xfyun.cn',
        'global',
        `skill-${i}`,
        '1.0.0',
        makeTarget(`skill-${i}`),
      )
    }

    const inventory = await store.read()
    expect(inventory.items).toHaveLength(5)
  })

  test('recovers from stale lock file', async () => {
    const home = await makeTempHome()
    const store = new InventoryStore(home)

    // Ensure the directory for the lock file exists
    await mkdir(dirname(store.path), { recursive: true })

    // Write a stale lock: dead PID + old timestamp
    const lockPath = `${store.path}.lock`
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, timestamp: Date.now() - 60000 }),
    )

    // upsertTarget should recover from the stale lock and succeed
    await store.upsertTarget(
      'https://skill.xfyun.cn',
      'global',
      'test-skill',
      '1.0.0',
      makeTarget('test-skill'),
    )

    const inventory = await store.read()
    expect(inventory.items).toHaveLength(1)
    expect(inventory.items[0]?.slug).toBe('test-skill')
  })

  test('removeTarget returns false when item not found', async () => {
    const home = await makeTempHome()
    const store = new InventoryStore(home)

    const result = await store.removeTarget(
      'https://skill.xfyun.cn',
      'global',
      'nonexistent',
      '/some/path',
    )
    expect(result).toBe(false)
  })

  test('removeTargetsByInstallDir returns 0 when no matches', async () => {
    const home = await makeTempHome()
    const store = new InventoryStore(home)

    // Seed one item so the inventory file exists
    await store.upsertTarget(
      'https://skill.xfyun.cn',
      'global',
      'existing-skill',
      '1.0.0',
      makeTarget('existing-skill'),
    )

    const removed = await store.removeTargetsByInstallDir('/nonexistent/path')
    expect(removed).toBe(0)

    // Original item should still be there
    const inventory = await store.read()
    expect(inventory.items).toHaveLength(1)
  })
})
