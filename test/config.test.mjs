import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  createConfigLoader,
  DEFAULT_GATEWAY_URL,
  expandHomePath,
  normalizeConfig,
  normalizeGatewayAddr,
  resolveConfigFilePath,
  resolveGatewayUrl,
  resolveMagpieDir,
} from "../src/config.mjs"

test("resolveMagpieDir resolves default data directory on Linux, macOS, and Windows", () => {
  const noneExist = () => false

  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/fixtures/linux" },
      platform: "linux",
      homedir: "/fixtures/linux",
      cwd: "/tmp/other",
      existsSync: noneExist,
    }),
    "/fixtures/linux/.config/magpie",
  )

  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/fixtures/mac" },
      platform: "darwin",
      homedir: "/fixtures/mac",
      cwd: "/fixtures/mac",
      existsSync: noneExist,
    }),
    "/fixtures/mac/.config/magpie",
  )

  assert.equal(
    resolveMagpieDir({
      env: { USERPROFILE: "C:\\Fixtures\\Profile", APPDATA: "C:\\Fixtures\\Profile\\AppData\\Roaming" },
      platform: "win32",
      homedir: "C:\\Fixtures\\Profile",
      cwd: "C:\\Fixtures\\Profile",
      existsSync: noneExist,
    }),
    "C:\\Fixtures\\Profile\\.config\\magpie",
  )
})

test("resolveMagpieDir honors XDG_CONFIG_HOME, platform secondary dirs, plugin-work parent, and env overrides", () => {
  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/fixtures/linux", XDG_CONFIG_HOME: "/custom/xdg" },
      platform: "linux",
      homedir: "/fixtures/linux",
      cwd: "/fixtures/linux",
      existsSync: () => false,
    }),
    "/custom/xdg/magpie",
  )

  // macOS Application Support fallback when ~/.config/magpie does not exist
  const macAppSupport = "/fixtures/mac/Library/Application Support/magpie"
  assert.equal(
    resolveMagpieDir({
      env: { HOME: "/fixtures/mac" },
      platform: "darwin",
      homedir: "/fixtures/mac",
      cwd: "/fixtures/mac",
      existsSync: (p) => p === `${macAppSupport}/gateway.json`,
    }),
    macAppSupport,
  )

  // Windows %APPDATA%\magpie fallback when %USERPROFILE%\.config\magpie has no marker
  const winAppData = "C:\\Fixtures\\Profile\\AppData\\Roaming\\magpie"
  assert.equal(
    resolveMagpieDir({
      env: { USERPROFILE: "C:\\Fixtures\\Profile", APPDATA: "C:\\Fixtures\\Profile\\AppData\\Roaming" },
      platform: "win32",
      homedir: "C:\\Fixtures\\Profile",
      cwd: "C:\\Fixtures\\Profile",
      existsSync: (p) => p === `${winAppData}\\gateway.json`,
    }),
    winAppData,
  )

  // plugin-work resolves back to parent Magpie config directory when gateway.json sits alongside
  assert.equal(
    resolveMagpieDir({
      magpieDir: "C:\\Fixtures\\Profile\\.config\\magpie\\plugin-work",
      env: { USERPROFILE: "C:\\Fixtures\\Profile" },
      platform: "win32",
      homedir: "C:\\Fixtures\\Profile",
      existsSync: (p) => p === "C:\\Fixtures\\Profile\\.config\\magpie\\gateway.json",
    }),
    "C:\\Fixtures\\Profile\\.config\\magpie",
  )

  // SOFT_REFUSAL_MAGPIE_DIR overrides explicit input directory
  assert.equal(
    resolveMagpieDir({
      magpieDir: "/fixtures/linux/.config/magpie",
      env: { HOME: "/fixtures/linux", SOFT_REFUSAL_MAGPIE_DIR: "~/custom-magpie" },
      platform: "linux",
      homedir: "/fixtures/linux",
      existsSync: () => false,
    }),
    "/fixtures/linux/custom-magpie",
  )
})

test("normalizeGatewayAddr and resolveGatewayUrl handle IPv6 wildcard, Windows gateway.json, and env overrides", () => {
  assert.equal(normalizeGatewayAddr("[::]:3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayAddr("0.0.0.0:3426"), "http://127.0.0.1:3426")
  assert.equal(normalizeGatewayAddr(":3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayAddr("https://gateway.example.com/"), "https://gateway.example.com")

  const winMagpieDir = "C:\\Fixtures\\Profile\\.config\\magpie"
  const winGatewayPath = "C:\\Fixtures\\Profile\\.config\\magpie\\gateway.json"
  assert.equal(
    resolveGatewayUrl("", winMagpieDir, {
      env: {},
      platform: "win32",
      existsSync: (p) => p === winGatewayPath,
      readFileSync: () => JSON.stringify({ addr: "127.0.0.1:3425" }),
    }),
    "http://127.0.0.1:3425",
  )

  assert.equal(
    resolveGatewayUrl("", "/fixtures/linux/.config/magpie", {
      env: { MAGPIE_ADDR: "[::]:4444" },
      platform: "linux",
      existsSync: () => false,
    }),
    "http://127.0.0.1:4444",
  )

  assert.equal(
    resolveGatewayUrl("", "/fixtures/linux/.config/magpie", {
      env: {},
      platform: "linux",
      existsSync: () => false,
    }),
    DEFAULT_GATEWAY_URL,
  )
})

test("expandHomePath, resolveConfigFilePath, and normalizeConfig handle Windows and POSIX log paths", () => {
  assert.equal(
    expandHomePath("~/logs/router.jsonl", { platform: "win32", homedir: "C:\\Fixtures\\Profile" }),
    "C:\\Fixtures\\Profile\\logs\\router.jsonl",
  )

  assert.equal(
    resolveConfigFilePath({
      magpieDir: "C:\\Fixtures\\Profile\\.config\\magpie",
      env: {},
      platform: "win32",
      homedir: "C:\\Fixtures\\Profile",
    }),
    "C:\\Fixtures\\Profile\\.config\\magpie\\soft-refusal-router.json",
  )

  const winCfg = normalizeConfig(
    { logFile: "logs\\router.jsonl" },
    {
      magpieDir: "C:\\Fixtures\\Profile\\.config\\magpie",
      env: {},
      platform: "win32",
      homedir: "C:\\Fixtures\\Profile",
      existsSync: () => false,
    },
  )
  assert.equal(winCfg.logFile, "C:\\Fixtures\\Profile\\.config\\magpie\\logs\\router.jsonl")
  assert.deepEqual(winCfg.routes, {})
})

test("createConfigLoader reloads automatically when gateway.json changes", () => {
  const workRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".test-work")
  fs.mkdirSync(workRoot, { recursive: true })
  const cfgDir = fs.mkdtempSync(path.join(workRoot, "srr-gw-"))
  const gwPath = path.join(cfgDir, "gateway.json")
  try {
    fs.writeFileSync(gwPath, JSON.stringify({ addr: "127.0.0.1:3425" }))
    const getConfig = createConfigLoader({ magpieDir: cfgDir, env: {} })
    assert.equal(getConfig().gatewayUrl, "http://127.0.0.1:3425")

    fs.writeFileSync(gwPath, JSON.stringify({ addr: "[::]:3499" }))
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(gwPath, future, future)
    assert.equal(getConfig().gatewayUrl, "http://127.0.0.1:3499")
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true })
  }
})
