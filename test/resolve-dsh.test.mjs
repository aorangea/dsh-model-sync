import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { findDshInstall, resolveProfileDir } from '../tools/resolve-dsh.mjs'

test('findDshInstall honours DSH_INSTALL', () => {
  const previous = process.env.DSH_INSTALL
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-sync-'))
  try {
    process.env.DSH_INSTALL = dir
    assert.deepEqual(findDshInstall(), { root: resolve(dir), source: 'DSH_INSTALL' })
  } finally {
    if (previous === undefined) delete process.env.DSH_INSTALL
    else process.env.DSH_INSTALL = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findDshInstall finds a DSH tree by pi-ai data directory', () => {
  const previousEnv = process.env.DSH_INSTALL
  const previousArgv1 = process.argv[1]
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-sync-'))
  try {
    delete process.env.DSH_INSTALL
    mkdirSync(join(dir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'), { recursive: true })
    process.argv[1] = join(dir, 'dsh', 'bin.js')
    const found = findDshInstall()
    assert.equal(found.root, resolve(dir))
    assert.equal(found.source, 'auto')
  } finally {
    process.argv[1] = previousArgv1
    if (previousEnv !== undefined) process.env.DSH_INSTALL = previousEnv
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveProfileDir honours DSH_PROFILE_DIR and --profile-dir', () => {
  const previousDir = process.env.DSH_PROFILE_DIR
  const previousArgv = process.argv.slice()
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-sync-'))
  try {
    process.env.DSH_PROFILE_DIR = dir
    assert.equal(resolveProfileDir(), resolve(dir))

    const cliDir = join(dir, 'cli')
    mkdirSync(cliDir)
    writeFileSync(join(cliDir, 'cordis.patch.yml'), '[]\n')
    process.argv.push(`--profile-dir=${cliDir}`)
    assert.equal(resolveProfileDir(), resolve(cliDir))
  } finally {
    process.argv.splice(0, process.argv.length, ...previousArgv)
    if (previousDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousDir
    rmSync(dir, { recursive: true, force: true })
  }
})
